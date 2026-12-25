import type { Result } from "@fusion/catalog-contracts";
import { present } from "../../../scripts/lib/values.cts";
import type { IndexDeployment } from "../../../frontend/src/fusion/index/types.ts";
import { asAddress } from "../../../frontend/src/fusion/live/units.ts";
import { arrayValue } from "../../helpers/assert-values.cts";
import { testDouble } from "../../helpers/test-double.cts";
type BundledModules = {
  units: typeof import("../../../frontend/src/fusion/live/units.ts");
  activity: typeof import("../../../frontend/src/fusion/live/activity.ts");
};
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { build } from "esbuild";
import {
  encodeBytes32String,
  getAddress,
  Interface,
  id,
  toBeHex,
  ZeroHash,
  BigNumberish,
} from "ethers";
import { Progress } from "../../../frontend/src/fusion/live/types.ts";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../frontend",
);
const require = createRequire(path.join(root, "package.json"));
const Module = require("node:module");
const compiled = await build({
  entryPoints: [
    "units",
    "activity",
  ].map((n) => path.join(root, "src/fusion/live", `${n}.ts`)),
  bundle: true,
  platform: "node",
  format: "cjs",
  external: ["ethers"],
  write: false,
  outdir: "/unused-common-tests",
});
function bundled<K extends keyof BundledModules>(name: K): BundledModules[K] {
  const m = new Module(path.join(root, `${name}.test.cjs`));
  m.filename = path.join(root, `${name}.test.cjs`);
  m.paths = Module._nodeModulePaths(root);
  m._compile(
    compiled.outputFiles.find((f) => f.path.endsWith(`/${name}.js`))!.text,
    m.filename,
  );
  return m.exports;
}
const { errorMessage } = bundled("units");
function accepted<T>(result: Result<T, { message: string }>): T {
  if (result.kind === "error") assert.fail(result.error.message);
  return result.value;
}
const address = (n: BigNumberish) => getAddress(toBeHex(n, 20));
const manifest: IndexDeployment = {
  schemaVersion: 1, issuanceModel: "deposit", executionVersion: 2, chainId: 31337, deploymentBlock: 1,
  settlementToken: asAddress(toBeHex(100, 20)),
  contracts: { factory: asAddress(toBeHex(1, 20)), implementation: asAddress(toBeHex(2, 20)), executor: asAddress(toBeHex(4, 20)) },
};
const block = (n: number, branch = "a") => ({
  number: n,
  hash: id(`${branch}-${n}`),
  timestamp: (branch === "a" ? 1000 : 2000) + n,
});
test("known revert data yields actionable messages without inventing an oracle cause", () => {
  assert.match(
    errorMessage({ data: id("DispatchRequired()").slice(0, 10) }),
    /Collect.*native venue revenue/,
  );
  assert.match(
    errorMessage({
      info: { error: { data: id("PriceUnavailable()").slice(0, 10) } },
    }),
    /30 minutes.*recent observation.*liquidity/,
  );
  assert.match(
    errorMessage({ data: id("PriceDeviation()").slice(0, 10) }),
    /allowed 2%/,
  );
  assert.equal(
    errorMessage({
      shortMessage: "could not coalesce error",
      error: { message: "Rate limit at https://secret.example/key" },
    }),
    "Rate limit at [RPC endpoint]",
  );
  assert.equal(
    errorMessage({ shortMessage: "could not coalesce error" }),
    "The RPC provider could not complete the request.",
  );
  assert.equal(
    errorMessage(new Error("Fetch https://secret.example/key failed")),
    "Fetch [RPC endpoint] failed",
  );
});

