import { present } from "../../../scripts/lib/values.cts";
import { arrayValue } from "../../helpers/assert-values.cts";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import {
  AbiCoder,
  BytesLike,
  Interface,
  encodeBytes32String,
  id,
  keccak256,
} from "ethers";

const dir = await mkdtemp(join(process.cwd(), ".original-launch-test-"));
after(() => rm(dir, { recursive: true, force: true }));
const file = join(dir, "launch.mts");
await build({
  entryPoints: ["src/fusion/live/originalLaunch.ts"],
  outfile: file,
  bundle: true,
  platform: "node",
  format: "esm",
  packages: "external",
});
const {
  originalV5FixedFields,
  buildOriginalLaunch,
  reprepareApprovedLaunch,
  prepareOriginalLaunch,
  verifyOriginalLaunch,
} = await import(pathToFileURL(file).href);
const address = (n: number) => "0x" + n.toString(16).padStart(40, "0");
const one = 10n ** 18n;
const quote = { address: address(100), decimals: 6, symbol: "USDC" };
const form = {
  ...originalV5FixedFields,
  name: "Five",
  symbol: "five",
  seed: "1000000000",
  nav: "0.000000001",
  picks: [5, 4, 3, 2, 1].map((n) => ({ asset: address(n), weight: "20" })),
  dividends: "10",
  acc: "60",
  ret: "15",
  minStrategy: "1.234567",
  buyTax: "2",
  sellTax: "3.5",
  minHold: "0.0001",
  slippage: "1.25",
};
const funding = {
  mode: "withQuote",
  metadataURI: "ipfs://portfolio",
  reserveBudget: "7.25",
  minimumCreatorShares: "1",
  antiSnipeEnabled: false,
};
const priced = [1, 2, 3, 4, 5].map((n, i) => {
  const decimals = [0, 6, 8, 12, 18][i],
    token = address(n);
  return {
    token: { address: token, decimals, symbol: String(n) },
    ratio: { numerator: 50n * 10n ** BigInt(decimals), denominator: 1000000n },
    executionRoute: [
      {
        currency0: token,
        currency1: quote.address,
        tickSpacing: 10,
        fee: 0,
        hooks: address(99),
      },
    ],
  };
});
const make = (
  f = form,
  options = funding,
  inputs: Array<
    Omit<(typeof priced)[number], "executionRoute"> & {
      executionRoute: (typeof priced)[number]["executionRoute"] | null;
    }
  > = priced,
) => buildOriginalLaunch(f, options, quote, 2000000000n * one, inputs);

test("five target weights convert to sorted raw quantities across token decimals", () => {
  const { draft, basketCap, backingBudget, minimumHolding, reserveShares } =
    make();
  assert.deepEqual(
    draft.basket.assets,
    priced.map((p) => p.token.address),
  );
  assert.deepEqual(
    draft.basket.amounts,
    priced.map((p) => 10n * 10n ** BigInt(p.token.decimals)),
  );
  assert.deepEqual(
    draft.basket.routes,
    priced.map((p) => p.executionRoute),
  );
  assert.equal(backingBudget, 1000000n);
  assert.equal(basketCap, 1012500n);
  assert.equal(draft.maxQuote, 8262500n);
  assert.equal(draft.quoteBudget, 7250000n);
  assert.equal(reserveShares, 1000000000n * one);
  assert.equal(minimumHolding, 2000n * one);
  assert.deepEqual(draft.revenue, {
    denominator: 9000,
    accumulation: 6000,
    retirement: 1500,
    minStrategyQuote: 1234567n,
  });
  assert.equal(draft.venueOptions.sellTaxRate, 3500000n);
});

test("priced in-kind assets require no swap permission and keep reserve funding separate", () => {
  const partial = priced.map((p) => ({ ...p, executionRoute: null }));
  const { draft } = make(form, { ...funding, mode: "inKind" }, partial);
  assert.equal(draft.maxQuote, undefined);
  assert.equal(draft.quoteBudget, 7250000n);
  assert.deepEqual(draft.basket.routes, [[], [], [], [], []]);
  assert.throws(() => make(form, funding, partial), /validated route/);
  assert.throws(
    () => make(form, { ...funding, mode: "inKind" }, []),
    /verified spot price/,
  );
});

