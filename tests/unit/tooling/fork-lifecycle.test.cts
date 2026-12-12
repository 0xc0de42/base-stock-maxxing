import test = require("node:test");
import assert = require("node:assert/strict");
import fs = require("node:fs");
import { join } from "node:path";
import { tmpdir } from "node:os";
import { baseFork, parseBasePin, type BasePin } from "../../../packages/fusion-read/src/baseFork";
import { finalizedPin, forkMode, prepareFork } from "../../../scripts/demo/fork-lifecycle.cts";

const pin: BasePin = { chainId: 8453, blockNumber: 71_000_000, blockHash: "0x" + "ab".repeat(32) };
const block = { number: "0x" + pin.blockNumber.toString(16), hash: pin.blockHash };
function fixture(t: test.TestContext) {
  const root = fs.mkdtempSync(join(tmpdir(), "fusion-fork-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function checkpoint(root: string, label: string) {
  fs.mkdirSync(join(root, "chain"));
  for (const name of ["chain/state.json", "chain/mnemonic", "bootstrap.json", "indexed.json", "funding.json"]) {
    fs.writeFileSync(join(root, name), JSON.stringify({ label }));
  }
}

test("only fresh and resume modes are accepted, with fresh as the startup default", () => {
  for (const value of ["fresh", undefined]) assert.deepEqual(forkMode(value), { kind: "ok", value: "fresh" });
  assert.deepEqual(forkMode("resume"), { kind: "ok", value: "resume" });
  for (const value of ["", "resum", "latest", false]) assert.equal(forkMode(value).kind, "error");
});

test("fresh resolves one finalized Base snapshot and preflights USDC at that exact number", async () => {
  const calls: unknown[] = [];
  const replies = ["0x2105", block, block, "0x6000", "0x" + "6".padStart(64, "0")];
  const result = await finalizedPin(async (method, params) => {
    calls.push([method, params]); return replies.shift();
  });
  assert.deepEqual(result, { kind: "ok", value: pin });
  const token = baseFork().settlementToken;
  assert.deepEqual(calls, [["eth_chainId", []], ["eth_getBlockByNumber", ["finalized", false]],
    ["eth_getBlockByNumber", [block.number, false]], ["eth_getCode", [token, block.number]],
    ["eth_call", [{ to: token, data: "0x313ce567" }, block.number]]]);
});

test("wrong chain, unsupported finality, conflicting headers and missing historical state fail closed", async () => {
  for (const replies of [["0x1"], ["0x2105", null], ["0x2105", { ...block, number: "0xzz" }],
    ["0x2105", block, { ...block, hash: "0x" + "ee".repeat(32) }],
    ["0x2105", block, block, "0x"], ["0x2105", block, block, "0x6000", "0x06"]]) {
    assert.equal((await finalizedPin(async () => replies.shift())).kind, "error");
  }
  assert.deepEqual(await finalizedPin(async () => { throw new Error("offline"); }), { kind: "error", error: "RPC_UNAVAILABLE" });
});

test("fresh archives an entire checkpoint, resume keeps its pin and restore retrieves the earlier history", t => {
  const root = fixture(t);
  const file = join(root, "fork.json");
  assert.equal(prepareFork(root, { kind: "resume" }).kind, "error");
  assert.equal(prepareFork(root, { kind: "fresh", pin }).kind, "ok");
  checkpoint(root, "first");
  fs.writeFileSync(join(root, "approval-removal-example.json"), "previous");
  const second = { ...pin, blockHash: "0x" + "ca".repeat(32), blockNumber: pin.blockNumber + 10 };
  assert.equal(prepareFork(root, { kind: "fresh", pin: second }).kind, "ok");
  assert.deepEqual(fs.readdirSync(root).sort(), ["checkpoints", "fork.json"]);
  const [id] = fs.readdirSync(join(root, "checkpoints"));
  checkpoint(root, "second");
  assert.deepEqual(prepareFork(root, { kind: "resume" }), { kind: "ok", value: second });
  assert.equal(baseFork(file).blockHash, second.blockHash);
  assert.equal(prepareFork(root, { kind: "restore", id: "../" }).kind, "error");
  assert.deepEqual(prepareFork(root, { kind: "restore", id }), { kind: "ok", value: pin });
  assert.equal(baseFork(file).blockNumber, pin.blockNumber);
  assert.equal(fs.readFileSync(join(root, "chain/state.json"), "utf8"), JSON.stringify({ label: "first" }));
  assert.equal(fs.readFileSync(join(root, "approval-removal-example.json"), "utf8"), "previous");
});

test("legacy checkpoints retain their static pin and corrupt pins never silently downgrade", t => {
  const root = fixture(t);
  checkpoint(root, "legacy");
  const file = join(root, "fork.json");
  assert.equal(prepareFork(root, { kind: "resume" }).kind, "ok");
  assert.deepEqual(baseFork(file), baseFork());
  for (const invalid of [{ ...pin, chainId: 31337 }, { ...pin, blockNumber: -1 }, { ...pin, blockHash: "0x" + "00".repeat(32) }]) {
    assert.equal(parseBasePin(invalid).kind, "error");
    fs.writeFileSync(file, JSON.stringify(invalid));
    assert.throws(() => baseFork(file));
    assert.equal(prepareFork(root, { kind: "resume" }).kind, "error");
  }
});
