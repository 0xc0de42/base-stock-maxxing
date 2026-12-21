import test = require("node:test");
import assert = require("node:assert/strict");
import fs = require("node:fs");
import { join } from "node:path";
import { tmpdir } from "node:os";
import { baseFork, parseBasePin, type BasePin } from "../../../packages/fusion-read/src/baseFork";
import { finalizedPin, forkMode, prepareFork, replayPin } from "../../../scripts/demo/fork-lifecycle.cts";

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

test("startup requires an explicit fresh or resume mode", () => {
  assert.deepEqual(forkMode("fresh"), { kind: "ok", value: "fresh" });
  assert.deepEqual(forkMode("resume"), { kind: "ok", value: "resume" });
  for (const value of [undefined, "", "resum", "latest", false]) assert.equal(forkMode(value).kind, "error");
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
  fs.mkdirSync(join(root, "curated/v1"), { recursive: true });
  fs.writeFileSync(join(root, "curated/v1/run.json"), "original claims");
  fs.writeFileSync(join(root, "curated-required.json"), "started");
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
  assert.equal(fs.readFileSync(join(root, "curated/v1/run.json"), "utf8"), "original claims");
  assert.equal(fs.readFileSync(join(root, "curated-required.json"), "utf8"), "started");
  assert.equal(fs.readFileSync(join(root, "chain/state.json"), "utf8"), JSON.stringify({ label: "first" }));
  assert.equal(fs.readFileSync(join(root, "approval-removal-example.json"), "utf8"), "previous");
});

test("resume rejects missing and corrupt pins without a static fallback", t => {
  const root = fixture(t);
  checkpoint(root, "legacy");
  const file = join(root, "fork.json");
  assert.deepEqual(prepareFork(root, {kind:"resume"}), {kind:"error",error:"INVALID_BASE_PIN"});
  assert.equal(fs.existsSync(file),false);
  for (const invalid of [{ ...pin, chainId: 31337 }, { ...pin, blockNumber: -1 }, { ...pin, blockHash: "0x" + "00".repeat(32) }]) {
    assert.equal(parseBasePin(invalid).kind, "error");
    fs.writeFileSync(file, JSON.stringify(invalid));
    assert.throws(() => baseFork(file));
    assert.equal(prepareFork(root, { kind: "resume" }).kind, "error");
  }
});

test("archived replay checks state at the recorded height and resumes without advancing the pin", async t => {
  const root = fixture(t);
  const replay = replayPin(JSON.stringify(pin));
  assert.equal(replay.kind, "ok");
  const tip = { number: "0x5000000", hash: "0x" + "ef".repeat(32) };
  const replies = ["0x2105", tip, block, "0x6000", "0x" + "6".padStart(64, "0")];
  const calls: unknown[] = [];
  const result = await finalizedPin(async (method, params) => {
    calls.push([method, params]);
    return replies.shift();
  }, replay.value);
  assert.equal(result.kind, "ok");
  assert.deepEqual(result.value, pin);
  const token = baseFork().settlementToken;
  assert.deepEqual(calls, [["eth_chainId", []], ["eth_getBlockByNumber", ["finalized", false]],
    ["eth_getBlockByNumber", [block.number, false]], ["eth_getCode", [token, block.number]],
    ["eth_call", [{ to: token, data: "0x313ce567" }, block.number]]]);
  assert.equal(prepareFork(root, { kind: "fresh", pin: result.value }).kind, "ok");
  checkpoint(root, "replay");
  assert.deepEqual(prepareFork(root, { kind: "resume" }), result);
});

test("invalid, unfinalized or unavailable archived pins never fall back to a new snapshot", async () => {
  for (const input of ["", "{", "null", JSON.stringify({ ...pin, chainId: 31337 }), JSON.stringify(block)]) {
    assert.deepEqual(replayPin(input), { kind: "error", error: "INVALID_BASE_PIN" });
  }
  const replay = replayPin(JSON.stringify(pin));
  assert.equal(replay.kind, "ok");
  const other = { ...block, hash: "0x" + "ef".repeat(32) };
  for (const replies of [
    ["0x2105", { ...block, number: "0x1" }, block],
    ["0x2105", other, block],
    ["0x2105", { ...other, number: "0x5000000" }, other],
  ]) {
    assert.deepEqual(await finalizedPin(async () => replies.shift(), replay.value),
      { kind: "error", error: "INVALID_BASE_PIN" });
  }
  const replies = ["0x2105", block, block, "0x6000", "0x"];
  assert.deepEqual(await finalizedPin(async () => replies.shift(), replay.value),
    { kind: "error", error: "FORK_STATE_UNAVAILABLE" });
});

test("a corrupt archived generation cannot displace the active fork", t=>{
  const root=fixture(t);
  assert.equal(prepareFork(root,{kind:"fresh",pin}).kind,"ok");
  checkpoint(root,"old");
  const next={...pin,blockNumber:pin.blockNumber+1};
  assert.equal(prepareFork(root,{kind:"fresh",pin:next}).kind,"ok");
  checkpoint(root,"active");
  const [id]=fs.readdirSync(join(root,"checkpoints"));
  fs.writeFileSync(join(root,"checkpoints",id,"chain/state.json"),"{}");
  assert.deepEqual(prepareFork(root,{kind:"restore",id}),{kind:"error",error:"INVALID_CHECKPOINT"});
  assert.deepEqual(prepareFork(root,{kind:"resume"}),{kind:"ok",value:next});
  assert.equal(fs.readFileSync(join(root,"chain/state.json"),"utf8"),JSON.stringify({label:"active"}));
});