test("original entry reload reconciles only scoped pending hashes, preserving uncertain and superseded outcomes", async (t) => {
  const { activityKey, activityScope, loadActivityKeys, upsertActivity, readActivity } =
    bundled("activity");
  const data = new Map<string, string>();
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => data.set(key, value),
    },
  });
  t.after(() =>
    previous
      ? Object.defineProperty(globalThis, "localStorage", previous)
      : Reflect.deleteProperty(globalThis, "localStorage"),
  );
  const factory = address(1),
    account = address(2),
    other = address(3),
    chain = 31337;
  const reader = testDouble<import("../../../frontend/src/fusion/live/journal.ts").Reader>({
    manifest,
    provider: { getNetwork: async () => ({ chainId: BigInt(chain) }), getBlock: async (height: number) => block(height) },
  });
  const scope = activityKey(accepted(await activityScope(reader, asAddress(account))));
  const otherScope = activityKey(accepted(await activityScope(reader, asAddress(other))));
  data.set(scope, JSON.stringify({ favorites: [address(4)] }));
  const names = [
    "created",
    "deposited",
    "approved",
    "reverted",
    "missing",
    "rpc error",
    "wrong sender",
    "wrong hash",
    "cancelled while reading",
  ];
  const hash = Object.fromEntries(names.map((name) => [name, id(name)]));
  const record = (name: string, event: Progress, who = account) => {
    if (event.hash) upsertActivity(who === account ? scope : otherScope, {
      hash: event.hash, kind: name === "approved" ? "approval" : name === "created" ? "create" : "deposit",
      status: event.transactionStatus ?? "pending", at: Date.now(),
    }, event.replacedHash);
  };
  record("rejected", { stage: "failed", message: "User rejected" });
  assert.deepEqual(readActivity(scope), []);
  for (const name of names)
    record(name, { stage: "confirming", hash: hash[name] });
  record(
    "other wallet",
    { stage: "confirming", hash: id("other wallet") },
    other,
  );
  const lookups: string[] = [];
  const source = {
    manifest,
    provider: testDouble<import("ethers").AbstractProvider>({
      getNetwork: async () => ({ chainId: BigInt(chain) }),
      getBlock: async (height: number) => block(height),
      getTransactionReceipt: async (tx: string) => {
        lookups.push(tx);
        if (tx === hash.missing) return null;
        if (tx === hash["rpc error"]) throw Error("RPC unavailable");
        if (tx === hash["cancelled while reading"])
          record("replacement", {
            stage: "cancelled",
            hash: id("cancellation"),
            replacedHash: tx,
            transactionStatus: "cancelled",
          });
        return {
          hash: tx === hash["wrong hash"] ? id("unrelated") : tx,
          to: factory,
          from: tx === hash["wrong sender"] ? other : account,
          status: tx === hash.reverted ? 0 : 1,
          blockHash: block(42).hash,
          blockNumber: 42,
        };
      },
    }),
  };
  assert.deepEqual(await loadActivityKeys([source], asAddress(account)), [scope]);
  assert.deepEqual(lookups.sort(), Object.values(hash).sort());
  const rows = readActivity(scope),
    byHash = Object.fromEntries(rows.map((row) => [row.hash, row]));
  assert.equal(byHash[hash.created].status, "pending", "Only the journal verifies a creation");
  assert.equal(byHash[hash.deposited].status, "confirmed");
  assert.equal(byHash[hash.approved].status, "confirmed");
  assert.equal(byHash[hash.approved].block, 42);
  assert.equal(byHash[hash.reverted].status, "reverted");
  for (const name of ["missing", "rpc error", "wrong sender", "wrong hash"])
    assert.equal(byHash[hash[name]].status, "pending");
  assert.equal(byHash[hash["cancelled while reading"]], undefined);
  assert.equal(byHash[id("cancellation")].status, "cancelled");
  assert.deepEqual(JSON.parse(present(data.get(scope))).favorites, [
    address(4),
  ]);
  assert.equal(
    readActivity(otherScope)[0].status,
    "pending",
  );
});

