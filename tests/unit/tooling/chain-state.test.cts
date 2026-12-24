"use strict";
import test = require("node:test");
import assert = require("node:assert/strict");
import fs = require("node:fs");
import os = require("node:os");
import path = require("node:path");
import { trimTraces } from "../../../scripts/demo/chain-state.cts";

function stateFile(t: test.TestContext, contents: string) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "chain-state-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, "state.json");
  fs.writeFileSync(file, contents);
  return { file, directory };
}
const transaction = (traces: unknown[]) => ({ info: { transaction_hash: "0x01", traces, exit: "Return", out: "0x" },
  receipt: { status: "0x1", logs: [{ topics: ["0x02"], data: "0x03" }] }, block_number: 7 });
const trace = { parent: null, children: [1], logs: [[]], trace: { data: "0x60", output: 'say "]" \\ and \\" [', nested: [["]"], []] } };
const state = {
  accounts: { "0x01": { nonce: 1, code: "0x60" } },
  note: 'a string that mentions "traces":[1] is not a trace',
  transactions: [transaction([trace, trace]), transaction([]), transaction([trace])],
  historical_states: null,
};

test("only recorded call traces are dropped, wherever the reads split the file", t => {
  const expected = { ...state, transactions: [transaction([]), transaction([]), transaction([])] };
  const contents = JSON.stringify(state);
  for (const chunk of [1, 2, 7, 64, contents.length]) {
    const { file, directory } = stateFile(t, contents);
    const result = trimTraces(file, chunk);
    const written = fs.readFileSync(file, "utf8");
    assert.equal(written, JSON.stringify(expected), `chunks of ${chunk}`);
    assert.deepEqual(result, { kind: "ok", value: { transactions: 2, before: contents.length, after: written.length } });
    assert.deepEqual(fs.readdirSync(directory), ["state.json"]);
  }
});

test("a file without traces is left as it is", t => {
  const { file } = stateFile(t, JSON.stringify({ transactions: [transaction([])] }));
  const inode = fs.statSync(file).ino;
  const result = trimTraces(file);
  assert(result.kind === "ok");
  assert.equal(result.value.transactions, 0);
  assert.equal(fs.statSync(file).ino, inode);
});

test("a cut-off file is refused and kept", t => {
  const contents = JSON.stringify(state);
  for (const cut of ["", contents.slice(0, -1), contents.slice(0, contents.indexOf("parent"))]) {
    const { file, directory } = stateFile(t, cut);
    assert.deepEqual(trimTraces(file), { kind: "error", error: { code: "CHAIN_STATE_INCOMPLETE" } });
    assert.equal(fs.readFileSync(file, "utf8"), cut);
    assert.deepEqual(fs.readdirSync(directory), ["state.json"]);
  }
});
