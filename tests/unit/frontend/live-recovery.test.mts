import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { buildSync } from "esbuild";
import { id, Interface, type AbstractProvider, type Signer } from "ethers";
import type { Reader, ReviewedStep } from "../../../frontend/src/fusion/live/journal.ts";
import type { PreparedAction } from "../../../frontend/src/fusion/live/types.ts";
import type { LaunchEvent } from "../../../frontend/src/fusion/live/launchReceipt.ts";
import { INDEX_FACTORY_ABI, INDEX_VAULT_ABI } from "../../../packages/fusion-read/src/indexAbi.ts";
import { VAULT_ABI } from "../../../frontend/src/fusion/live/abi.ts";
import { testDouble } from "../../helpers/test-double.cts";

const compiled = buildSync({
  stdin: { resolveDir: new URL("../../../frontend/src/fusion/live/", import.meta.url).pathname,
    contents: ["recovery", "journal", "review", "launchReceipt", "units"].map(name => 'export * from "./' + name + '";').join("\n") },
  platform: "node", bundle: true, format: "cjs", write: false, external: ["ethers"],
});
const loaded = { exports: {} as typeof import("../../../frontend/src/fusion/live/recovery.ts") &
  typeof import("../../../frontend/src/fusion/live/journal.ts") & typeof import("../../../frontend/src/fusion/live/review.ts") &
  typeof import("../../../frontend/src/fusion/live/launchReceipt.ts") & typeof import("../../../frontend/src/fusion/live/units.ts") };
new Function("require", "module", "exports", compiled.outputFiles[0].text)(createRequire(import.meta.url), loaded, loaded.exports);
const { trackedTransaction, readEntries, journalScope, hashValue, recoverTransactions, reviewAction,
  subscribeLaunchEvidence, validEntry } = loaded.exports;
const account = "0x1111111111111111111111111111111111111111";
const factory = "0x2222222222222222222222222222222222222222";
const token = "0x3333333333333333333333333333333333333333";
const share = "0x4444444444444444444444444444444444444444";
const erc = new Interface(["function approve(address,uint256)", "event Approval(address indexed owner,address indexed spender,uint256 amount)"]);
const block = { number: 100, hash: id("review"), timestamp: 1000 };
const mined = { number: 102, hash: id("mined"), timestamp: 1004 };
const transactionHash = id("tx");
const approve: ReviewedStep = { account, review: id("commitment"), step: "approval", block, expiresAt: 1150,
  call: { to: token, data: erc.encodeFunctionData("approve", [factory, 50n]), value: 0n } };
const approvalLogs = [{ address: token, ...erc.encodeEventLog("Approval", [account, factory, 50n]) }];

function harness(review = approve, logs = approvalLogs) {
  const state = { sends: 0, outcome: "mined", available: true, deployment: id("factory"), canonical: mined.hash,
    height: 102, observed: "", hash: transactionHash, data: review.call.data, to: review.call.to, account: String(account) };
  const transaction = () => ({ hash: state.hash, nonce: 5, chainId: 31337n, blockHash: mined.hash, from: account,
    blockNumber: mined.number, data: state.data, to: state.to, value: review.call.value });
  const receipt = () => ({ ...transaction(), status: 1, logs });
  const provider = testDouble<AbstractProvider>({
    getNetwork: async () => ({ chainId: 31337n }),
    getBlock: async (height: number | string) => {
      if (height === 5) return { number: 5, hash: state.deployment };
      if (height === 102 || height === "latest") return { ...mined, hash: state.canonical,
        number: height === "latest" ? state.height : 102, prefetchedTransactions: [transaction()] };
      return { ...block, number: height };
    },
    getBlockNumber: async () => state.height,
    getTransactionCount: async (_account: string, tag: string | number) =>
      tag === "pending" || !state.available || (typeof tag === "number" && tag < 102) ? 5 : 6,
    getTransaction: async (hash: string) => hash === state.hash ? transaction() : null,
    getTransactionReceipt: async (hash: string) => state.available && hash === state.hash ? receipt() : null,
  });
  const reader: Reader = { provider, manifest: {
    schemaVersion: 1, issuanceModel: "deposit", executionVersion: 2, chainId: 31337, deploymentBlock: 5,
    settlementToken: token, contracts: { factory, executor: factory, implementation: share },
  } };
  const history = async () => readEntries(provider, await journalScope(reader, account));
  const signer = testDouble<Signer>({
    getAddress: async () => state.account, provider, sendTransaction: async () => {
      state.sends++;
      state.observed = (await history())[0]?.status ?? "missing";
      if (state.outcome === "unknown") throw new Error("lost response");
      if (state.outcome === "rejected") throw Object.assign(new Error("wallet rejected"), { code: 4001 });
      return { hash: transactionHash, nonce: 5, wait: async () => {
        if (!state.available) throw new Error("offline");
        return receipt();
      } };
    },
  });
  return { reader, state, history, submit: (step = review) => trackedTransaction(reader, step, signer, () => {}) };
}