test("unsupported economics, duplicate assets and unrepresentable allocations fail closed", () => {
  for (const patch of [
    { taxDays: "30" },
    { lp: "10" },
    { dividendToken: "self" },
    { poolShares: "1" },
  ])
    assert.throws(() => make({ ...form, ...patch }), /unsupported fields/);
  assert.throws(
    () =>
      make({
        ...form,
        picks: form.picks.map((p: { asset: string; weight: string }) => ({
          ...p,
          asset: address(1),
        })),
      }),
    /unique/,
  );
  assert.throws(() => make({ ...form, nav: "0.00000000002" }), /Backing for/);
  assert.throws(() => make({ ...form, ret: "31" }), /allocations/);
  assert.throws(
    () => make(form, { ...funding, reserveBudget: "0.0000001" }),
    /decimal places/,
  );
});

test("approvals reprepare the exact reviewed basket, native salt and deadline without launching", async () => {
  const built = make();
  const salt = "0x" + "ef".repeat(32),
    deadline = 123456n,
    account = address(8);
  const transaction = { to: address(10), data: "0x1234", value: 0n };
  const plan = {
    simulation: "needs-approval",
    blockers: [],
    transaction,
    binding: { account },
    nativePlan: { launchConfig: { salt, deadline } },
  };
  const review = { ...built, plan };
  const calls: unknown = [];
  const backend = {
    approve: async (p: unknown) => {
      assert.equal(p, plan);
      arrayValue(calls).push("approve");
    },
    prepareLaunch: async (who: unknown, draft: unknown) => {
      assert.deepEqual(draft, { ...built.draft, salt, deadline });
      assert.equal(who, account);
      arrayValue(calls).push("simulate");
      return { simulation: "passed", transaction };
    },
  };
  const refreshed = await reprepareApprovedLaunch(backend, review);
  assert.deepEqual(calls, ["approve", "simulate"]);
  assert.equal(refreshed.plan.simulation, "passed");
  await assert.rejects(
    reprepareApprovedLaunch(
      {
        ...backend,
        approve: async () => {
          throw Error("User rejected");
        },
      },
      review,
    ),
    /User rejected/,
  );
  await assert.rejects(
    reprepareApprovedLaunch(
      {
        approve: async () => {},
        prepareLaunch: async () => ({
          transaction: { ...transaction, data: "0x5678" },
        }),
      },
      review,
    ),
    /terms changed after approval/,
  );
  assert.deepEqual(calls, ["approve", "simulate"]);
});

test("preparation rejects public chain manifests before reading or submitting", async () => {
  await assert.rejects(
    prepareOriginalLaunch(
      { manifest: { chainId: 8453, venue: "clanker" as const } },
      address(1),
      form,
      funding,
    ),
    /Transactions are disabled/,
  );
});

