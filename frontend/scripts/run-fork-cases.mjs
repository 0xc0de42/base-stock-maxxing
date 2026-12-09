import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JsonRpcProvider } from "ethers";
import pin from "../../contracts/config/base-fork.json" with { type: "json" };

const scripts = fileURLToPath(new URL(".", import.meta.url));
const ids = "W1 T1 M1 W2 W3 T2 T3 M2 M3 L1 L2 L3 I1 I2 I3 N1 N2 N3 R1 R2 R3 S1 S2 S3 X1 X2 X3".split(" ");
const named = {
  W1: "w1-quick-buy.browser.mjs", W2: "w2-fork-mismatch.browser.mjs", W3: "w3-wallet-change.browser.mjs",
  T1: "t1-quick-buy.browser.mjs", M1: "market-row.browser.mjs",
};
const requested = process.argv.slice(2).map(id => id.toUpperCase());
if (!requested.length || requested.includes("--HELP")) {
  console.log("npm run qa:fork -- W1 T1 M1 (or ALL). Set FRONTEND_URL, LOCAL_BASE_RPC_URL and TEST_MARKET_TOKEN.\n" +
    "W3 also needs ALTERNATE_WALLET_RPC_URL. QA_EVIDENCE_DIR selects the parent for the new run directory.");
} else {
  const selected = requested.join() === "ALL" ? ids : requested;
  assert(selected.every(id => ids.includes(id)) && new Set(selected).size === selected.length, "Choose distinct scenario IDs or ALL.");
  const url = new URL(process.env.LOCAL_BASE_RPC_URL);
  assert.equal(url.href, 'http://127.0.0.1:' + url.port + '/', "Use an explicit, exclusive Anvil port");
  const rpc = new JsonRpcProvider(url.href, undefined, { cacheTimeout: -1 });
  const parent = path.resolve(process.env.QA_EVIDENCE_DIR ?? "test-results");
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(path.join(parent, "fork-"));
  const summary = {};
  try {
    assert.equal((await rpc.getNetwork()).chainId, BigInt(pin.chainId));
    assert.equal((await rpc.send("anvil_nodeInfo", [])).forkConfig?.forkBlockNumber, pin.blockNumber);
    assert.equal((await rpc.getBlock(pin.blockNumber))?.hash, pin.blockHash);
    for (const id of selected) {
      const out = path.join(dir, id);
      await mkdir(out);
      const snapshot = await rpc.send("evm_snapshot", []);
      try {
        const head = await rpc.getBlock("latest");
        await rpc.send("evm_setNextBlockTimestamp", [head.timestamp + 1]);
        await rpc.send("evm_mine", []);
        const file = named[id] ?? 'fork-cases/' + id.toLowerCase() + '.mjs';
        const task = spawnSync(process.execPath, [path.join(scripts, file)], {
          stdio: "inherit", env: { ...process.env, EVIDENCE_DIR: out, QA_EVIDENCE_DIR: out },
        });
        let evidence;
        try { evidence = JSON.parse(await readFile(path.join(out, id === "M1" ? "M1.json" : "result.json"), "utf8")); }
        catch (error) { if (error.code !== "ENOENT") throw error; }
        summary[id] = evidence?.status === "blocked" ? "blocked"
          : task.status === 0 && evidence?.status === "passed" ? "passed" : "failed";
      } finally {
        assert.equal(await rpc.send("evm_revert", [snapshot]), true, "Failed to restore the shared fixture");
        await writeFile(path.join(dir, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
      }
    }
    console.log("Results in", dir, summary);
    if (Object.values(summary).some(status => status !== "passed")) process.exitCode = 1;
  } finally { rpc.destroy(); }
}