test("only the exact reset and allowance are exposed until a fully funded review exists", () => {
  const request = { kind: "depositQuote" as const, vault: share, shares: 9n, maxQuote: 50n } as const;
  const abi = new Interface(["function depositQuote(uint256,uint256,uint256)"]);
  const body: Omit<PreparedAction,"id"> = {
    kind: request.kind, request, binding: { account, block, factory, chainId: 31337, requestHash: hashValue(request), expiresAt: 1150 },
    transaction: { to: share, value: 0n, data: abi.encodeFunctionData(request.kind, [9n, 50n, 1150n]) as `0x${string}` },
    approvals: [{ token: { address: token, decimals: 6, symbol: "T", name: "T" }, spender: share, amount: 50n, balance: 70n, allowance: 2n }],
    simulation: "needs-approval", preview: {}, blockers: [], warnings: [],
  };
  assert.deepEqual(reviewAction({ ...body, id: hashValue(body) }), { kind: "approvalRequired", steps: [
    { token, spender: share, kind: "reset", amount: 0n }, { token, spender: share, kind: "approve", amount: 50n },
  ] });
  body.approvals[0].allowance = 0n;
  assert.deepEqual(reviewAction({ ...body, id: hashValue(body) }), { kind: "approvalRequired", steps: [
    { token, spender: share, kind: "approve", amount: 50n },
  ] });
  body.approvals[0].allowance = 50n;
  assert.equal(reviewAction({ ...body, id: hashValue(body) }).kind, "blocked");
  body.simulation = "passed";
  const prepared = { ...body, id: hashValue(body) };
  assert.equal(reviewAction(prepared).kind, "readyToSubmit");
  prepared.transaction.value = 5n;
  assert.equal(reviewAction(prepared).kind, "blocked");
});

test("a rejected approval releases its reservation and an ambiguous send stays locked until reconciled", async () => {
  const { reader, state, history, submit } = harness();
  state.outcome = "rejected";
  await assert.rejects(submit(), /rejected/);
  assert.equal((await history()).length, 0);
  state.outcome = "unknown";
  state.available = false;
  await assert.rejects(submit(), /outcome unknown/);
  assert.equal(state.observed, "unknown");
  await assert.rejects(submit({ ...approve, review: id("another") }), /unresolved/);
  await recoverTransactions(reader, account);
  assert.equal((await history())[0].status, "unknown");
  state.available = true;
  await recoverTransactions(reader, account);
  const [resolved] = await history();
  assert.equal(resolved.status, "confirmed");
  assert.deepEqual(resolved.hashes, [transactionHash]);
  assert.equal(state.sends, 2);
  assert.equal(validEntry(resolved), true);
  assert.equal(validEntry({ ...resolved, hashes: ["malformed"] }), false);
});

test("receipt lookup failure preserves a submitted hash and recovery is isolated by fork and account", async () => {
  const { reader, state, history, submit } = harness();
  state.available = false;
  await assert.rejects(submit(), /Tracking continues/);
  const [saved] = await history();
  assert.deepEqual(saved.hashes, [transactionHash]);
  state.available = true;
  state.deployment = id("other fork");
  await recoverTransactions(reader, account);
  assert.equal((await history()).length, 0);
  state.deployment = id("factory");
  await recoverTransactions(reader, share);
  assert.equal((await history())[0].status, "pending");
  await recoverTransactions(reader, account);
  assert.equal((await history())[0].status, "confirmed");
  assert.equal(state.sends, 1);
});

