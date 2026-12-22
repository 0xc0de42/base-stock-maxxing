import { present } from "../../../scripts/lib/values.cts";
import { deploymentFixture } from "../../helpers/fixtures.cts";
import { arrayValue } from "../../helpers/assert-values.cts";
import { testDouble } from "../../helpers/test-double.cts";
type BundledModules = {
  discovery: typeof import("../../../frontend/src/fusion/live/discovery.ts");
  units: typeof import("../../../frontend/src/fusion/live/units.ts");
  confirmation: typeof import("../../../frontend/src/fusion/live/confirmation.ts");
  activity: typeof import("../../../frontend/src/fusion/live/activity.ts");
  originalHost: typeof import("../../../frontend/src/fusion/live/originalHost.ts");
  backend: typeof import("../../../frontend/src/fusion/live/backend.ts");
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
    "discovery",
    "units",
    "confirmation",
    "activity",
    "originalHost",
    "backend",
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
const { RegistryDiscovery } = bundled("discovery"),
  { errorMessage } = bundled("units");
const { confirmedTransaction } = bundled("confirmation");
const iface = new Interface(
  require("./src/fusion/live/abis/FusionFactory.json"),
);
const address = (n: BigNumberish) => getAddress(toBeHex(n, 20));
const manifest = deploymentFixture({ venue: "clanker", deploymentBlock: 1 });
const block = (n: number, branch = "a") => ({
  number: n,
  hash: id(`${branch}-${n}`),
  timestamp: (branch === "a" ? 1000 : 2000) + n,
});
function launch(n: number, token: number, branch = "a") {
  const event = iface.encodeEventLog(
    present(iface.getEvent("PortfolioLaunched")),
    [
      address(2),
      address(token + 1),
      address(token),
      ZeroHash,
      100n,
      10n,
      ZeroHash,
    ],
  );
  return {
    ...event,
    address: manifest.contracts.factory,
    blockNumber: n,
    blockHash: block(n, branch).hash,
    removed: false,
  };
}

test("registry queues overlapping snapshots, bounds ranges and filters future events", async () => {
  let active = 0,
    maximum = 0;
  const logs = [launch(1, 10), launch(3, 20)];
  const provider = {
    getBlock: async (n: number) => block(n),
    getLogs: async (filter: { toBlock: number; fromBlock: number }) => {
      active++;
      maximum = Math.max(maximum, active);
      assert(filter.toBlock - filter.fromBlock < 2000);
      await new Promise((resolve) => setImmediate(resolve));
      active--;
      return logs.filter(
        (log) =>
          log.blockNumber >= filter.fromBlock &&
          log.blockNumber <= filter.toBlock,
      );
    },
  };
  const discovery = new RegistryDiscovery(
    testDouble<import("ethers").AbstractProvider>(provider),
    manifest,
  );
  const snapshots = await Promise.all([
    discovery.load(block(1)),
    discovery.load(block(3)),
    discovery.load(block(2)),
  ]);
  assert.deepEqual(
    snapshots.map((rows) => rows.length),
    [1, 2, 1],
  );
  assert.equal(maximum, 1, "registry checkpoint scans must not overlap");
});

test("registry rescans a replaced chain and rejects a stale snapshot hash", async () => {
  let branch = "a";
  const provider = {
    getBlock: async (n: number) => block(n, branch),
    getLogs: async (filter: { fromBlock: number; toBlock: number }) =>
      [launch(1, branch === "a" ? 10 : 20, branch)].filter(
        (log) =>
          log.blockNumber >= filter.fromBlock &&
          log.blockNumber <= filter.toBlock,
      ),
  };
  const discovery = new RegistryDiscovery(
    testDouble<import("ethers").AbstractProvider>(provider),
    manifest,
  );
  const [original] = await discovery.load(block(2));
  assert.equal(original.token, address(10));
  assert.equal(original.launchedAt, block(1).timestamp);
  branch = "b";
  const [replacement] = await discovery.load(block(2, branch));
  assert.equal(replacement.token, address(20));
  assert.equal(replacement.launchedAt, block(1, branch).timestamp);
  await assert.rejects(() => discovery.load(block(2, "a")), /reorganized/);
});

test("registry retains each verified launch time and keeps markets with unavailable history", async () => {
  const logs = [
    launch(1, 10),
    launch(1, 20),
    launch(2, 30),
    launch(3, 40, "b"),
  ];
  const reads: number[] = [];
  const provider = {
    getLogs: async ({
      fromBlock,
      toBlock,
    }: {
      fromBlock: number;
      toBlock: number;
    }) =>
      logs.filter(
        (log) => log.blockNumber >= fromBlock && log.blockNumber <= toBlock,
      ),
    getBlock: async (n: number) => {
      reads.push(n);
      if (n === 2) throw Error("Historical block unavailable");
      return block(n);
    },
  };
  const discovery = new RegistryDiscovery(
    testDouble<import("ethers").AbstractProvider>(provider),
    manifest,
  );
  for (const head of [4, 4, 5]) {
    const markets = await discovery.load(block(head));
    assert.deepEqual(
      markets.map((m) => m.launchedAt),
      [1001, 1001, undefined, undefined],
    );
  }
  assert.deepEqual(
    reads.filter((n) => n < 4),
    [1, 2, 3],
  );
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

test("same-call fee replacement confirms while cancelling or changing the call never succeeds", async () => {
  const original = id("original submitted transaction"),
    replacementHash = id("mined replacement");
  for (const scenario of [
    {
      reason: "repriced",
      cancelled: false,
      receiptStatus: 1,
      status: "confirmed",
      succeeds: true,
    },
    {
      reason: "repriced",
      cancelled: false,
      receiptStatus: 0,
      status: "reverted",
      error: /reverted/,
    },
    {
      reason: "cancelled",
      cancelled: true,
      receiptStatus: 1,
      status: "cancelled",
      error: /cancelled/,
    },
    {
      reason: "replaced",
      cancelled: true,
      receiptStatus: 1,
      status: "replaced",
      error: /different call/,
    },
  ]) {
    const receipt = { hash: replacementHash, status: scenario.receiptStatus },
      progress: Progress[] = [];
    const tx = {
      hash: original,
      wait: async () => {
        throw {
          code: "TRANSACTION_REPLACED",
          reason: scenario.reason,
          cancelled: scenario.cancelled,
          receipt,
        };
      },
    };
    if (scenario.succeeds)
      assert.equal(
        await confirmedTransaction(tx, (value) => progress.push(value)),
        receipt,
      );
    else
      await assert.rejects(
        () => confirmedTransaction(tx, (value) => progress.push(value)),
        scenario.error!,
      );
    assert.equal(progress.length, 1);
    assert.equal(progress[0].replacedHash, original);
    assert.equal(progress[0].hash, replacementHash);
    assert.equal(progress[0].transactionStatus, scenario.status);
  }
});

test("a mined revert is terminal while an uncertain receipt remains pending", async () => {
  const hash = id("submitted"),
    progress: Progress[] = [];
  await assert.rejects(() =>
    confirmedTransaction(
      {
        hash,
        wait: async () => {
          throw { code: "CALL_EXCEPTION", receipt: { hash, status: 0 } };
        },
      },
      (value) => progress.push(value),
    ),
  );
  assert.equal(progress[0].transactionStatus, "reverted");
  progress.length = 0;
  await assert.rejects(
    () =>
      confirmedTransaction(
        {
          hash,
          wait: async () => {
            throw new Error("RPC unavailable");
          },
        },
        (value) => progress.push(value),
      ),
    /RPC unavailable/,
  );
  assert.equal(
    progress.length,
    0,
    "an unknown outcome must not be labelled cancelled or reverted",
  );
});

test("unavailable receipt status remains pending, including after repricing", async () => {
  const hash = id("submitted"),
    progress: Progress[] = [];
  await assert.rejects(
    confirmedTransaction(
      testDouble<import("ethers").TransactionResponse>({
        hash,
        wait: async () => ({ hash, status: null }),
      }),
      (p) => arrayValue(progress).push(p),
    ),
    /unavailable/,
  );
  assert.deepEqual(progress, []);
  const repriced = {
    code: "TRANSACTION_REPLACED",
    reason: "repriced",
    receipt: { hash: id("repriced"), status: null },
  };
  await assert.rejects(
    confirmedTransaction(
      {
        hash,
        wait: async () => {
          throw repriced;
        },
      },
      (p) => arrayValue(progress).push(p),
    ),
    /unavailable/,
  );
  assert.deepEqual(progress, [
    { stage: "confirming", hash: repriced.receipt.hash, replacedHash: hash },
  ]);
});

test("a superseded original-entry snapshot stops before reading factory and market contracts", async () => {
  const controller = new AbortController();
  const reads: unknown = [];
  const provider = {
    getNetwork: async () => ({ chainId: 31337n }),
    getBlock: async (tag: unknown) => {
      arrayValue(reads).push(tag);
      controller.abort();
      return block(1);
    },
    call: async () => {
      arrayValue(reads).push("eth_call");
      throw new Error("Unexpected contract read");
    },
  };
  const { LiveBackend } = bundled("backend");
  const { originalHost } = bundled("originalHost");
  const backend = new LiveBackend(
    {
      ...manifest,
      chainId: 31337,
      settlementToken: address(9),
      maxSupply: "100",
    },
    testDouble<import("ethers").AbstractProvider>(provider),
    async () => {
      throw new Error("Unexpected wallet signer request");
    },
  );
  const host = originalHost(backend, "public");
  await assert.rejects(host.load(undefined, controller.signal), {
    name: "AbortError",
  });
  assert.deepEqual(reads, ["latest"]);
});

test("original entry reload reconciles only scoped pending hashes, preserving uncertain and superseded outcomes", async (t) => {
  const { activityKey, activityScope, upsertActivity, readActivity } =
    bundled("activity");
  const { originalHost } = bundled("originalHost");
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
  const { asAddress } = bundled("units");
  const reader = testDouble<import("../../../frontend/src/fusion/live/journal.ts").Reader>({
    manifest: { chainId: chain, venue: "clanker", contracts: { factory }, maxSupply: "100" },
    provider: { getNetwork: async () => ({ chainId: BigInt(chain) }) },
  });
  const scope = activityKey(await activityScope(reader, asAddress(account)));
  const otherScope = activityKey(await activityScope(reader, asAddress(other)));
  data.set(scope, JSON.stringify({ favorites: [address(4)] }));
  const names = [
    "mined",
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
      hash: event.hash, kind: name === "approved" ? "approval" : "create",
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
  const host = originalHost(
    testDouble<
      import("../../../frontend/src/fusion/live/backend.ts").LiveBackend
    >({
      manifest: { chainId: chain, venue: "clanker", contracts: { factory }, maxSupply: "100" },
      load: async () => ({
        account,
        chainId: chain,
        factory,
        quote: { address: address(5) },
        block: { timestamp: 1 },
      }),
      provider: {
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
      },
    }),
    scope,
  );
  assert.deepEqual((await host.load(account)).live?.activityKeys, [scope]);
  assert.deepEqual(lookups.sort(), Object.values(hash).sort());
  const rows = readActivity(scope),
    byHash = Object.fromEntries(rows.map((row) => [row.hash, row]));
  assert.equal(byHash[hash.mined].status, "mined");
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
  const unsubscribe = subscribeActivity(key => observed.push([key, recoveredActivity(key, hash)?.status]));
  t.after(unsubscribe);
  upsertActivity(scope, pending);
  assert.equal(recoveredActivity(scope, hash), undefined);
  upsertActivity(scope, { ...pending, status: "confirmed", block: 102 });
  assert.equal(recoveredActivity(scope, hash), undefined, "Untracked presentation history is not canonical receipt evidence");
  upsertActivity(other, { ...pending, status: "confirmed", block: 102, tracked: true });
  assert.equal(recoveredActivity(scope, hash), undefined, "A different wallet or fork cannot resolve the original alert");
  upsertActivity(scope, { ...pending, status: "confirmed", block: 102, tracked: true });
  const recovered = recoveredActivity(scope, hash);
  assert.equal(recovered?.status, "confirmed");
  assert.equal(recovered?.hash, hash);
  assert.equal(recovered?.block, 102);
  assert.equal(recovered?.marketToken, marketToken);
  assert.deepEqual(observed.at(-1), [scope, "confirmed"], "Subscribers observe the persisted receipt in the same tab");
  const count = observed.length;
  upsertActivity(scope, pending);
  assert.equal(observed.length, count, "A stale callback cannot replace or repeat the canonical result");
  assert.equal(recoveredActivity(scope, hash)?.status, "confirmed");
  for (const status of ["pending", "mined", "reorged"] as const) {
    upsertActivity(scope, { ...pending, status, block: 102, tracked: true });
    assert.equal(recoveredActivity(scope, hash), undefined, "Unresolved or reorganized receipts cannot restore success");
  }
  upsertActivity(scope, { ...pending, status: "confirmed", tracked: true });
  assert.equal(recoveredActivity(scope, hash), undefined, "A terminal label without a verified block is insufficient");
  for (const status of ["reverted", "replaced", "cancelled", "confirmed"] as const) {
    upsertActivity(scope, { ...pending, hash: replacement, status, block: 103, tracked: true }, hash);
    assert.equal(recoveredActivity(scope, hash)?.hash, replacement);
    assert.equal(recoveredActivity(scope, hash)?.status, status, "Recovery preserves the actual terminal outcome");
  }
  unsubscribe();
  const stopped = observed.length;
  upsertActivity(scope, { ...pending, status: "confirmed", block: 104, tracked: true });
  assert.equal(observed.length, stopped);
});

test("wallet activity imports only provable legacy hashes and renews pending guards across local fork resets", async t => {
  const { activityKey, legacyActivityKey, readActivity, loadActivityKeys, quickBuyScope, upsertActivity } = bundled("activity");
  const { asAddress } = bundled("units");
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
    manifest: { ...manifest, chainId: 31337 },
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
  const first = activityKey(await quickBuyScope(reader, wallet, token));
  assert.deepEqual(await loadActivityKeys([unavailable, reader], wallet), [first]);
  assert.deepEqual(readActivity(first).map(row => [row.hash, row.status]), [[proven, "confirmed"]]);
  assert.equal(readActivity(legacy).length, 3);
  upsertActivity(first, pending);
  await assert.rejects(quickBuyScope(reader, wallet, token), /awaiting confirmation/);
  await quickBuyScope(reader, wallet, other);
  assert.notEqual(activityKey(await quickBuyScope(reader, other, token)), first);
  assert.notEqual(activityKey(await quickBuyScope(wrongFactory, wallet, token)), first);
  fork = "b";
  const [second] = await loadActivityKeys([reader], wallet);
  assert.notEqual(first, second);
  assert.equal(activityKey(await quickBuyScope(reader, wallet, token)), second);
  assert.deepEqual(readActivity(second), []);
  fork = "a";
  await assert.rejects(quickBuyScope(reader, wallet, token), /awaiting confirmation/);
  network = 1n;
  await assert.rejects(quickBuyScope(reader, wallet, token), /network changed/);
  assert.deepEqual(await loadActivityKeys([reader], wallet), []);
  network = 31337n;
  fork = "";
  await assert.rejects(quickBuyScope(reader, wallet, token), /deployment block/);
  assert.deepEqual(await loadActivityKeys([reader], wallet), []);
});

test("native shell rejects wrong networks and cancellation before reading contracts", async () => {
  const { LiveBackend } = bundled("backend");
  let calls = 0, network = 1n;
  const controller = new AbortController();
  const backend = new LiveBackend({ ...manifest, chainId: 31337 }, testDouble<import("ethers").AbstractProvider>({
    getNetwork: async () => ({ chainId: network }),
    getBlock: async () => { controller.abort(); return block(1); },
    call: async () => { calls++; throw new Error("Unexpected contract read"); },
    getLogs: async () => { throw new Error("Enumeration forbidden"); },
  }), async () => { throw new Error("Unexpected signing"); });
  const wrong = await backend.loadShell();
  assert.equal(wrong.kind, "error"); if (wrong.kind === "error") assert.equal(wrong.error.code, "READ_FAILED");
  network = 31337n;
  const cancelled = await backend.loadShell(undefined, controller.signal);
  assert.equal(cancelled.kind, "error"); if (cancelled.kind === "error") assert.equal(cancelled.error.code, "CANCELLED");
  assert.equal(calls, 0);
});

test("native shell has wallet context with zero enumeration and detail probes only the requested token", async () => {
  const { LiveBackend } = bundled("backend");
  const deployment = { ...manifest, chainId: 31337, maxSupply: "100" }, c = deployment.contracts;
  const signatures: Record<string, [string, unknown]> = {
    implementation: ["address", c.implementation], launchAdapter: ["address", c.adapter], executor: ["address", c.executor],
    settlementToken: ["address", deployment.settlementToken], maxSupply: ["uint256", 100n], priceGuard: ["address", c.guard],
    inventoryCustody: ["address", c.inventory], manager: ["address", address(88)], poolManager: ["address", address(88)],
    venue: ["bytes32", encodeBytes32String("CLANKER_V5")], executionVersion: ["uint256", 2n], decimals: ["uint8", 6],
    name: ["string", "USD Coin"], symbol: ["string", "USDC"], balanceOf: ["uint256", 23n], vaultOf: ["address", address(0)],
  };
  const abi = new Interface(Object.entries(signatures).map(([name, [type]]) =>
    `function ${name}(${name === "balanceOf" || name === "vaultOf" ? "address" : ""}) view returns(${type})`));
  const calls: string[] = [];
  const backend = new LiveBackend(deployment, testDouble<import("ethers").AbstractProvider>({
    getNetwork: async () => ({ chainId: 31337n }), getBlock: async () => block(1), getCode: async () => "0x01", getBalance: async () => 17n,
    getLogs: async () => { throw new Error("Enumeration forbidden"); },
    call: async (tx: { data: string }) => {
      const call = abi.parseTransaction(tx); assert.ok(call); calls.push(call.name);
      if (call.name === "vaultOf") assert.equal(call.args[0].toLowerCase(), address(10).toLowerCase());
      return abi.encodeFunctionResult(call.name, [signatures[call.name][1]]);
    },
  }), async () => { throw new Error("Unexpected signing"); });
  const shell = await backend.loadShell(`0x${address(7).slice(2)}`);
  assert.equal(shell.kind, "ok");
  if (shell.kind === "ok") { assert.equal(shell.value.markets.length, 0); assert.equal(shell.value.quoteBalance, 23n); assert.equal(shell.value.nativeBalance, 17n); }
  assert.ok(!calls.includes("vaultOf"));
  const detail = await backend.loadTokenSnapshot({ chainId: 8453, address: address(10) });
  assert.equal(detail.kind, "error"); if (detail.kind === "error") assert.equal(detail.error.code, "NOT_FOUND");
  assert.equal(calls.filter(name => name === "vaultOf").length, 1);
});