test("receipt recovery notifies the submitting tab and restores only scoped journal-verified terminal activity", t => {
  const { activityKey, upsertActivity, recoveredActivity, subscribeActivity } = bundled("activity");
  const data = new Map<string, string>();
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
  } });
  t.after(() => previous ? Object.defineProperty(globalThis, "localStorage", previous) : Reflect.deleteProperty(globalThis, "localStorage"));
  const scope = activityKey("original-wallet-and-fork"), other = activityKey("different-wallet-or-fork");
  const hash = id("interrupted-quick-buy"), replacement = id("replaced-quick-buy"), marketToken = address(4);
  const pending = { hash, kind: "depositQuote", status: "pending" as const, at: 1, marketToken };
  const observed: Array<[string, string | undefined]> = [];
  const found = (key: ReturnType<typeof activityKey>) => {
    const saved = recoveredActivity(key, hash);
    return saved.kind === "some" ? saved.value : undefined;
  };
  const unsubscribe = subscribeActivity(key => observed.push([key, found(key)?.status]));
  t.after(unsubscribe);
  upsertActivity(scope, pending);
  assert.deepEqual(recoveredActivity(scope, hash), { kind: "none" });
  upsertActivity(scope, { ...pending, status: "confirmed", block: 102 });
  assert.deepEqual(recoveredActivity(scope, hash), { kind: "none" }, "Untracked presentation history is not canonical receipt evidence");
  upsertActivity(other, { ...pending, status: "confirmed", block: 102, tracked: true });
  assert.deepEqual(recoveredActivity(scope, hash), { kind: "none" }, "A different wallet or fork cannot resolve the original alert");
  upsertActivity(scope, { ...pending, status: "confirmed", block: 102, tracked: true });
  const recovered = found(scope);
  assert.equal(recovered?.status, "confirmed");
  assert.equal(recovered?.hash, hash);
  assert.equal(recovered?.block, 102);
  assert.equal(recovered?.marketToken, marketToken);
  assert.deepEqual(observed.at(-1), [scope, "confirmed"], "Subscribers observe the persisted receipt in the same tab");
  const count = observed.length;
  upsertActivity(scope, pending);
  assert.equal(observed.length, count, "A stale callback cannot replace or repeat the canonical result");
  assert.equal(found(scope)?.status, "confirmed");
  for (const status of ["pending", "mined", "reorged"] as const) {
    upsertActivity(scope, { ...pending, status, block: 102, tracked: true });
    assert.deepEqual(recoveredActivity(scope, hash), { kind: "none" }, "Unresolved or reorganized receipts cannot restore success");
  }
  upsertActivity(scope, { ...pending, status: "confirmed", tracked: true });
  assert.deepEqual(recoveredActivity(scope, hash), { kind: "none" }, "A terminal label without a verified block is insufficient");
  for (const status of ["reverted", "replaced", "cancelled", "confirmed"] as const) {
    upsertActivity(scope, { ...pending, hash: replacement, status, block: 103, tracked: true }, hash);
    assert.equal(found(scope)?.hash, replacement);
    assert.equal(found(scope)?.status, status, "Recovery preserves the actual terminal outcome");
  }
  unsubscribe();
  const stopped = observed.length;
  upsertActivity(scope, { ...pending, status: "confirmed", block: 104, tracked: true });
  assert.equal(observed.length, stopped);
});

test("wallet activity imports only provable legacy hashes and renews pending guards across local fork resets", async t => {
  const { activityKey, legacyActivityKey, readActivity, loadActivityKeys, quickBuyScope, upsertActivity } = bundled("activity");
  const wallet = asAddress(address(2)), token = asAddress(address(3)), other = asAddress(address(4));
  const data = new Map<string, string>();
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
  } });
  t.after(() => previous ? Object.defineProperty(globalThis, "localStorage", previous) : Reflect.deleteProperty(globalThis, "localStorage"));
  let fork = "a", network = 31337n;
  const proven = id("proven"), unresolved = id("unresolved"), orphan = id("orphan");
  const legacy = legacyActivityKey(31337, manifest.contracts.factory, wallet);
  const pending = { kind: "quickBuy", status: "pending" as const, at: 2, marketToken: token, hash: unresolved };
  data.set(legacy, JSON.stringify({ transactions: [pending, { ...pending, hash: proven }, { ...pending, hash: orphan }] }));
  const reader = {
    manifest,
    provider: testDouble<import("ethers").AbstractProvider>({
      getNetwork: async () => ({ chainId: network }),
      getBlock: async (height: number) => fork ? block(height, fork) : null,
      getTransactionReceipt: async (hash: string) => hash === unresolved ? null : {
        hash, status: 1, from: wallet, blockNumber: 2, blockHash: block(2, hash === orphan ? "orphan" : "a").hash,
      },
    }),
  };
  const wrongFactory = { ...reader, manifest: { ...reader.manifest, contracts: { ...manifest.contracts, factory: other } } };
  const unavailable = { ...reader, provider: testDouble<import("ethers").AbstractProvider>({
    getNetwork: async () => ({ chainId: network }), getBlock: async () => null,
  }) };
  const awaiting = { kind: "error", error: {
    code: "PURCHASE_PENDING", message: "Previous Quick Buy transaction is awaiting confirmation: " + unresolved,
  } };
  const first = activityKey(accepted(await quickBuyScope(reader, wallet, token)));
  assert.deepEqual(await loadActivityKeys([unavailable, reader], wallet), [first]);
  assert.deepEqual(readActivity(first).map(row => [row.hash, row.status]), [[proven, "confirmed"]]);
  assert.equal(readActivity(legacy).length, 3);
  upsertActivity(first, pending);
  assert.deepEqual(await quickBuyScope(reader, wallet, token), awaiting);
  assert.equal(activityKey(accepted(await quickBuyScope(reader, wallet, other))), first);
  assert.notEqual(activityKey(accepted(await quickBuyScope(reader, other, token))), first);
  assert.notEqual(activityKey(accepted(await quickBuyScope(wrongFactory, wallet, token))), first);
  fork = "b";
  const [second] = await loadActivityKeys([reader], wallet);
  assert.notEqual(first, second);
  assert.equal(activityKey(accepted(await quickBuyScope(reader, wallet, token))), second);
  assert.deepEqual(readActivity(second), []);
  fork = "a";
  assert.deepEqual(await quickBuyScope(reader, wallet, token), awaiting);
  network = 1n;
  assert.deepEqual(await quickBuyScope(reader, wallet, token), { kind: "error", error: {
    code: "WRONG_NETWORK", message: "The RPC network changed. Refresh and try again.",
  } });
  assert.deepEqual(await loadActivityKeys([reader], wallet), []);
  network = 31337n;
  fork = "";
  assert.deepEqual(await quickBuyScope(reader, wallet, token), { kind: "error", error: {
    code: "DEPLOYMENT_UNVERIFIED", message: "The RPC cannot verify this deployment block yet.",
  } });
  assert.deepEqual(await loadActivityKeys([reader], wallet), []);
});