test("legacy and typed factory launches recover after reload only with matching receipt-block evidence", async (t) => {
  const load = async (name: string) =>
    new Interface(
      JSON.parse(await readFile(`src/fusion/live/abis/${name}.json`, "utf8")),
    );
  const factory = await load("FusionFactory"),
    vault = await load("FusionVault");
  const erc = new Interface([
    "function balanceOf(address) view returns(uint256)",
  ]);
  const registry = address(501),
    share = address(502),
    createdVault = address(503),
    creator = address(504);
  const { draft } = make();
  const cap = draft.seedShares + 100n;
  const pool = [quote.address, share, 0, 10, address(99)];
  const poolId = keccak256(
    AbiCoder.defaultAbiCoder().encode(
      ["address", "address", "uint24", "int24", "address"],
      pool,
    ),
  );
  const event = factory.encodeEventLog(
    present(factory.getEvent("PortfolioLaunched")),
    [
      creator,
      createdVault,
      share,
      poolId,
      draft.seedShares,
      one,
      encodeBytes32String("CLANKER_V5"),
    ],
  );
  const hash = "0x" + "11".repeat(32),
    blockHash = "0x" + "ab".repeat(32);
  const receipt = {
    hash,
    blockNumber: 77,
    blockHash,
    to: registry,
    from: creator,
    status: 1,
    logs: [{ address: registry, ...event }],
  };
  const adapter = address(510);
  const predictor = new Interface([
    "function predictToken(address,address,(string,string,string,bytes32,uint256,uint256,uint256,uint256,uint256,bytes)) view returns(address)",
  ]);
  const config = [
    draft.name,
    draft.symbol,
    draft.metadataURI,
    blockHash,
    cap,
    draft.seedShares,
    draft.minCreatorShares,
    draft.quoteBudget,
    1000n,
    "0x1234",
  ];
  const tx = {
    hash,
    from: creator,
    to: registry,
    chainId: 31337n,
    blockHash,
    blockNumber: 77,
    data: "0x",
  };
  let shortfall = 0n;
  let storedFee = 3000;
  let canonicalHash = blockHash;
  const provider = {
    getTransactionReceipt: async () => receipt,
    getBlock: async () => ({ number: 77, hash: canonicalHash }),
    getNetwork: async () => ({ chainId: tx.chainId }),
    getTransaction: async () => tx,
    call: async (tx: { blockTag: unknown; to: string; data: string }) => {
      assert.equal(tx.blockTag, 77);
      if (tx.to.toLowerCase() === adapter) {
        const args = predictor.decodeFunctionData("predictToken", tx.data);
        assert.equal(args[0].toLowerCase(), createdVault);
        assert.deepEqual(Array.from(args[2]), config);
        return predictor.encodeFunctionResult("predictToken", [share]);
      }
      const iface =
        tx.to.toLowerCase() === registry
          ? factory
          : tx.to.toLowerCase() === createdVault
            ? vault
            : erc;
      const call = iface.parseTransaction({ data: tx.data });
      const output: Record<string, unknown[]> = {
        predictVault: [createdVault],
        vaultOf: [createdVault],
        isVault: [true],
        token: [share],
        constituents: [draft.basket.assets],
        inventory: [100n],
        outstandingSupply: [draft.seedShares],
        balanceOf: [one],
        pool,
      };
      if (call!.name === "executionRoute")
        return iface.encodeFunctionResult(call!.name, [
          {
            protocol: 1,
            v4: [],
            tokens: [quote.address, call!.args[0]],
            fees: [storedFee],
          },
        ]);
      const values =
        call!.name === "collateralBalance"
          ? [
              draft.basket.amounts[
                draft.basket.assets.indexOf(call!.args[0].toLowerCase())
              ] - shortfall,
            ]
          : output[call!.name];
      return iface.encodeFunctionResult(call!.name, values);
    },
  };
  const result = {
    hash: "0x" + "11".repeat(32),
    blockNumber: 77,
    createdVault,
    createdToken: share,
  };
  const plan = {
    draft,
    binding: { account: creator },
    nativePlan: {
      predictedVault: createdVault,
      predictedToken: share,
      launchConfig: { maxSupply: cap },
    },
  };
  const backend = {
    provider,
    manifest: {
      chainId: 31337,
      venue: "clanker" as "clanker" | "bankr",
      executionEnabled: true,
      maxSupply: cap.toString(),
      settlementToken: quote.address,
      contracts: { factory: registry, adapter },
    },
  };
  tx.data = factory.encodeFunctionData("createVaultInKind", [
    draft.basket,
    config,
    draft.revenue,
  ]);
  await verifyOriginalLaunch(backend, plan, result);
  shortfall = 1n;
  await verifyOriginalLaunch(backend, plan, result);
  const wrongBasket = {
    ...draft.basket,
    amounts: draft.basket.amounts.map((a: bigint) => a + 1n),
  };
  tx.data = factory.encodeFunctionData("createVaultInKind", [
    wrongBasket,
    config,
    draft.revenue,
  ]);
  await assert.rejects(
    verifyOriginalLaunch(backend, plan, result),
    /input verification failed/,
  );

  const activityFile = join(dir, "activity.mjs");
  await build({
    entryPoints: ["src/fusion/live/activity.ts"],
    outfile: activityFile,
    bundle: true,
    format: "esm",
    platform: "node",
    packages: "external",
  });
  const { activityKey, activityScope, readActivity, upsertActivity, reconcileActivity } =
    await import(pathToFileURL(activityFile).href);
  const saved = new Map();
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => saved.get(key),
      setItem: (key: string, value: string) => saved.set(key, value),
    },
  });
  t.after(() =>
    previous
      ? Object.defineProperty(globalThis, "localStorage", previous)
      : Reflect.deleteProperty(globalThis, "localStorage"),
  );
  const scope = await activityScope(backend, creator);
  async function refresh() {
    await reconcileActivity(backend, creator, scope);
    return readActivity(activityKey(scope))[0].status;
  }
  for (const method of [
    "createVaultInKind",
    "createVaultWithQuote",
    "createVaultWithRoutes",
  ]) {
    upsertActivity(activityKey(scope), { hash, kind: "create", status: "pending", at: Date.now() });
    const data = factory.encodeFunctionData(method, [
      method === "createVaultWithRoutes"
        ? {
            ...draft.basket,
            routes: draft.basket.assets.map((asset: string) => ({
              protocol: 1,
              v4: [],
              tokens: [quote.address, asset],
              fees: [3000],
            })),
          }
        : draft.basket,
      config,
      draft.revenue,
      ...(method !== "createVaultInKind" ? [draft.maxQuote] : []),
    ]);
    tx.data = "0x";
    assert.equal(await refresh(), "mined", "missing calldata");
    tx.data = data;
    shortfall = 1n;
    await verifyOriginalLaunch(backend, plan, result);
    shortfall = 0n;
    tx.from = address(999);
    assert.equal(await refresh(), "mined", "wrong transaction sender");
    tx.from = creator;
    canonicalHash = "0x" + "cd".repeat(32);
    assert.equal(await refresh(), "mined", "receipt block replaced");
    canonicalHash = blockHash;
    if (method === "createVaultWithRoutes") {
      storedFee = 500;
      assert.equal(await refresh(), "mined", "stored execution route differs");
      storedFee = 3000;
    }
    assert.equal(await refresh(), "confirmed");
    assert.deepEqual(
      Object.keys(readActivity(activityKey(scope))[0]).sort(),
      ["at", "block", "hash", "kind", "status"],
    );
  }
  // Recovery on Base is read-only and remains available even when writes are disabled.
  tx.chainId = 8453n;
  backend.manifest.chainId = 8453;
  backend.manifest.venue = "bankr";
  backend.manifest.executionEnabled = false;
  const bankrEvent = factory.encodeEventLog(
    present(factory.getEvent("PortfolioLaunched")),
    [
      creator,
      createdVault,
      share,
      poolId,
      draft.seedShares,
      one,
      id("BANKR_NATIVE"),
    ],
  );
  receipt.logs = [{ address: registry, ...bankrEvent }];
  const baseScope = await activityScope(backend, creator);
  upsertActivity(activityKey(baseScope), { hash, kind: "create", status: "pending", at: Date.now() });
  await reconcileActivity(backend, creator, baseScope);
  assert.equal(
    readActivity(activityKey(baseScope))[0].status,
    "confirmed",
  );
});

