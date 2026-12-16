/** Repeat the confirmation path with the response hash removed in memory.
 * This check never modifies the saved journal or submits a transaction. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { id } from "ethers";
import { connectStrategyFork, strategyPin } from "../../scripts/contracts/strategy-fork.cts";
import { instanceId, json, readJournal, runStep, type Journal } from "../../scripts/contracts/strategy-journal.mts";
import { manifestSchema } from "../../scripts/contracts/strategy-manifest.mts";

async function verify() {
  const connection = await connectStrategyFork();
  if (connection.kind === "error") return connection.error;
  const provider = connection.value;
  try {
    const instance = await instanceId(provider);
    assert(instance.kind === "some");
    const directory = "test-results/vault-strategies/" + instance.value;
    const path = directory + "/journal.json";
    const manifest = manifestSchema.safeParse(JSON.parse(readFileSync(directory + "/manifest.json", "utf8")));
    assert(manifest.success);
    const start = readFileSync(path, "utf8");
    const head = await provider.getBlockNumber();
    const saved = readJournal(path, { version: 6, instance: instance.value, configuration: id(json(manifest.data)),
      firstBlock: strategyPin.blockNumber + 2, entries: [] });
    assert(saved.kind === "ok");
    for (const name of ["strategy-launch-approval", "invest", "pause-Avantis"]) {
      const index = saved.value.entries.findIndex(row => row.name === name);
      const entry: Journal["entries"][number] = saved.value.entries[index];
      assert(entry?.submission.state === "confirmed");
      const tx = await provider.getTransaction(entry.submission.hash);
      assert(tx);
      const step = { name, signer: await provider.getSigner(entry.from), to: entry.to, data: tx.data, review: {} };
      entry.submission = { state: "unresolved" };
      const result = await runStep(provider, saved.value, path, index, entry.before, step, "inspect");
      assert(result.kind === "ok");
      assert.equal(result.value.hash, tx.hash);
      const wrong = { ...step, data: "0x" };
      assert.deepEqual(await runStep(provider, saved.value, path, index, entry.before, wrong, "inspect"),
        { kind: "error", error: "REVIEW_CHANGED" });
      console.log("Recovered", name, tx.hash);
    }
    assert.equal(await provider.getBlockNumber(), head);
    assert.equal(start, readFileSync(path, "utf8"));
    console.log("Journal and chain head unchanged", head);
  } finally {
    provider.destroy();
  }
}

verify().then(error => {
  if (error) { console.error(error); process.exitCode = 1; }
}).catch((cause: unknown) => {
  console.error(cause instanceof assert.AssertionError ? cause : "RECOVERY_VERIFICATION_FAILED");
  process.exitCode = 1;
});