test("a chain that changes while receipts are read leaves the saved history as it was", async t => {
  const { activityKey, activityScope, loadActivityKeys, readActivity, reconcileActivity, subscribeActivity, upsertActivity } = bundled("activity");
  const wallet = asAddress(address(2)), data = new Map<string, string>();
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (full) throw new Error("Storage is full");
      data.set(key, value);
    },
  } });
  t.after(() => previous ? Object.defineProperty(globalThis, "localStorage", previous) : Reflect.deleteProperty(globalThis, "localStorage"));
  let full = false, fork = "a", network = 31337n, whileReading = () => {};
  const reader = {
    manifest,
    provider: testDouble<import("ethers").AbstractProvider>({
      getNetwork: async () => ({ chainId: network }),
      getBlock: async (height: number) => block(height, height === 1 ? fork : "a"),
      getTransactionReceipt: async (hash: string) => {
        whileReading();
        return { hash, status: 1, from: wallet, blockNumber: 2, blockHash: block(2).hash };
      },
    }),
  };
  const scope = accepted(await activityScope(reader, wallet)), key = activityKey(scope);
  upsertActivity(key, { hash: id("bought"), kind: "quickBuy", status: "pending", at: 1 });
  const statuses = () => readActivity(key).map(row => row.status);
  let notified = 0;
  t.after(subscribeActivity(() => notified++));

  whileReading = () => { fork = "b"; };
  assert.deepEqual(await reconcileActivity(reader, wallet, scope), { kind: "error", error: {
    code: "DEPLOYMENT_CHANGED", message: "The deployment changed during history recovery.",
  } });
  fork = "a";
  assert.deepEqual(await loadActivityKeys([reader], wallet), [], "The page isn't given a history of the replaced chain");
  fork = "a";
  whileReading = () => { network = 1n; };
  assert.deepEqual(await reconcileActivity(reader, wallet, scope), { kind: "error", error: {
    code: "WRONG_NETWORK", message: "The RPC network changed. Refresh and try again.",
  } });
  network = 31337n;
  whileReading = () => {};
  full = true;
  assert.deepEqual(await reconcileActivity(reader, wallet, scope), { kind: "ok", value: undefined });
  assert.deepEqual([statuses(), notified], [["pending"], 0]);

  full = false;
  assert.deepEqual(await loadActivityKeys([reader], wallet), [key]);
  assert.deepEqual([statuses(), notified], [["confirmed"], 1]);
});
