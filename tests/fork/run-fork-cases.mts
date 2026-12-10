import { present } from "../../scripts/lib/values.cts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Contract, JsonRpcProvider } from "ethers";
import pin from "../../contracts/config/base-fork.json" with { type: "json" };
import { readFixtureConfig } from "./cases/config.mts";

const scripts = fileURLToPath(new URL("./", import.meta.url));
const nativeIds =
  "W1 T1 M1 W2 W3 T2 T3 M2 M3 L1 L2 L3 L4 I1 I2 I3 N1 N2 N3 R1 R2 R3 S1 S2 S3 X1 X2 X3".split(
    " ",
  );
const mixedIds = ["MX1", "MX2", "MX3", "MX4", "MX5"];
const named: Record<string, string> = {
  W1: "w1-quick-buy.browser.mts",
  W2: "w2-fork-mismatch.browser.mts",
  W3: "w3-wallet-change.browser.mts",
  T1: "t1-quick-buy.browser.mts",
  M1: "market-row.browser.mts",
};
const args = process.argv.slice(2).map((arg) => arg.toUpperCase());
const dual = args.includes("--DUAL");
const requested = args.filter((arg) => arg !== "--DUAL");
if (!requested.length || requested.includes("--HELP")) {
  console.log(
    "npm run qa:fork -- [--dual] ALL | W1 T1 M1 | MX1 ...\n" +
      "Set FRONTEND_URL, LOCAL_BASE_RPC_URL and TEST_MARKET_TOKEN. For dual mode set CLANKER_TEST_MARKET_TOKEN and BANKR_TEST_MARKET_TOKEN. " +
      "Venue prefixes also apply to TEST_TRADED_MARKET and TEST_EMPTY_MARKET. M3 can use M3_FRONTEND_URL and M3_LOCAL_BASE_RPC_URL. W3 needs ALTERNATE_WALLET_RPC_URL. " +
      "QA_VENUE selects a single venue. --dual ALL runs 56 native and 10 mixed cases.",
  );
} else {
  const ids =
    requested.join() === "ALL"
      ? dual
        ? [...nativeIds, ...mixedIds]
        : nativeIds
      : requested;
  assert(
    ids.every((id) => nativeIds.includes(id) || mixedIds.includes(id)) &&
      new Set(ids).size === ids.length,
    "Choose distinct case IDs or ALL.",
  );
  async function fixture(
    frontend: string | undefined,
    endpoint: string | undefined,
  ) {
    const url = new URL(present(endpoint));
    assert.equal(
      url.href,
      "http://127.0.0.1:" + url.port + "/",
      "Use an explicit, exclusive Anvil port",
    );
    const config = await readFixtureConfig(frontend);
    assert.equal(
      new URL(config.localWalletRpc).href,
      url.href,
      "App and wallet must use the same fork",
    );
    const rpc = new JsonRpcProvider(url.href, undefined, { cacheTimeout: -1 });
    try {
      assert.equal((await rpc.getNetwork()).chainId, BigInt(pin.chainId));
      assert.equal(
        (await rpc.send("anvil_nodeInfo", [])).forkConfig?.forkBlockNumber,
        Number(process.env.QA_FORK_BLOCK_NUMBER || pin.blockNumber),
      );
      assert.equal((await rpc.getBlock(pin.blockNumber))?.hash, pin.blockHash);
      return { rpc, config, frontend, endpoint };
    } catch (error) {
      rpc.destroy();
      throw error;
    }
  }
  const primary = await fixture(
    process.env.FRONTEND_URL,
    process.env.LOCAL_BASE_RPC_URL,
  );
  const primaryConfig = primary.config;
  const venues = dual ? ["clanker", "bankr"] : [primaryConfig.manifest.venue];
  const cases = venues.flatMap((venue) =>
    ids.map((id) => ({ venue, id, key: dual ? venue + "/" + id : id })),
  );
  const parent = path.resolve(process.env.QA_EVIDENCE_DIR ?? "test-results");
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(path.join(parent, "fork-"));
  const summary = Object.fromEntries(cases.map(({ key }) => [key, "pending"]));
  const save = () =>
    writeFile(
      path.join(dir, "summary.json"),
      JSON.stringify(summary, null, 2) + "\n",
    );
  await save();
  let history: Awaited<ReturnType<typeof fixture>> | undefined;
  try {
    if (
      ids.includes("M3") &&
      (process.env.M3_FRONTEND_URL || process.env.M3_LOCAL_BASE_RPC_URL)
    ) {
      assert(
        process.env.M3_FRONTEND_URL && process.env.M3_LOCAL_BASE_RPC_URL,
        "Supply both M3 fixture endpoints",
      );
      history = await fixture(
        process.env.M3_FRONTEND_URL,
        process.env.M3_LOCAL_BASE_RPC_URL,
      );
    }
    for (const { venue, id, key } of cases) {
      const { rpc, config, frontend, endpoint } =
        id === "M3" && history ? history : primary;
      const out = path.join(dir, key);
      await mkdir(out, { recursive: true });
      const manifest = config.deployments.find(
        (m: { venue: string }) => m.venue === venue,
      );
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        FRONTEND_URL: frontend,
        LOCAL_BASE_RPC_URL: endpoint,
        QA_VENUE: venue,
        EVIDENCE_DIR: out,
        QA_EVIDENCE_DIR: out,
      };
      for (const name of [
        "TEST_MARKET_TOKEN",
        "TEST_TRADED_MARKET",
        "TEST_EMPTY_MARKET",
      ]) {
        if (env[venue.toUpperCase() + "_" + name])
          env[name] = env[venue.toUpperCase() + "_" + name];
        else if (dual) delete env[name];
      }
      const snapshot = await rpc.send("evm_snapshot", []);
      try {
        assert(manifest, "Missing native deployment for " + venue);
        if (dual && /^(W[123]|M1|T[123]|I[13]|X[123])$/.test(id))
          assert(
            env.TEST_MARKET_TOKEN,
            "Set " + venue.toUpperCase() + "_TEST_MARKET_TOKEN",
          );
        if (dual && id === "M3")
          assert(
            env.TEST_TRADED_MARKET && env.TEST_EMPTY_MARKET,
            "Provide both venue-specific M3 fixtures",
          );
        // Optional legacy inventory preparation belongs inside the case snapshot.
        // Other launch, pool, strategy and revenue cases retain the creator's original holdings.
        if (
          env.QA_PREPARE_ISSUANCE_INVENTORY === "1" &&
          /^(W[123]|T[12]|M1|X[123])$/.test(id)
        ) {
          const factory = new Contract(
            manifest.contracts.factory,
            ["function vaultOf(address) view returns(address)"],
            rpc,
          );
          const vault = new Contract(
            await factory.vaultOf(env.TEST_MARKET_TOKEN),
            [
              "function creator() view returns(address)",
              "function constituents() view returns(address[])",
              "function redeemInKind(uint256,uint256[],uint256,uint256)",
            ],
            rpc,
          );
          const creator = await vault.creator(),
            owner = await rpc.getSigner(creator);
          const shares = new Contract(
            present(env.TEST_MARKET_TOKEN),
            [
              "function balanceOf(address) view returns(uint256)",
              "function approve(address,uint256) returns(bool)",
            ],
            owner,
          );
          const quantity = ((await shares.balanceOf(creator)) * 9n) / 10n;
          const approval = await (
            await shares.approve(vault.target, quantity)
          ).wait();
          const receipt = await (
            await vault.connect(owner).getFunction("redeemInKind")(
              quantity,
              (await vault.constituents()).map(() => 0n),
              0n,
              (await rpc.getBlock("latest"))!.timestamp + 300,
            )
          ).wait();
          await writeFile(
            path.join(out, "inventory-fixture.json"),
            JSON.stringify(
              {
                creator,
                quantity: String(quantity),
                approval: approval.hash,
                redemption: receipt.hash,
                description:
                  "Normal 90% creator in-kind redemption on disposable case snapshot; not a 100%-creator launch fixture.",
              },
              null,
              2,
            ),
          );
        }
        const head = await rpc.getBlock("latest");
        await rpc.send("evm_setNextBlockTimestamp", [head!.timestamp + 1]);
        await rpc.send("evm_mine", []);
        const file = named[id]
          ? "../browser/" + named[id]
          : "cases/" + id.toLowerCase() + ".mts";
        const task = spawnSync(process.execPath, [path.join(scripts, file)], {
          stdio: "inherit",
          env,
          timeout: Number(process.env.QA_CASE_TIMEOUT_MS || 600000),
        });
        if (task.error) throw task.error;
        const evidence = JSON.parse(
          await readFile(
            path.join(out, id === "M1" ? "M1.json" : "result.json"),
            "utf8",
          ),
        );
        assert.equal(evidence.id ?? evidence.scenario, id);
        assert.equal(evidence.venue, venue);
        assert.equal(
          evidence.factory?.toLowerCase(),
          manifest.contracts.factory.toLowerCase(),
        );
        summary[key] =
          evidence.status === "blocked"
            ? "blocked"
            : task.status === 0 && evidence.status === "passed"
              ? "passed"
              : "failed";
      } catch (error) {
        summary[key] = "failed";
        await writeFile(
          path.join(out, "runner-error.txt"),
          (error instanceof Error ? error.message : String(error)) + "\n",
        );
      } finally {
        await save();
        assert.equal(
          await rpc.send("evm_revert", [snapshot]),
          true,
          "Failed to restore shared fixture",
        );
      }
    }
    console.log("Results in", dir, summary);
    if (Object.values(summary).some((status) => status !== "passed"))
      process.exitCode = 1;
  } finally {
    primary.rpc.destroy();
    history?.rpc.destroy();
  }
}