test("same nonce replacement preserves both hashes and confirms only an identical reviewed call", async () => {
  for (const outcome of ["confirmed", "replaced", "cancelled"]) {
    const { state, submit, history, reader } = harness();
    state.available = false;
    await assert.rejects(submit(), /Tracking continues/);
    state.hash = id("replacement");
    if (outcome === "replaced") state.data = erc.encodeFunctionData("approve", [share, 80n]);
    if (outcome === "cancelled") { state.to = account; state.data = "0x"; }
    state.available = true;
    await recoverTransactions(reader, account);
    const [row] = await history();
    assert.equal(row.status, outcome);
    assert.deepEqual(row.hashes, [transactionHash, state.hash]);
    assert.equal(state.sends, 1);
  }
});

test("changed account and lagging RPC reject before signing", async () => {
  const { state, submit, history } = harness();
  state.account = share;
  await assert.rejects(submit(), /wallet/);
  state.account = account;
  state.height = block.number - 1;
  await assert.rejects(submit(), /review block/);
  assert.equal(state.sends, 0);
  assert.equal((await history()).length, 0);
});

test("native in-kind receipt minimum includes both strategy cash and the settlement basket constituent", async () => {
  const vault = new Interface(VAULT_ABI);
  const transfers = new Interface(["event Transfer(address indexed from,address indexed to,uint256 amount)"]);
  for (const delivered of [25n, 24n]) {
    const step: ReviewedStep = { ...approve, step: "redeemInKind", call: { to: share, value: 0n,
      data: vault.encodeFunctionData("redeemInKind", [1n, [20n], 25n, 1150n]) } };
    const logs = [{ address: share, ...vault.encodeEventLog("RedeemedInKind", [account, 1n, [20n], 5n]) },
      { address: token, ...transfers.encodeEventLog("Transfer", [share, account, delivered]) }];
    const { reader, submit, history } = harness(step, logs);
    reader.manifest = testDouble<import("../../../frontend/src/fusion/live/types.ts").DeploymentManifest>({
      chainId: 31337, venue: "clanker", contracts: { factory }, settlementToken: token, deploymentBlock: 5,
    });
    if (delivered === 25n) {
      await submit();
      assert.equal((await history())[0].status, "confirmed");
    } else {
      await assert.rejects(submit(), /does not verify the reviewed delivery/);
      assert.equal((await history())[0].status, "pending");
      assert.deepEqual((await history())[0].hashes, [transactionHash]);
    }
  }
});

test("deposit launch verifies the registered vault, funding and canonical block, and invalidates on reorg", async () => {
  const registry = new Interface(INDEX_FACTORY_ABI), vault = new Interface(INDEX_VAULT_ABI);
  const route = [0, [], [], []];
  const data = registry.encodeFunctionData("createPortfolio", [["Portfolio", "P", "ipfs://P", id("salt"),
    [token], [45n], [route], 50n, 1150n]]);
  const shares = 45n * 10n ** 12n;
  const logs = [{ address: factory, ...registry.encodeEventLog("PortfolioCreated", [account, share, share, shares, 45n]) },
    { address: share, ...vault.encodeEventLog("Deposited", [account, shares, 45n, [45n]]) }];
  const { state, submit, history, reader } = harness({ ...approve, step: "create", launch: { vault: share, share },
    call: { to: factory, value: 0n, data } }, logs);
  const replies = new Map<string, unknown>([["predictVault", share], ["isVault", true], ["vaultOf", share], ["creator", account],
    ["factory", factory], ["executor", factory], ["settlementToken", token], ["constituents", [token]], ["executionRoute", route]]);
  reader.provider.call = async tx => {
    assert.equal(tx.blockTag, mined.number);
    const abi = tx.to === factory ? registry : vault;
    const parsed = abi.parseTransaction({ data: String(tx.data) });
    assert.ok(parsed);
    return abi.encodeFunctionResult(parsed.name, [replies.get(parsed.name)]);
  };
  const events: LaunchEvent[] = [];
  const unsubscribe = subscribeLaunchEvidence(e => events.push(e));
  try {
    await submit();
    assert.equal(events[0].state, "verified");
    assert.equal(events[0].evidence.share, share);
    assert.equal(events[0].evidence.vault, share);
    assert.equal(events[0].evidence.block.hash, mined.hash);
    state.canonical = id("reorg");
    state.available = false;
    await recoverTransactions(reader, account);
    assert.equal(events[1].state, "reorged");
    assert.equal((await history())[0].status, "reorged");
    assert.equal(state.sends, 1);
  } finally { unsubscribe(); }
})
