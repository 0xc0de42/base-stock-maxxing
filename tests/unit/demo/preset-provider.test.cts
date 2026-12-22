import assert from "node:assert/strict";
import test from "node:test";
import { isCallException } from "ethers";
import { PresetProvider, SeedReads } from "../../../scripts/demo/preset-provider";

class SimulatedFork extends PresetProvider {
  readonly calls: string[] = [];

  constructor(private readonly revertData?: string) {
    super(undefined, 31337, { staticNetwork: true, cacheTimeout: -1 });
  }

  override async send(method: string): Promise<unknown> {
    this.calls.push(method);
    if (this.calls.length === 2) return "0x5208";
    const error = this.revertData
      ? { code: 3, message: "execution reverted", data: this.revertData }
      : { code: -32000, message: "upstream timed out" };
    throw this.getRpcError({ method, id: 1, jsonrpc: "2.0", params: [{}] }, { id: 1, error });
  }
}

test("preset retries a missing gas estimate without submitting a transaction", async () => {
  const rpc = new SimulatedFork();
  try {
    assert.equal(await rpc.estimateGas({}), 21000n);
    assert.deepEqual(rpc.calls, ["eth_estimateGas", "eth_estimateGas"]);
  } finally { rpc.destroy(); }
});

test("a confirmed contract revert stops the preset at the first estimate", async () => {
  const rpc = new SimulatedFork("0x12345678");
  try {
    await assert.rejects(rpc.estimateGas({}), isCallException);
    assert.deepEqual(rpc.calls, ["eth_estimateGas"]);
  } finally { rpc.destroy(); }
});

test("pinned RPCs share in-flight work, refill slots immediately and evict failures", async () => {
  const queue = new SeedReads(2);
  const slow = Promise.withResolvers<string>();
  const started: number[] = [];
  const first = queue.run("head:a", () => { started.push(1); return slow.promise; });
  const same = queue.run("head:a", async () => assert.fail("duplicate"));
  const failed = queue.run("head:b", async () => { started.push(2); throw new Error("retry"); });
  const third = queue.run("other:a", async () => { started.push(3); return 3; });
  await Promise.resolve();
  assert.deepEqual(started, [1, 2]);
  await assert.rejects(failed, /retry/);
  assert.equal(await third, 3);
  assert.deepEqual(started, [1, 2, 3]);
  assert.equal(await queue.run("head:b", async () => 4), 4);
  slow.resolve("ok");
  assert.deepEqual(await Promise.all([first, same]), ["ok", "ok"]);
  assert.equal(await queue.run("head:a", async () => 5), 5);
});