test("Bankr original form maps fee units and allows a zero native buy budget", () => {
  const built = buildOriginalLaunch(
    form,
    { ...funding, reserveBudget: "0" },
    quote,
    2000000000n * one,
    priced,
    "bankr",
  );
  assert.equal(built.draft.quoteBudget, 0n);
  assert.equal(built.draft.venueOptions.buyFeePips, 20000);
  assert.equal(built.draft.venueOptions.sellFeePips, 35000);
  assert.equal(built.draft.venueOptions.holdersBps, 1000);
  assert.equal(
    built.draft.venueOptions.poolShares,
    (built.draft.seedShares - built.draft.minCreatorShares).toString(),
  );
  assert.equal(built.minimumHolding, 0n);
  assert.throws(() => make(form, { ...funding, reserveBudget: "0" }), /budget/);
});

test("Bankr issues the selected creator allocation independently of swap slippage", () => {
  const { draft } = buildOriginalLaunch(
    { ...form, creatorShares: "2" },
    { ...funding, minimumCreatorShares: "1.9", reserveBudget: "0" },
    quote,
    2000000000n * one,
    priced,
    "bankr",
  );
  assert.equal(
    draft.venueOptions.poolShares,
    (draft.seedShares - 2n * one).toString(),
  );
  assert.equal(draft.minCreatorShares, (19n * one) / 10n);
  assert.equal(draft.quoteBudget, 0n);
});

test("each native venue preserves sorted mixed typed routes and reviewed basket amounts", () => {
  const assets = priced.slice(0, 2).map((asset, i) => ({
    ...asset,
    typedRoute:
      i === 0
        ? { kind: "v4" as const, pools: asset.executionRoute }
        : {
            kind: "v3" as const,
            tokens: [quote.address, asset.token.address],
            fees: [500],
          },
    executionRoute: i === 0 ? asset.executionRoute : null,
  }));
  const mixed = {
    ...form,
    picks: [
      { asset: assets[1].token.address, weight: "70" },
      { asset: assets[0].token.address, weight: "30" },
    ],
  };
  for (const venue of ["bankr", "clanker"]) {
    const nativeFunding = {
      ...funding,
      reserveBudget: venue === "bankr" ? "0" : funding.reserveBudget,
    };
    const { draft } = buildOriginalLaunch(
      mixed,
      nativeFunding,
      quote,
      2000000000n * one,
      assets,
      venue,
    );
    assert.deepEqual(
      draft.basket.assets,
      assets.map((asset) => asset.token.address),
    );
    assert.deepEqual(draft.basket.amounts, [15n, 35_000_000n]);
    assert.deepEqual(
      draft.basket.executionRoutes,
      assets.map((asset) => asset.typedRoute),
    );
  }
});
