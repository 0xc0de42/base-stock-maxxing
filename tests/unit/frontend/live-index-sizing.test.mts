import assert from "node:assert/strict";
import test from "node:test";
import { nativeBridge, nativeCurrency, nestedActionSchema } from "@fusion/catalog-contracts";
import { BASE_POOL_MANAGER } from "../../../frontend/src/fusion/live/valuation.ts";
import { muiHoldings, muiLaunch } from "../../fixtures/frontend/mui.mts";
import { Interface, ZeroAddress, keccak256, toBeHex, toQuantity, type JsonRpcProvider, type JsonRpcSigner, type Signer, type TransactionReceipt } from "ethers";
import { SeedClient, seedEvidence, verifySeedReceipt } from "../../../scripts/demo/seed-client.ts";
import { testDouble } from "../../helpers/test-double.cts";
import { vaultFixture } from "../catalog/fixtures/vault.mts";
import { FEE_VAULT_ABI, FEE_VAULT_FACTORY_ABI, INDEX_ERC20_ABI } from "../../../frontend/src/fusion/index/abi.ts";
import { IndexClient, earlierVaultClient, quoteFingerprint, creationMatches } from "../../../frontend/src/fusion/index/client.ts";
import { checkVaultLiquidity } from "../../../frontend/src/fusion/index/vaultLiquidity.ts";
import { asAddress, hashValue } from "../../../frontend/src/fusion/live/units.ts";
import { vaultFeeQuote } from "../../../frontend/src/fusion/index/feePolicy.ts";
import type { Checked } from "../../../frontend/src/fusion/live/receiptFailure.ts";
import { checkVaultFill } from "../../../frontend/src/fusion/live/vaultReceipt.ts";
import { vaultFeeInput, VAULT_FEE_DEFAULTS } from "../../../frontend/src/fusion/index/vaultFees.ts";
import { checkIndexLaunchReceipt } from "../../../frontend/src/fusion/live/indexReceipt.ts";
import { checkIndexBasketEligibility } from "../../../frontend/src/fusion/index/basketEligibility.ts";
import { runIndexQuickBuy } from "../../../frontend/src/fusion/index/quickBuy.ts";
import { journalScope, readEntries, validEntry, type Entry } from "../../../frontend/src/fusion/live/journal.ts";
import { trackedValue } from "../../../frontend/src/fusion/live/stepFailure.ts";
import { verifyOutcome } from "../../../frontend/src/fusion/live/receiptChecks.ts";
import { childCommitment, vaultReview, type VaultReview } from "../../../frontend/src/fusion/live/vaultReview.ts";
import type { IndexQuote, IndexCreateInput } from "../../../frontend/src/fusion/index/types.ts";

function reviewed(quote: IndexQuote): VaultReview {
  const review = vaultReview(quote);
  assert.equal(review.kind, "ok");
  return review.value;
}

const factory = toBeHex(101, 20), preview = toBeHex(102, 20), account = toBeHex(103, 20);
const first = toBeHex(1, 20), second = toBeHex(2, 20);
const block = { number: 42, hash: keccak256("0xab"), timestamp: 1000 };
const input: IndexCreateInput = {
  name: "Test", symbol: "TST", description: "", budgetUsdc: "5", slippagePercent: "1",
  picks: [{ address: first, weight: "100" }],
};
const creation = new Interface(FEE_VAULT_FACTORY_ABI);
const child = new Interface(FEE_VAULT_ABI);
const simulation = new Interface([
  "function simulate(bytes creation) returns(address,bytes32,uint256,uint256,uint256,uint256)",
  "error PurchaseFailed()", "error DepositFailed()", "error SaleFailed()",
]);

function fixture(debit: (attempt: number) => bigint, reorgAfterPreview = false, Client: typeof IndexClient = IndexClient, policy: 1 | 2 = 1) {
  const calls: string[] = [];
  const costs: bigint[] = [];
  const provider = testDouble<JsonRpcProvider>({
    getBlock: async (tag: unknown) => tag === 1 ? { ...block, number: 1 }
      : reorgAfterPreview && calls.length ? { ...block, hash: keccak256("0xff") } : block,
    getNetwork: async () => ({ chainId: 31337n }),
    async call(tx: { to: string; from: string; data: string; blockTag: number }) {
      assert.equal(tx.blockTag, block.number);
      if (tx.to === factory) return creation.encodeFunctionResult("predictVault", [toBeHex(104, 20)]);
      if (tx.to === first || tx.to === second) {
        const call = child.parseTransaction(tx);
        assert.ok(call);
        switch (call.name) {
          case "previewDeposit": return child.encodeFunctionResult(call.name, [[call.args[0]]]);
          case "previewCash": return child.encodeFunctionResult(call.name, [0n]);
          case "fees": return child.encodeFunctionResult(call.name, [2_000_000n, 2_000_000n, 7000n]);
          case "previewFee": {
            const fee = vaultFeeQuote(call.args[0], 2_000_000n, 7000n);
            return child.encodeFunctionResult(call.name, [[fee.total, fee.protocol, fee.creator, fee.accumulation]]);
          }
          default: assert.fail(call.name);
        }
      }
      assert.equal(tx.to, preview);
      assert.equal(tx.from, ZeroAddress);
      const [data] = simulation.decodeFunctionData("simulate", tx.data);
      calls.push(data);
      const spent = debit(calls.length);
      return simulation.encodeFunctionResult("simulate", [
        factory, keccak256(data), spent, (spent * 98n / 100n) * 10n ** 12n, 2_500_000n, 2_300_000n,
      ]);
    },
  });
  const client = new Client({
    schemaVersion: 1, chainId: 31337, issuanceModel: "clanker-vault",
    executionVersion: 5,
    routePolicyVersion: policy, preview, deploymentBlock: 1,
    settlementToken: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    contracts: { factory, implementation: toBeHex(105, 20), executor: toBeHex(106, 20) },
  }, provider);
  client.validate = async snapshot => assert.deepEqual(snapshot, block);
  client.token = async address => ({ address, decimals: 6, symbol: "A", name: "Asset" });
  client.route = async () => ({ route: { kind: "aerodrome", pool: first }, ratio: { numerator: 1n, denominator: 1n } });
  client.cost = async (_address, _route, amount, snapshot) => {
    assert.deepEqual(snapshot, block);
    costs.push(amount);
    return amount;
  };
  return { client, calls, costs };
}

test("indexed Clanker review prices the database path, runs the purchase simulation and rejects an old block", async () => {
  const { client, calls } = fixture(() => 4_950_495n);
  const route = { kind: "v3" as const, tokens: [client.manifest.settlementToken, asAddress(first)], fees: [3000] };
  const paths = new Map([[first, { route, block: { number: String(block.number), hash: block.hash } }]]);
  client.route = async () => assert.fail("a registered token should not trigger discovery");
  client.ratio = async (address, used, snapshot) => {
    assert.equal(address, first);
    assert.deepEqual(used, route);
    assert.deepEqual(snapshot, block);
    return { numerator: 1n, denominator: 1n };
  };
  const quote = await client.prepareCreate(account, input, paths);
  assert.deepEqual(quote.rows[0].route, route);
  assert.equal(calls.length, 1);
  paths.set(first, { route, block: { number: String(block.number), hash: keccak256("0xff") } });
  await assert.rejects(client.prepareCreate(account, input, paths), /Retry for a current quote/);
  assert.equal(calls.length, 1);
});

test("TST spends three micro-USDC too much, then fits exactly with the final fees and calldata", async () => {
  const { client, calls, costs } = fixture(attempt => attempt === 1 ? 4_950_498n : 4_950_495n);
  const quote = await client.prepareCreate(account, input);
  assert.deepEqual(costs, [4_851_485n, 4_851_482n]);
  assert.equal(calls.length, 2);
  const [before, after] = calls.map(data => creation.decodeFunctionData("createPortfolio", data)[0]);
  assert.equal(before.salt, after.salt);
  assert.equal(before.deadline, after.deadline);
  assert.equal(after.maxQuote, 5_000_000n);
  assert.deepEqual([before.amounts[0], after.amounts[0]], costs);
  assert.equal(quote.data, calls[1]);
  assert.equal(quote.rows[0].amount, after.amounts[0]);
  assert.equal(quote.shares, 4_851_485n * 10n ** 12n);
  assert.deepEqual(quote.fees, { gross: 4_950_495n, total: 99_010n, protocol: 24_752n, creator: 22_277n, accumulation: 51_981n });
  assert.ok(quote.fees.gross * 10_100n <= quote.maxUsdc * 10_000n);
  assert.equal(quote.fingerprint, quoteFingerprint(quote));
  assert.notEqual(quote.fingerprint, quoteFingerprint({ ...quote, data: calls[0] }));
});

test("one micro-USDC over the limit reduces all ten quantities and retries the entire preview", async () => {
  const { client, calls } = fixture(attempt => attempt === 1 ? 4_950_496n : 4_950_495n);
  // The ten asset addresses encode one through ten raw units per micro-USDC.
  const picks = Array.from({ length: 10 }, (_, i) => ({ address: toBeHex(i + 1, 20), weight: String(2 * i + 1) }));
  client.route = async address => ({
    route: { kind: "aerodrome", pool: address }, ratio: { numerator: BigInt(address), denominator: 1n },
  });
  client.cost = async (address, _route, amount) => (amount + BigInt(address) - 1n) / BigInt(address);
  const quote = await client.prepareCreate(account, { ...input, picks });
  assert.equal(calls.length, 2);
  const [before] = creation.decodeFunctionData("createPortfolio", calls[0]);
  assert.deepEqual(quote.rows.map((row, i) => before.amounts[i] - row.amount),
    [1n, 1n, 1n, 1n, 1n, 1n, 1n, 2n, 2n, 2n]);
  assert.equal(quote.data, calls[1]);
});

test("creation cannot loosen the cap or reduce the allowance to fit the basket", async () => {
  const { client, calls } = fixture(() => 4_950_498n);
  for (const change of [{ budgetUsdc: "5.000001" }, { slippagePercent: "0.99" }])
    await assert.rejects(client.prepareCreate(account, { ...input, ...change }), /fixed first purchase/);
  assert.equal(calls.length, 0);
});

test("two equal leaves are requoted after sizing and only final child fees enter review", async () => {
  const { client, calls, costs } = fixture(attempt => attempt === 1 ? 5_000_000n : 4_900_000n);
  client.route = async address => ({ route: { kind: "index", address }, ratio: { numerator: 1n, denominator: 1n } });
  client.market = async address => ({
    address, name: "Leaf", symbol: "L", creator: account, metadataURI: "", supply: 1n, userShares: 0n, closed: false, block,
    // Each leaf holds a stock with its own pool. Leaves that share a pool need ordered evidence instead.
    holdings: [{ token: await client.token(first, block), amount: 1n, route: { kind: "aerodrome", pool: address } }],
  });
  const quote = await client.prepareCreate(account, { ...input, picks: [
    { address: first, weight: "50" }, { address: second, weight: "50" },
  ] });
  assert.equal(calls.length, 2);
  assert.deepEqual(costs, [2_425_500n, 2_425_500n, 2_376_990n, 2_376_990n, 2_353_455n, 2_353_455n]);
  assert.deepEqual(quote.rows.map(row => row.amount), [2_353_455n, 2_353_455n]);
  assert.deepEqual(quote.nestedFees, { childTotal: 96_060n, combinedTotal: 194_060n, effectiveBps: 396n });
  assert.notEqual(quote.fingerprint, quoteFingerprint({ ...quote, nestedFees: undefined }));
});

test("no retry for failed simulations, invalid debits or replaced blocks, and no unlimited retries", async () => {
  for (const [name, code] of [["PurchaseFailed", "PURCHASE"], ["DepositFailed", "DEPOSIT"], ["SaleFailed", "SALE"]]) {
    const { client, calls } = fixture(() => {
      throw Object.assign(new Error(name), { code: "CALL_EXCEPTION", data: simulation.encodeErrorResult(name) });
    });
    await assert.rejects(client.prepareCreate(account, input), { code });
    assert.equal(calls.length, 1);
  }
  const invalid = fixture(() => 5_000_001n);
  await assert.rejects(invalid.client.prepareCreate(account, input), { code: "INVALID" });
  assert.equal(invalid.calls.length, 1);
  const replaced = fixture(() => 4_950_498n, true);
  await assert.rejects(replaced.client.prepareCreate(account, input), /snapshot changed/);
  assert.equal(replaced.calls.length, 1);
  const stuck = fixture(() => 4_950_498n);
  await assert.rejects(stuck.client.prepareCreate(account, input), { code: "SLIPPAGE" });
  assert.equal(stuck.calls.length, 5);
});

test("a reduction cannot erase a leg or skew a coarse token beyond one basis point", async () => {
  for (const [units, code] of [[1n, "ZERO_QUANTITY"], [2n, "WEIGHT_DRIFT"]] as const) {
    const { client, calls } = fixture(() => 4_950_498n);
    client.route = async address => ({
      route: { kind: "aerodrome", pool: address },
      ratio: address === first ? { numerator: units, denominator: 2_425_500n } : { numerator: 1n, denominator: 1n },
    });
    await assert.rejects(client.prepareCreate(account, { ...input, picks: [
      { address: first, weight: "50" }, { address: second, weight: "50" },
    ] }), { code });
    assert.equal(calls.length, 1);
  }
});

test("a launch that can't be priced, sized or simulated is refused with its exact message and code, and never quoted", async () => {
  const refused = async (launch: Promise<IndexQuote>, message: string, code?: string) =>
    assert.rejects(launch, (error) => {
      assert(error instanceof Error);
      assert.deepEqual([error.message, "code" in error ? error.code : undefined], [message, code]);
      return true;
    });
  const pair = { ...input, picks: [{ address: first, weight: "50" }, { address: second, weight: "50" }] };
  const noPrice = `No active price for ${second}.`;
  const overBudget = "Could not fit this basket inside the USDC budget. Reduce the amount or change the basket.";

  const abi = new Interface([
    "function getPool(address,address,uint24) view returns(address)", "function factory() view returns(address)",
    "function WETH9() view returns(address)", "function predictVault(address,bytes32) view returns(address)",
  ]);
  const legacy = () => {
    const { client: { manifest } } = fixture(() => 0n);
    const usdc = manifest.settlementToken;
    const { schemaVersion, chainId, deploymentBlock, contracts } = manifest;
    const client = new IndexClient({
      schemaVersion, chainId, deploymentBlock, contracts, settlementToken: usdc, issuanceModel: "deposit", executionVersion: 2,
    }, testDouble<JsonRpcProvider>({
      getBlock: async () => block,
      getNetwork: async () => ({ chainId: 31337n }),
      call: async (tx: { data: string }) => {
        const call = abi.parseTransaction(tx);
        assert.ok(call);
        const answers: Record<string, string> = {
          getPool: ZeroAddress, factory: "0x33128a8fC17869897dcE68Ed026d694621f6FDfD",
          WETH9: "0x4200000000000000000000000000000000000006", predictVault: toBeHex(104, 20),
        };
        return abi.encodeFunctionResult(call.name, [answers[call.name]]);
      },
    }));
    client.validate = async () => {};
    client.token = async address => ({ address, decimals: 6, symbol: "A", name: "Asset" });
    client.route = async address => ({
      route: { kind: "v4", pools: [{ currency0: address, currency1: usdc, hooks: asAddress(ZeroAddress), fee: 500, tickSpacing: 10 }] },
      ratio: { numerator: 1n, denominator: 1n },
    });
    client.cost = async (_address, _route, amount) => amount;
    return client;
  };
  // Without a broken rule the same fixtures do reach a quote.
  const independent = fixture(() => 4_900_000n).client;
  independent.route = async address => ({ route: { kind: "aerodrome", pool: address }, ratio: { numerator: 1n, denominator: 1n } });
  assert.equal((await independent.prepareCreate(account, pair)).estimatedUsdc, 4_802_000n);
  assert.equal((await legacy().prepareCreate(account, input)).estimatedUsdc, 4_950_495n);

  // One asset without a price stops the whole basket, before anything is bought in the simulation.
  for (const ratio of [{ numerator: 0n, denominator: 1n }, { numerator: 1n, denominator: 0n }]) {
    const { client, calls, costs } = fixture(() => 4_900_000n);
    const route = client.route;
    client.route = async (address, at) => address === second ? { ...await route(address, at), ratio } : route(address, at);
    await refused(client.prepareCreate(account, pair), noPrice);
    assert.deepEqual([calls.length, costs.length], [0, 0]);
  }

  // A version 2 launch chooses its V3 path again for the final amount.
  const unquoted = legacy();
  unquoted.route = async address => ({
    route: { kind: "v3", tokens: [unquoted.manifest.settlementToken, address], fees: [500] }, ratio: { numerator: 1n, denominator: 1n },
  });
  await refused(unquoted.prepareCreate(account, input), "No executable USDC quote for A at this amount.");

  // Too dear at every size: five attempts, then the budget is named.
  for (const client of [legacy(), fixture(() => 4_900_000n).client]) {
    let quotes = 0;
    client.cost = async () => { quotes++; return 6_000_000n; };
    // Large enough that five reductions never leave an amount of zero.
    client.route = async address => ({ ...await legacy().route(address, block), ratio: { numerator: 10n ** 12n, denominator: 1n } });
    await refused(client.prepareCreate(account, input), overBudget);
    assert.equal(quotes, 5);
  }

  const sized: Array<[bigint, string, string]> = [
    [0n, "ZERO_QUANTITY", "Deposit is too small for one of the basket assets."],
    [3n, "WEIGHT_DRIFT", "Rounding would change the selected basket weights."],
  ];
  for (const [units, code, message] of sized) {
    const { client, calls } = fixture(() => 4_900_000n);
    client.route = async address => ({
      route: { kind: "aerodrome", pool: first },
      ratio: address === first ? { numerator: units || 1n, denominator: units ? 4_000_000n : 10n ** 12n } : { numerator: 1n, denominator: 1n },
    });
    await refused(client.prepareCreate(account, pair), message, code);
    assert.equal(calls.length, 0);
  }

  const reverted = (name: string) => () => {
    throw Object.assign(new Error(name), { code: "CALL_EXCEPTION", data: simulation.encodeErrorResult(name) });
  };
  const simulated: Array<[(attempt: number) => bigint, number, string, string]> = [
    [() => { throw new Error("RPC unavailable"); }, 1, "UNAVAILABLE", "The basket simulation is unavailable. Retry before launching."],
    [() => 5_000_001n, 1, "INVALID", "The simulation did not match the reviewed basket. Refresh the quote."],
    [reverted("PurchaseFailed"), 1, "PURCHASE", "The complete basket purchase failed within the 5 USDC limit."],
    [reverted("DepositFailed"), 1, "DEPOSIT", "A second holder could not buy shares in this basket."],
    [reverted("SaleFailed"), 1, "SALE", "The second holder could not sell every basket asset back to USDC."],
    [() => 4_950_498n, 5, "SLIPPAGE", "The combined trades leave too little room for the 1% slippage allowance."],
  ];
  for (const [debit, attempts, code, message] of simulated) {
    const { client, calls } = fixture(debit);
    await refused(client.prepareCreate(account, input), message, code);
    assert.equal(calls.length, attempts);
  }

  // A read that fails is not a refusal: it keeps its own error.
  const unread = fixture(() => 4_900_000n).client;
  unread.cost = async () => { throw new Error("RPC unavailable"); };
  await refused(unread.prepareCreate(account, input), "RPC unavailable");
});

test("the reviewed net mix settles only accumulation and creator claims after protocol fees", async () => {
  for (const [feeMix, accumulation, creator] of [
    [VAULT_FEE_DEFAULTS.feeMix, 51_450n, 22_050n],
    [[{ id: "creator", bps: 10_000 }], 0n, 73_500n],
    [[{ id: "acc", bps: 10_000 }], 73_500n, 0n],
    [[{ id: "acc", bps: 6_000 }, { id: "creator", bps: 4_000 }], 44_100n, 29_400n],
  ] as const) {
    const fees = vaultFeeInput({ ...VAULT_FEE_DEFAULTS, feeMix });
    assert.equal(fees.kind, "ok");
    const { client } = fixture(() => 4_900_000n);
    const quote = await client.prepareCreate(account, { ...input, fees: fees.value });
    const [config] = creation.decodeFunctionData("createPortfolio", quote.data);
    assert.equal(config.fees.accumulationBps, accumulation * 10_000n / 73_500n);
    assert.deepEqual(quote.fees, { gross: 4_900_000n, total: 98_000n, protocol: 24_500n, creator, accumulation });
  }
});

const terms = { depositPercent: "2", withdrawalPercent: "3", accumulationPercent: "40" };
const draft = { ...input, draftId: "review", fees: terms };

test(`V5 rejects MUI's repeated bridge before approval, separately from duplicate picks`, async () => {
  const { client, calls } = fixture(() => 4_900_000n);
  const picks = muiHoldings.map(({ token }) => ({ address: token.address, weight: "10" }));
  client.route = async address => {
    const holding = muiHoldings.find(h => h.token.address === address);
    assert.ok(holding);
    return { route: holding.route, ratio: { numerator: 1n, denominator: 1n } };
  };
  for (const action of ["create", "deposit", "redeem"] as const) {
    const result = checkVaultLiquidity(muiHoldings, [], action);
    assert.equal(result.kind, "error");
    assert.equal(result.error.code, "SHARED_LIQUIDITY");
  }
  await assert.rejects(client.prepareCreate(account, { ...draft, picks }), { code: "SHARED_LIQUIDITY" });
  await assert.rejects(client.prepareCreate(account, { ...draft, picks: [picks[1], ...picks.slice(1)] }),
    /Choose each basket asset once/);
  assert.equal(calls.length, 0);
});

test(`V5 MUI fails during child sizing with a direct stock or a second leaf`, async () => {
  const { client, calls } = fixture(() => 4_900_000n);
  const mui = asAddress(muiLaunch.mui);
  const stock = muiHoldings[5].token.address;
  const sibling = asAddress(toBeHex(1n << 159n, 20)); // Sorted after MUI.
  client.route = async address => ({
    route: address === stock ? muiHoldings[5].route : { kind: "index", address },
    ratio: { numerator: 1n, denominator: 1n },
  });
  client.market = async address => {
    assert.equal(address, mui);
    return { address, name: "MUI", symbol: "MUI", creator: account, metadataURI: "", block,
      closed: false, supply: 4_851_001n * 10n ** 12n, userShares: 0n, holdings: muiHoldings };
  };
  const previews: string[] = [];
  client.provider.call = async tx => {
    assert.equal(tx.to, mui);
    const request = child.parseTransaction({ data: String(tx.data) });
    assert.ok(request);
    previews.push(request.name);
    switch (request.name) {
      case "fees": return child.encodeFunctionResult(request.name, Object.values(muiLaunch.fees));
      case "previewCash": return child.encodeFunctionResult(request.name, [muiLaunch.fee.basket]);
      case "previewDeposit": return child.encodeFunctionResult(request.name, [muiHoldings.map(h => h.amount)]);
      default: assert.fail(request.name);
    }
  };
  for (const address of [stock, sibling]) {
    const picks = [{ address: mui, weight: "30" }, { address, weight: "70" }];
    await assert.rejects(client.prepareCreate(account, { ...draft, picks }), { code: "SHARED_LIQUIDITY" });
    assert.ok(previews.includes("previewDeposit"));
    previews.length = 0;
  }
  assert.equal(calls.length, 0);
});

test(`V5 requires ordered evidence for shared parent and leaf liquidity on launch, buy, sale and pre-approval recheck`, async t => {
  const { client, calls } = fixture(() => 4_900_000n, false, IndexClient, 2);
  const factoryAbi = creation, vaultAbi = child;
  const stock = asAddress(first), native = asAddress(second), leaf = asAddress(toBeHex(3, 20));
  const underlying = asAddress(toBeHex(4, 20)), parent = asAddress(toBeHex(104, 20));
  const pool = { currency0: nativeCurrency, currency1: native, hooks: asAddress("0x5e320ea6278107968c119942e57d876c5f922acc"), fee: 0, tickSpacing: 200 } as const;
  const picks = [{ address: stock, weight: "25" }, { address: native, weight: "25" }, { address: leaf, weight: "50" }];
  let leafAsset = stock;
  client.route = async address => ({
    route: address === leaf ? { kind: "index", address } : address === native
      ? { kind: "v4", pools: [nativeBridge, pool] } : { kind: "aerodrome", pool: address },
    ratio: { numerator: 1n, denominator: 1n },
  });
  client.market = async address => ({
    address, name: "Basket", symbol: "B", creator: account, metadataURI: "", supply: 10n ** 18n,
    userShares: 10n ** 18n, closed: false, block, backingUsdc: 4_802_000n,
    holdings: await Promise.all((address === leaf ? [leafAsset] : [stock, native, leaf]).map(async asset => ({
      token: await client.token(asset, block), route: (await client.route(asset, block)).route, amount: 1n,
    }))),
  });
  // The independent child debit is 2,449,950 (48,999 fee). Sequential execution
  // through the same stock pool can debit 2,450,550 (49,011 fee) within the cap.
  client.cost = async (_asset, _route, amount) => amount === 2_400_951n ? amount : leafAsset === stock ? 1_175_725n : 1_176_025n;
  client.proceeds = async (_asset, _route, amount) => amount;
  const call = client.provider.call.bind(client.provider);
  client.provider.call = async tx => {
    if (tx.to === preview || tx.to === factory) return call(tx);
    assert.equal(tx.blockTag, block.number);
    const abi = vaultAbi;
    const request = abi.parseTransaction({ data: String(tx.data) });
    assert.ok(request);
    const result = (value: unknown) => abi.encodeFunctionResult(request.name, [value]);
    switch (request.name) {
      case "previewFee":
      case "previewExitFee":
        assert.equal(request.args[0], tx.to === parent ? 4_900_000n : 2_449_950n);
        return result(tx.to === parent ? [98_000n, 24_500n, 44_100n, 29_400n] : [48_999n, 12_249n, 22_050n, 14_700n]);
      case "previewDeposit": return result(tx.to === leaf ? [2_400_951n] : [1n, 1n, 1n]);
      case "previewRedeem": return result(tx.to === leaf ? [2_449_950n] : [1_249_524n, 1_249_525n, 1n]);
      case "previewCash": return result(0n);
      case "fees": return abi.encodeFunctionResult(request.name, [2_000_000n, 2_000_000n, 4000n]);
      default: assert.fail(request.name);
    }
  };
  const conflict = { code: "SHARED_LIQUIDITY" };
  await assert.rejects(client.prepareCreate(account, { ...draft, picks }), conflict);
  await assert.rejects(client.prepareDeposit(account, parent, "5", "1"), conflict);
  await assert.rejects(client.prepareRedeem({ account, address: parent, sharesText: "0.5", slippage: "1" }), conflict);
  assert.equal(calls.length, 0);
  leafAsset = underlying;
  const quote = await client.prepareCreate(account, { ...draft, picks });
  assert.equal(quote.nestedFees?.childTotal, 48_999n);
  const buy = await client.prepareDeposit(account, parent, "5", "1");
  const sale = await client.prepareRedeem({ account, address: parent, sharesText: "0.5", slippage: "1" });
  assert.equal(buy.nestedFees?.childTotal, 48_999n);
  assert.equal(sale.nestedFees?.childTotal, 48_999n);
  assert.equal(calls.length, 1);
  leafAsset = stock;
  const signer = testDouble<Signer>({ getAddress: async () => account, provider: client.provider });
  await assert.rejects(client.execute({ q: quote, signer }), conflict);
  // Ordered evidence must stand on its own even if all independent quotes fail.
  client.cost = client.proceeds = async () => assert.fail("independent liquidity quote");
  const requests: string[] = [];
  let corrupt: "none" | "order" | "fee" | "split" | "changed" = "none";
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const action = nestedActionSchema.parse(JSON.parse(String(init.body)));
    requests.push(action.limit);
    const buy = action.kind !== "redeem";
    const amounts = action.kind === "create" ? action.amounts : buy ? ["1", "1", "1"] : ["1249524", "1249525", "1"];
    const data = action.kind === "create" ? factoryAbi.encodeFunctionData("createPortfolio",
      [{ ...action, maxQuote: action.limit }])
      : vaultAbi.encodeFunctionData(buy ? "depositQuote" : "redeemQuote", [action.shares, action.limit, action.deadline]);
    // "split" moves one unit from another part of the fee to the creator, so the total still adds up.
    const moved = corrupt === "split" ? 1 : 0;
    const child = { vault: leaf, holder: parent, shares: amounts[2], gross: "2449950", cash: "0", net: "2400951",
      totalFee: "48999", protocol: "12249", creatorFee: String(22_050 + moved),
      basket: String(14_700 - moved), refund: buy ? "98000" : "0",
      legs: [{ asset: stock, amount: buy ? "2400951" : "2449950", usdc: buy ? "2400951" : "2449950", pools: ["aero:" + stock] }] };
    const parentProof = { vault: parent, holder: account, shares: action.kind === "create" ? "4802000000000000000" : action.shares,
      gross: "4900000", cash: "0", net: "4802000", totalFee: corrupt === "fee" ? "98001" : "98000",
      protocol: "24500", creatorFee: "44100", basket: "29400",
      refund: buy ? "100000" : "0",
      legs: [
        { asset: stock, amount: amounts[0], usdc: buy ? "1176025" : "1249524", pools: ["aero:" + stock] },
        { asset: native, amount: amounts[1], usdc: buy ? "1176025" : "1249525",
          pools: [
            ["v4", BASE_POOL_MANAGER, ZeroAddress, native, 0, 200, pool.hooks].join(":").toLowerCase(),
            ["v4", BASE_POOL_MANAGER, ZeroAddress, nativeBridge.currency1, 500, 10, ZeroAddress].join(":").toLowerCase(),
          ] },
        { asset: leaf, amount: amounts[2], usdc: buy ? child.gross : child.net, pools: [] },
      ] };
    if (corrupt === "order") parentProof.legs.reverse();
    if (corrupt === "changed") {
      parentProof.legs[0].usdc = "1176026";
      parentProof.legs[1].usdc = "1176024";
    }
    return Response.json({ kind: "ok", value: { action, factory, target: action.kind === "create" ? factory : parent,
      calldataHash: keccak256(data), funding: buy ? "simulated-approval" : "shares", allowance: "0",
      usdcBalance: "5000000", shareBalance: "1000000000000000000", gasUsed: "100", parent: parentProof, children: [child] } });
  });
  const launch = await client.prepareCreate(account, { ...draft, picks });
  const orderedBuy = await client.prepareDeposit(account, parent, "5", "1");
  const orderedSale = await client.prepareRedeem({ account, address: parent, sharesText: "0.5", slippage: "1" });
  assert.deepEqual(requests, ["5000000", "5000000", "1", "4753980"]);
  for (const candidate of [launch, orderedBuy, orderedSale]) {
    assert.equal(candidate.settlement?.children[0].fees.total, 48_999n);
    assert.equal(candidate.nestedFees?.combinedTotal, 146_999n);
    assert.equal(candidate.settlement?.ordered?.children.length, 1);
  }
  assert.equal(orderedSale.estimatedUsdc, 4_802_000n);
  assert.equal(orderedSale.nestedFees?.effectiveBps, 297n);
  corrupt = "changed";
  await assert.rejects(client.execute({ q: launch, signer }), { code: "CHANGED_TERMS" });
  for (const tamper of ["order", "fee", "split"] as const) {
    corrupt = tamper;
    await assert.rejects(client.prepareDeposit(account, parent, "5", "1"), { code: "INCOMPLETE" });
  }
});

test("V5 checks every active pool across siblings and within a leaf, including bridge hops", () => {
  const [a, b, c, d] = [1, 2, 3, 4].map(i => asAddress(toBeHex(i, 20)));
  const v3 = { amount: 1n, route: { kind: "v3" as const, tokens: [a, b, c], fees: [100, 500] } };
  const bridge = { amount: 1n, route: { kind: "v3" as const, tokens: [b, a, d], fees: [100, 3000] } };
  const key = { currency0: a, currency1: b, hooks: asAddress(factory), fee: 0, tickSpacing: 200 };
  const v4 = { amount: 1n, route: { kind: "v4" as const, pools: [key, { ...key, currency0: b, currency1: c }] } };
  const sibling = { amount: 1n, route: { kind: "v4" as const, pools: [key, { ...key, currency0: b, currency1: d }] } };
  assert.equal(checkVaultLiquidity([], [v3, bridge], "create").kind, "error");
  assert.equal(checkVaultLiquidity([v4], [sibling], "create").kind, "error");
  assert.equal(checkVaultLiquidity([v3, bridge], [], "deposit").kind, "error");
  assert.equal(checkVaultLiquidity([v3, bridge], [], "create").kind, "error");
  assert.equal(checkVaultLiquidity([v3], [{ ...bridge, amount: 0n }], "redeem").kind, "ok");
  assert.equal(checkVaultLiquidity([v3], [v4], "create").kind, "ok");
  assert.equal(checkVaultLiquidity([v3], [{ ...bridge, route: { ...bridge.route, fees: [500, 3000] } }], "create").kind, "ok");
});

test(`V5 reviews start only from a deployment whose policy, preview and funding are verified`, async () => {
  const { manifest, provider, state } = vaultFixture();
  const validate = async () => {
    const client = new IndexClient(manifest, provider);
    await client.validate(await client.block());
  };
  await validate();
  for (const change of [{ factoryVersion: 4n }, { policy: 2n }, { launchCap: 5_000_001n }, { code: "0x00" },
    { previewFactory: account }, { balance: 9_999_999n }, { allowance: 0n }]) {
    const before = { ...state };
    Object.assign(state, change);
    await assert.rejects(validate(), { code: "VAULT_WIRING_MISMATCH" }, Object.keys(change)[0]);
    Object.assign(state, before);
  }
});

test("a vault of an earlier factory stays tradable when its preview is out of date and no simulation serves it", async () => {
  const { manifest, provider, state } = vaultFixture();
  assert(manifest.executionVersion === 5);
  state.code = "0x00";
  const outdated = new IndexClient(manifest, provider), earlier = earlierVaultClient(manifest, provider);
  const head = await earlier.block();
  await assert.rejects(outdated.validate(head), { code: "VAULT_WIRING_MISMATCH" });
  await earlier.validate(head);
  state.executor = account;
  await assert.rejects(earlierVaultClient(manifest, provider).validate(head), /wiring mismatch/, "its factory is still checked");

  const { client } = fixture(() => assert.fail("Unexpected basket simulation"));
  assert(client.manifest.executionVersion === 5);
  const vault = asAddress(toBeHex(104, 20)), old = earlierVaultClient(client.manifest, client.provider);
  client.provider.call = async tx => {
    assert.equal(tx.to, vault);
    const call = child.parseTransaction({ data: String(tx.data) });
    assert.ok(call);
    const values: Record<string, unknown> = { previewRedeem: [2_450_000n, 2_450_000n], previewCash: 0n,
      previewExitFee: [98_000n, 24_500n, 44_100n, 29_400n] };
    return child.encodeFunctionResult(call.name, call.name === "fees" ? [2_000_000n, 2_000_000n, 4000n] : [values[call.name]]);
  };
  for (const reader of [client, old]) {
    reader.validate = client.validate;
    reader.proceeds = async (_asset, _route, amount) => amount;
    // Both assets sell through one pool.
    reader.market = async () => ({
      address: vault, name: "Old", symbol: "O", creator: account, metadataURI: "", supply: 10n ** 18n, userShares: 10n ** 18n,
      closed: false, block, holdings: await Promise.all([first, second].map(async asset =>
        ({ token: await client.token(asset, block), amount: 1n, route: { kind: "aerodrome" as const, pool: first } }))),
    });
  }
  await assert.rejects(client.prepareRedeem({ account, address: vault, sharesText: "0.5", slippage: "1" }), { code: "SHARED_LIQUIDITY" });
  assert.equal((await old.prepareRedeem({ account, address: vault, sharesText: "0.5", slippage: "1" })).estimatedUsdc, 4_802_000n);
});

test("V5 binds a launch to the simulated bytes, draft, fees and deployment", async () => {
  const { client, calls } = fixture(() => 4_900_000n);
  const { manifest } = client;
  assert(manifest.executionVersion === 5 && manifest.routePolicyVersion === 1);
  const quote = await client.prepareCreate(account, draft);
  const [config] = creation.decodeFunctionData("createPortfolio", quote.data);
  assert.equal(quote.data, calls[0]);
  assert.equal(config.salt, quote.intentId);
  assert.equal(quote.binding.manifestHash, hashValue(manifest));
  assert.equal(quote.binding.scope, await trackedValue(await journalScope(client, account)));
  assert.deepEqual(quote.settlement, { cash: 0n, children: [], ordered: undefined });
  assert.deepEqual(quote.fees, { gross: 4_900_000n, total: 98_000n, protocol: 24_500n, creator: 44_100n, accumulation: 29_400n });
  assert.equal((await client.prepareCreate(account, draft)).intentId, quote.intentId);
  const chosen = draft.fees;
  assert.equal(creationMatches(quote, chosen), true);
  for (const other of [{ depositPercent: "3" }, { withdrawalPercent: "2" }, { accumulationPercent: "39" }])
    assert.equal(creationMatches(quote, { ...chosen, ...other }), false, Object.keys(other)[0]);
  const signer = testDouble<Signer>({ getAddress: async () => account, provider: client.provider });
  const { fees } = quote;
  assert(fees);
  for (const [change, message] of [
    [{ data: quote.data + "00" }, /differs from the reviewed creation/],
    [{ fees: { ...fees, creator: fees.creator + 1n, accumulation: fees.accumulation - 1n } }, /differs from the reviewed creation/],
    [{ intentId: undefined }, /differs from the reviewed creation/],
    [{ binding: { ...quote.binding, scope: hashValue("other") } }, /deployment changed/],
    [{ data: creation.encodeFunctionData("createPortfolio", [
      { ...config.toObject(), fees: { ...config.fees.toObject(), withdrawalRate: 4_000_000n } }]) }, /Quote changed/],
  ] as const) {
    const changed = { ...quote, ...change };
    changed.fingerprint = quoteFingerprint(changed);
    // The review compares the terms. Which deployment and wallet scope they belong to is checked at signing.
    assert.equal(creationMatches(changed, chosen), "binding" in change);
    await assert.rejects(client.execute({ q: changed, signer }), message);
  }
  const otherPreview = new IndexClient({ ...manifest, preview: asAddress(account) }, client.provider);
  await assert.rejects(otherPreview.execute({ q: quote, signer }), /Quote changed/);
  assert.equal(calls.length, 2, "a changed quote is refused before its basket is simulated again");
  assert.equal((await readEntries(client.provider, await trackedValue(await journalScope(client, account)))).length, 0);
});

test("V5 buys and sales reach the wallet only with the reviewed amounts, fees and deployment", async () => {
  for (const kind of ["deposit", "redeem"] as const) {
    const { client } = fixture(() => assert.fail("Unexpected basket simulation"));
    const { manifest } = client, vault = asAddress(toBeHex(104, 20)), token = new Interface(INDEX_ERC20_ABI);
    assert(manifest.executionVersion === 5 && manifest.routePolicyVersion === 1);
    const deposit = kind === "deposit", reviewed = { cash: 0n, split: 4000n, creatorMore: 0n, settled: deposit ? 4_900_000n : 4_802_000n };
    const state = { ...reviewed };
    client.proceeds = async (_asset, _route, amount) => amount;
    client.market = async () => ({
      address: vault, name: "Leaf", symbol: "L", creator: account, metadataURI: "", supply: 10n ** 18n, userShares: 10n ** 18n,
      closed: false, block, backingUsdc: 4_802_000n,
      holdings: [{ token: await client.token(first, block), amount: 4_802_000n, route: { kind: "aerodrome", pool: first } }],
    });
    client.provider.call = async tx => {
      assert.equal(tx.to, vault);
      const call = child.parseTransaction({ data: String(tx.data) });
      assert.ok(call);
      const result = (value: unknown) => child.encodeFunctionResult(call.name, [value]);
      switch (call.name) {
        case "previewDeposit": return result([4_802_000n]);
        case "previewRedeem": return result([4_900_000n]);
        case "previewCash": return result(state.cash);
        case "fees": return child.encodeFunctionResult(call.name, [2_000_000n, 2_000_000n, state.split]);
        case "previewFee":
        case "previewExitFee": {
          const fee = vaultFeeQuote(call.args[0], 2_000_000n, state.split);
          return result([fee.total, fee.protocol, fee.creator + state.creatorMore, fee.accumulation - state.creatorMore]);
        }
        case "depositQuote":
        case "redeemQuote": return result(state.settled);
        default: assert.fail(call.name);
      }
    };
    client.provider.estimateGas = async () => 100_000n;
    client.provider.getTransactionCount = async () => 3;
    const quote = deposit ? await client.prepareDeposit(account, vault, "5", "1") : await client.prepareRedeem({ account, address: vault, sharesText: "0.4", slippage: "1" });
    assert.deepEqual(quote.settlement, { cash: 0n, children: [], ordered: undefined });
    assert.equal(quote.binding.manifestHash, hashValue(manifest));
    let prompts = 0;
    const signer = testDouble<Signer>({
      provider: client.provider, getAddress: async () => account,
      call: async (tx: { data: string }) => {
        const call = token.parseTransaction(tx);
        assert.ok(call);
        return token.encodeFunctionResult(call.name, [5_000_000n]);
      },
      sendTransaction: async (tx: { data: string }) => {
        assert.equal(tx.data, quote.data);
        prompts++;
        throw Object.assign(new Error("rejected"), { code: 4001 });
      },
    });
    await assert.rejects(client.execute({ q: quote, signer }), /rejected/);
    assert.equal(prompts, 1);
    for (const [change, message] of [
      [{ cash: 1n }, /amounts or fees changed/], [{ split: 3999n }, /amounts or fees changed/],
      [{ creatorMore: 1n }, /fee preview differs/],
      [{ settled: reviewed.settled + 1n }, /simulated trade differs/],
    ] as const) {
      Object.assign(state, change);
      await assert.rejects(client.execute({ q: quote, signer }), message);
      Object.assign(state, reviewed);
    }
    for (const [change, message] of [
      [{ data: quote.data + "00" }, /differs from the reviewed limits/], [{ estimatedUsdc: 1n }, /Quote changed/],
      [{ binding: { ...quote.binding, manifestHash: undefined } }, /deployment changed/],
    ] as const) {
      const changed = { ...quote, ...change };
      changed.fingerprint = quoteFingerprint(changed);
      await assert.rejects(client.execute({ q: changed, signer }), message);
    }
    const otherPreview = new IndexClient({ ...manifest, preview: asAddress(account) }, client.provider);
    await assert.rejects(otherPreview.execute({ q: quote, signer }), /Quote changed/);
    assert.equal(prompts, 1, "no changed trade may reach the wallet");
  }
});

test("V5 never signs a resized purchase", async () => {
  const { client, calls } = fixture(attempt => attempt === 1 ? 4_950_496n : attempt === 2 ? 4_950_495n : 4_900_000n);
  assert.equal(calls.length, 0);
  const q = await client.prepareCreate(account, draft);
  assert.equal(q.data, calls[1]);
  assert.equal(q.fees?.gross, 4_950_495n);
  const signer = testDouble<Signer>({ getAddress: async () => account, provider: client.provider });
  await assert.rejects(client.execute({ q, signer }), /Quote changed/);
  assert.equal(calls.length, 3);
  assert.equal(calls[2], q.data);
  assert.deepEqual(await runIndexQuickBuy({ client, input: { account, token: first, amount: "5", slippage: "1" },
    signer: async () => assert.fail("unexpected wallet request"), report: () => {}, isCurrent: () => true }), { kind: "error", error: "REVIEW_REQUIRED" });
});

test("V5 picker probes simulate the complete launch with the default fee split", async () => {
  const { client, calls } = fixture(() => 4_900_000n);
  const eligibility = await checkIndexBasketEligibility({ client, block, token: first, count: 1, signal: new AbortController().signal });
  assert.equal(eligibility.status, "available");
  const [config] = creation.decodeFunctionData("createPortfolio", calls[0]);
  assert.equal(config.assets[0], first);
  assert.equal(config.fees.accumulationBps, 7000n);
});

test("V5 buys, partial sales and final exits compare the vault's fee preview with its fee settings", async () => {
  const { client } = fixture(() => assert.fail("Unexpected basket simulation"));
  const vault = toBeHex(104, 20), supply = 10n ** 18n, previews: string[] = [];
  // 2% to buy and 3% to sell. The last sale leaves no basket, so its part goes to the creator.
  const buy = [98_000n, 24_500n, 44_100n, 29_400n], sale = [147_000n, 24_500n, 73_500n, 49_000n];
  const lastSale = [147_000n, 24_500n, 122_500n, 0n];
  let preview = buy;
  client.proceeds = async (_asset, _route, amount) => amount;
  client.market = async () => ({
    address: vault, name: "Leaf", symbol: "L", creator: account, metadataURI: "", supply, userShares: supply,
    closed: false, block, backingUsdc: 4_802_000n,
    holdings: [{ token: await client.token(first, block), amount: 4_802_000n, route: { kind: "aerodrome", pool: first } }],
  });
  client.provider.call = async tx => {
    assert.equal(tx.to, vault);
    assert.equal(tx.blockTag, block.number);
    const call = child.parseTransaction({ data: String(tx.data) });
    assert.ok(call);
    const result = (value: unknown) => child.encodeFunctionResult(call.name, [value]);
    switch (call.name) {
      case "previewRedeem": return result([4_900_000n]);
      case "previewDeposit": return result([4_802_000n]);
      case "previewCash": return result(0n);
      case "fees": return child.encodeFunctionResult(call.name, [2_000_000n, 3_000_000n, 4000n]);
      case "previewFee":
      case "previewExitFee":
        previews.push(call.name);
        return result(preview);
      default: assert.fail(call.name);
    }
  };
  const actions = [
    [() => client.prepareDeposit(account, vault, "5", "1"), buy, sale],
    [() => client.prepareRedeem({ account, address: vault, sharesText: "0.4", slippage: "1" }), sale, lastSale],
    [() => client.prepareRedeem({ account, address: vault, sharesText: "1", slippage: "1" }), lastSale, sale],
  ] as const;
  for (const [prepare, fees, other] of actions) {
    preview = fees;
    const [total, protocol, creator, accumulation] = fees;
    assert.deepEqual((await prepare()).fees, { gross: 4_900_000n, total, protocol, creator, accumulation });
    // One unit moved between two parts, with the same total, or the fee of another action.
    for (const wrong of [[total, protocol - 1n, creator + 1n, accumulation], other]) {
      preview = wrong;
      await assert.rejects(prepare(), /fee preview differs/);
    }
  }
  assert.deepEqual([...new Set(previews)], ["previewFee", "previewExitFee"]);
});

test(`a rejected V5 prompt releases the review and a lost approval response blocks every subsequent write`, async () => {
  const { client } = fixture(() => 4_900_000n);
  const q = await client.prepareCreate(account, draft);
  const scope = await trackedValue(await journalScope(client, account));
  const token = new Interface(INDEX_ERC20_ABI);
  let sends = 0;
  client.provider.getTransactionCount = async () => 3;
  const signer = testDouble<Signer>({
    provider: client.provider, getAddress: async () => account,
    call: async (tx: { data: string }) => {
      const call = token.parseTransaction(tx);
      assert.ok(call);
      if (call.name === "approve") return token.encodeFunctionResult("approve", [true]);
      return token.encodeFunctionResult(call.name, [call.name === "balanceOf" || sends > 1 ? 5_000_000n : 0n]);
    },
    sendTransaction: async (tx: { to: string; data: string }) => {
      assert.equal(tx.to, client.manifest.settlementToken);
      assert.equal(tx.data, token.encodeFunctionData("approve", [factory, 5_000_000n]));
      if (++sends === 1) throw Object.assign(new Error("rejected"), { code: 4001 });
      throw new Error("Response lost");
    },
  });
  await assert.rejects(client.execute({ q, signer }), /rejected/);
  assert.equal((await readEntries(client.provider, scope)).length, 0);
  await assert.rejects(client.execute({ q, signer }), /outcome unknown/);
  const [approval] = await readEntries(client.provider, scope);
  assert.deepEqual(approval.terms, reviewed(q));
  assert.equal(validEntry(approval), true);
  assert.equal(validEntry({ ...approval, terms: { ...approval.terms, settlement: undefined } }), true);
  assert.equal(validEntry({ ...approval, terms: { ...approval.terms, settlement: { version: 1, hash: "broken" } } }), false);
  assert.equal(approval.status, "unknown");
  assert.equal(approval.nonceHint, 3);
  await assert.rejects(client.execute({ q, signer }), /previous wallet operation/);
  assert.equal(sends, 2);
});

/** What a receipt check answered: "accepted", or the code and the message of its refusal. */
async function answer(check: Promise<Checked<unknown>>): Promise<string> {
  const checked = await check;
  return checked.kind === "ok" ? "accepted" : checked.error.code + ": " + checked.error.message;
}

/** A mined launch that cost `gross`, whatever its quote said. The quote itself costs 4.9 USDC.
 * A multiple of 2,000 keeps every fee share whole. */
async function minedLaunch(gross = 4_900_000n) {
  const factoryAbi = creation, vaultAbi = child;
  const total = gross / 50n, protocolFee = gross / 200n, rest = total - protocolFee;
  const creatorFee = rest * 6n / 10n, accumulation = rest - creatorFee;
  const shares = (gross - total) * 10n ** 12n, claimed = protocolFee + creatorFee, refund = gross < 5_000_000n ? 5_000_000n - gross : 0n;
  const { client } = fixture(() => 4_900_000n);
  const q = await client.prepareCreate(account, draft);
  const vault = q.predictedVault;
  assert.ok(vault);
  const escrow = toBeHex(113, 20), protocol = toBeHex(114, 20);
  const usdc = client.manifest.settlementToken;
  const amount = q.rows[0].amount;
  const erc = new Interface([...INDEX_ERC20_ABI, "event Transfer(address indexed from,address indexed to,uint256 amount)"]);
  const claims = new Interface(["function vault() view returns(address)", "function settlement() view returns(address)",
    "function creatorRecipient() view returns(address)", "function protocolRecipient() view returns(address)",
    "function totalOwed() view returns(uint256)", "function owed(address,address) view returns(uint256)"]);
  const mined = { ...block, number: block.number + 1, hash: keccak256("0x1234") };
  const tx = { hash: keccak256("0x4321"), from: account, to: factory, chainId: 31337n, value: 0n,
    data: q.data, blockNumber: mined.number, blockHash: mined.hash };
  const log = (address: string, abi: Interface, name: string, args: unknown[]) =>
    ({ address, ...abi.encodeEventLog(name, args) });
  const charged = log(vault, vaultAbi, "FeeCharged", [account, true, gross, total, protocolFee, creatorFee, accumulation]);
  const logs = [
    log(factory, factoryAbi, "PortfolioCreated", [account, vault, vault, shares, gross]),
    log(vault, erc, "Transfer", [ZeroAddress, account, shares]),
    log(vault, vaultAbi, "Deposited", [account, shares, gross, [amount]]), charged,
    log(usdc, erc, "Transfer", [account, vault, 5_000_000n]), log(usdc, erc, "Transfer", [vault, escrow, claimed]),
    log(usdc, erc, "Transfer", [vault, account, refund]),
  ];
  const balances = new Map<string, bigint>([[account, refund], [vault, accumulation], [escrow, claimed]]);
  client.provider.getBlock = async () => testDouble(mined);
  client.provider.getTransaction = async () => testDouble(tx);
  client.provider.call = async request => {
    const to = request.to, after = request.blockTag === mined.number;
    assert.ok(after || request.blockTag === block.number);
    const abi = to === factory ? factoryAbi : to === vault ? vaultAbi : to === escrow ? claims : erc;
    const call = abi.parseTransaction({ data: String(request.data) });
    assert.ok(call);
    const [arg] = call.args;
    if (call.name === "fees") return abi.encodeFunctionResult("fees", [2_000_000n, 3_000_000n, 4000n]);
    const values: Record<string, unknown> = {
      predictVault: vault, isVault: arg === vault, vaultOf: vault, factory, creator: account, funded: true, closed: false,
      settlementToken: usdc, executor: client.manifest.contracts.executor, constituents: [first], totalSupply: shares,
      feeEscrow: escrow, vault, settlement: usdc, protocolRecipient: protocol, creatorRecipient: account,
      totalOwed: claimed, owed: arg === protocol ? protocolFee : creatorFee, collateralBalance: amount, cashBalance: accumulation,
      balanceOf: to === vault ? shares : to === first ? (after ? amount : 0n)
        : after ? balances.get(arg) : arg === account ? 5_000_000n : 0n,
    };
    return abi.encodeFunctionResult(call.name, [values[call.name]]);
  };
  const own = { transactionHash: tx.hash, blockHash: mined.hash };
  client.provider.getLogs = async () => [testDouble(own)];
  const check = (events = logs, review = reviewed(q), seedBatch?: true) => checkIndexLaunchReceipt({
    reader: { provider: client.provider, manifest: client.manifest, seedBatch },
    receipt: testDouble<TransactionReceipt>({ ...tx, status: 1, logs: events }), account, predictedVault: vault, review });
  return { client, q, vault, escrow, claimed, mined, tx, log, logs, charged, own, balances, check };
}

test("a seed run stops at a refused receipt, and an incomplete one keeps the code that its journal records", async () => {
  const { client, q, mined, tx, logs, own } = await minedLaunch(4_900_000n);
  const saved = seedEvidence(q);
  const verify = (events = logs, evidence: unknown = saved) => verifySeedReceipt(client, testDouble<TransactionReceipt>({ ...tx, status: 1, logs: events }), evidence, {
    parent: testDouble(block), mined: testDouble(mined), tx: testDouble(tx),
    transfers: async usdc => logs.filter(row => row.address === usdc).map(row => testDouble({ ...row, ...own })),
  });
  await verify();
  const journal: unknown = JSON.parse(JSON.stringify(saved, (_, value) => typeof value === "bigint" ? String(value) : value));
  await verify(logs, journal);
  for (const weights of [undefined, [4000, 6000]]) {
    await assert.rejects(verify(logs, { ...saved, terms: { ...saved.terms, weights } }), /weights/);
  }
  await assert.rejects(verify(logs.slice(0, -1)), (error: unknown) => {
    assert(error instanceof Error);
    assert.equal(error.message, "Vault spend, refund or share delivery mismatch.");
    return !("code" in error);
  });
  client.provider.getLogs = async () => [];
  await assert.rejects(verify(), { code: "INCOMPLETE_RECEIPT", message: /Reconciliation required/ });
});

test(`V5 creation receipts verify the exact emitters, fees, refund, backing and escrow at the mined block`, async () => {
  const { client, q, vault, escrow, claimed, mined, log, logs, charged, own, balances, check } =
    await minedLaunch(4_900_000n);
  const launched = await check();
  assert.equal(launched.kind === "ok" && launched.value.vault, vault);
  client.provider.getLogs = async () => [testDouble(own), testDouble({ ...own, transactionHash: keccak256("0xabab") })];
  assert.match(await answer(check()), /^INCOMPLETE_RECEIPT: Unable to isolate this vault transaction/);
  client.provider.getLogs = async () => [testDouble(own)];
  assert.match(await answer(check(logs, { ...reviewed(q), settlement: { version: 1, hash: keccak256("0xabcd") } })),
    /^REVIEW_MISMATCH: Individual child/);
  assert.match(await answer(check(logs.filter(row => row !== charged))), /^EVENT_MISSING: /);
  assert.match(await answer(check(logs.slice(0, -1))), /^DELIVERY_MISMATCH: .*refund/);
  // The total adds up, but the creator gets what the basket should have.
  const moved = [44_101n, 29_399n];
  const combined = log(vault, child, "FeeCharged", [account, true, 4_900_000n, 98_000n, 24_500n, ...moved]);
  assert.match(await answer(check(logs.map(row => row === charged ? combined : row))),
    /^DELIVERY_MISMATCH: Vault launch fee mismatch/);
  balances.set(escrow, claimed - 1n);
  assert.match(await answer(check()), /^DELIVERY_MISMATCH: .*escrow funding/);
  balances.set(escrow, claimed);
  balances.set(vault, 29_399n);
  assert.match(await answer(check()), /^DELIVERY_MISMATCH: .*basket cash/);
  balances.set(vault, 29_400n);
  client.provider.getBlock = async () => testDouble({ ...mined, hash: block.hash });
  assert.match(await answer(check()), /^BLOCK_CHANGED: .*receipt block changed/);
  client.provider.getBlock = async () => { throw new Error("RPC unavailable"); };
  await assert.rejects(check(), /RPC unavailable/, "a failed read stays a rejection, so that the caller can retry it");
});

test("a page launch may cost anything up to the signed limit, while its basket, fees and refund stay exact", async () => {
  // Cheaper, dearer, and past the 1% headroom that only the quote needs.
  for (const gross of [4_898_000n, 4_902_000n, 4_990_000n]) {
    const launch = await minedLaunch(gross);
    const launched = await launch.check();
    assert.equal(launched.kind === "ok" && launched.value.vault, launch.vault);
    const review = reviewed(launch.q);
    assert.match(await answer(launch.check(launch.logs, { ...review, assetsHash: keccak256("0xabcd") })), /^REVIEW_MISMATCH: .*differs from the reviewed quote/);
    assert.match(await answer(launch.check(launch.logs.slice(0, -1))), /^DELIVERY_MISMATCH: .*refund/);
    launch.client.provider.getLogs = async () => [testDouble(launch.own), testDouble({ ...launch.own, transactionHash: keccak256("0xabab") })];
    assert.match(await answer(launch.check()), /^INCOMPLETE_RECEIPT: /);
  }
  // Seed batches hold the quoted time, so a moved cost there is a defect.
  const seeded = await minedLaunch(4_902_000n);
  assert.match(await answer(seeded.check(seeded.logs, reviewed(seeded.q), true)), /^REVIEW_MISMATCH: .*differs from the reviewed quote/);
  assert.match(await answer(minedLaunch(5_002_000n).then(launch => launch.check())), /^DELIVERY_MISMATCH: .*funding mismatch/);
});

/** A mined buy or sale of one share in an existing vault that settled at `gross`, whatever its quote said.
 * The quote is 1 USDC gross, and the signed limit leaves 1% on either side of it. A "nested" basket holds shares of
 * another vault, which charges a fee of its own. A "closing" sale is the last one. */
function minedTrade(kind: "deposit" | "redeem", gross: bigint, shape: "leaf" | "nested" | "closing" = "leaf") {
  const { client } = fixture(() => assert.fail("Unexpected basket simulation")), { manifest } = client;
  assert(manifest.executionVersion !== 2);
  const vaultAbi = child, deposit = kind === "deposit", closing = shape === "closing";
  const principal = 1_000n, sign = deposit ? 1n : -1n, usdc = manifest.settlementToken, protocol = asAddress(toBeHex(119, 20));
  const mined = { number: 60, hash: keccak256("0x60") }, hash = keccak256("0x61");
  const erc = new Interface([...INDEX_ERC20_ABI, "event Transfer(address indexed from,address indexed to,uint256 amount)"]);
  const log = (address: string, abi: Interface, name: string, args: unknown[]) => ({ address, ...abi.encodeEventLog(name, args) });
  const charge = (value: bigint) => {
    const rate = deposit ? 2_000_000n : 3_000_000n;
    return vaultFeeQuote(value, rate, closing ? 0n : 4000n);
  };
  /** One vault's part of the trade: who paid it, what it holds and what it settled. */
  const settle = (first: number, holder: string, asset: string, shares: bigint, amount: bigint, gross: bigint, limit: bigint) => {
    const [vault, escrow] = [0, 2].map(i => asAddress(toBeHex(first + i, 20)));
    const fee = charge(gross), net = gross - fee.total, claimed = fee.protocol + fee.creator;
    const charged = log(vault, vaultAbi, "FeeCharged", [holder, deposit, gross, fee.total, fee.protocol, fee.creator, fee.accumulation]);
    const logs = [
      log(vault, vaultAbi, deposit ? "Deposited" : "Redeemed", [holder, shares, deposit ? gross : net, [amount]]), charged,
      log(vault, erc, "Transfer", deposit ? [ZeroAddress, holder, shares] : [holder, ZeroAddress, shares]),
      log(usdc, erc, "Transfer", [vault, escrow, claimed]),
      ...(deposit ? [log(usdc, erc, "Transfer", [holder, vault, limit])] : []),
      log(usdc, erc, "Transfer", [vault, holder, deposit ? (gross < limit ? limit - gross : 0n) : net]),
    ];
    const cash = fee.accumulation + sign * principal;
    return { vault, escrow, asset, shares, amount, fee, claimed, cash, charged, logs };
  };
  const quoted = charge(1_000_000n), limit = deposit ? 1_010_000n : (1_000_000n - quoted.total) * 99n / 100n;
  const nested = shape === "nested", leaf = asAddress(toBeHex(130, 20));
  const parent = settle(120, account, nested ? leaf : first, 10n ** 18n, 700n, gross, limit);
  const children = nested ? [settle(130, parent.vault, first, parent.amount, 300n, 500_000n, 500_100n)] : [];
  const positions = [parent, ...children], { vault, shares, amount, fee } = parent;
  const logs = [...children, parent].flatMap(position => position.logs);
  const changes = new Map<string, bigint>([[account, deposit ? -gross : gross - fee.total],
    ...positions.flatMap(({ vault, escrow, cash, claimed }): [string, bigint][] =>
      [[vault, cash], [escrow, claimed]])]);
  const abis = [vaultAbi, creation, erc, new Interface([
    "function vault() view returns(address)", "function settlement() view returns(address)",
    "function creatorRecipient() view returns(address)", "function owed(address,address) view returns(uint256)",
    "function totalOwed() view returns(uint256)"])];
  client.provider.call = async request => {
    const to = String(request.to), data = String(request.data), after = Number(request.blockTag) === mined.number;
    const abi = abis.find(candidate => candidate.getFunction(data.slice(0, 10)));
    const call = abi?.parseTransaction({ data }); assert(abi && call);
    const position = positions.find(({ vault, escrow }) => [vault, escrow].includes(asAddress(to))) ?? parent;
    const { fee } = position;
    const arg = call.args.length ? call.args[0] : undefined, moved = (change: bigint) => 10_000_000n + (after ? change : 0n);
    const held = positions.find(({ vault, asset }) => vault === arg && asset === to);
    if (call.name === "fees") return abi.encodeFunctionResult("fees", [2_000_000n, 3_000_000n, 4000n]);
    const values: Record<string, unknown> = {
      isVault: positions.some(({ vault }) => vault === arg), vaultOf: arg, factory, creator: account, funded: true,
      closed: closing && after, settlementToken: usdc, executor: manifest.contracts.executor, constituents: [position.asset],
      totalSupply: closing ? (after ? 0n : shares) : 9n * 10n ** 18n + (after ? sign * position.shares : 0n),
      feeEscrow: position.escrow, vault: position.vault, settlement: usdc,
      protocolRecipient: protocol, creatorRecipient: account,
      totalOwed: moved(position.claimed), owed: moved(arg === protocol ? fee.protocol : fee.creator),
      collateralBalance: moved(sign * position.amount), cashBalance: moved(position.cash), previewCash: principal,
      balanceOf: held ? moved(sign * held.amount) : to === position.vault ? 5n * 10n ** 18n + (after ? sign * position.shares : 0n)
        : moved(changes.get(arg) ?? 0n),
    };
    return abi.encodeFunctionResult(call.name, [values[call.name]]);
  };
  client.provider.getLogs = async () => [testDouble({ transactionHash: hash, blockHash: mined.hash })];
  const review: VaultReview = {
    kind, target: vault, maxUsdc: deposit ? limit : 0n, gross: 1_000_000n, shares,
    childTotal: children.reduce((sum, position) => sum + position.fee.total, 0n),
    feesHash: hashValue(quoted), assetsHash: hashValue([[parent.asset.toLowerCase()], [amount]]),
    quoteBlock: block, settlement: { version: 1, hash: hashValue([principal, children.map(position =>
      childCommitment({ vault: position.vault, shares: position.shares, cash: principal, fees: position.fee, assets: [asAddress(position.asset)], amounts: [position.amount] }))]) },
  };
  const receipt = (events = logs) => testDouble<TransactionReceipt>({ hash, from: account, to: vault, blockNumber: mined.number,
    blockHash: mined.hash, status: 1, logs: events });
  const check = (terms = review, events = logs, bought = shares) => checkVaultFill({
    context: { provider: client.provider, manifest, receipt: receipt(events) }, address: vault, holder: account, shares: bought, purchase: { kind, limit }, review: terms });
  return { client, review, logs, log, hash, mined, fee, shares, limit, vault, changes, children, charged: parent.charged, receipt, check };
}

test("a buy or sale may settle anywhere inside the signed limit, while its shares, basket, fees and delivery stay exact", async () => {
  for (const kind of ["deposit", "redeem"] as const) {
    for (const gross of [1_000_000n, 998_000n, 1_004_000n]) {
      const trade = minedTrade(kind, gross);
      const settled = await trade.check();
      assert.equal(settled.kind === "ok" && settled.value.total, trade.fee.total);
      assert.match(await answer(trade.check({ ...trade.review, assetsHash: keccak256("0xabcd") })), /^REVIEW_MISMATCH: .*differs from the reviewed quote/);
      assert.match(await answer(trade.check(trade.review, trade.logs, trade.shares + 1n)), /^REGISTRATION_MISMATCH: .*delivery mismatch/);
      assert.match(await answer(trade.check(trade.review, trade.logs.slice(0, -1))), /^DELIVERY_MISMATCH: .*share delivery mismatch/);
      trade.changes.set(account, 0n);
      assert.match(await answer(trade.check()), /^DELIVERY_MISMATCH: .*do not match the receipt/);
      const mixed = minedTrade(kind, gross);
      mixed.client.provider.getLogs = async () => [testDouble({ transactionHash: keccak256("0xabab"), blockHash: mixed.mined.hash })];
      assert.match(await answer(mixed.check()), /^INCOMPLETE_RECEIPT: /);
    }
    // One step past the limit: dearer than the buyer allowed, or less than the seller accepted.
    assert.match(await answer(minedTrade(kind, kind === "deposit" ? 1_012_000n : 988_000n).check()), /^DELIVERY_MISMATCH: .*spend, refund or share delivery mismatch/);
  }
  // The same price still has to match every quoted term.
  const exact = minedTrade("deposit", 1_000_000n);
  assert.match(await answer(exact.check({ ...exact.review, feesHash: keccak256("0xabcd") })), /^REVIEW_MISMATCH: .*differs from the reviewed quote/);
  assert.match(await answer(exact.check({ ...exact.review, settlement: { version: 1, hash: keccak256("0xabcd") } })), /^REVIEW_MISMATCH: Individual child/);
});

test("a nested trade counts the fee event of the parent and of its child, each at its own vault", async () => {
  for (const kind of ["deposit", "redeem"] as const) {
    const trade = minedTrade(kind, 1_000_000n, "nested"), [leaf] = trade.children;
    assert.equal(await answer(trade.check()), "accepted");
    assert.match(await answer(trade.check(trade.review, trade.logs.filter(row => row !== leaf.charged))), /^EVENT_MISSING: .*FeeCharged/);
    // The child's fee still adds up, but one unit of its basket went to the creator.
    const { fee } = leaf;
    const moved = trade.log(leaf.vault, child, "FeeCharged", [trade.vault, kind === "deposit", fee.gross, fee.total,
      fee.protocol, fee.creator + 1n, fee.accumulation - 1n]);
    assert.match(await answer(trade.check(trade.review, trade.logs.map(row => row === leaf.charged ? moved : row))),
      /^DELIVERY_MISMATCH: .*fee allocation/);
    assert.match(await answer(trade.check({ ...trade.review, childTotal: 0n })), /^DELIVERY_MISMATCH: .*nested fees/);
    assert.match(await answer(trade.check({ ...trade.review, settlement: { version: 1, hash: hashValue([1_000n, []]) } })),
      /^REVIEW_MISMATCH: Individual child/);
    trade.changes.set(leaf.escrow, leaf.claimed - 1n);
    assert.match(await answer(trade.check()), /^DELIVERY_MISMATCH: .*escrow funding/);
  }
});

test("the last sale pays the basket's part of the fee to the creator", async () => {
  const trade = minedTrade("redeem", 1_000_000n, "closing"), { fee } = trade;
  assert.equal(fee.accumulation, 0n);
  assert.equal(await answer(trade.check()), "accepted");
  const kept = trade.log(trade.vault, child, "FeeCharged", [account, false, fee.gross, fee.total, fee.protocol,
    fee.creator - 1n, 1n]);
  assert.match(await answer(trade.check(trade.review, trade.logs.map(row => row === trade.charged ? kept : row))),
    /^DELIVERY_MISMATCH: .*fee allocation/);
});

test("a mined V5 trade must match its reviewed terms, and one that was saved without them keeps the checks it had", async () => {
  for (const kind of ["deposit", "redeem"] as const) {
    const trade = minedTrade(kind, 1_004_000n), { client, review, mined, hash } = trade;
    assert(client.manifest.executionVersion === 5);
    // The deployment was replaced after the trade, so there is no preview left to verify.
    const { manifest, provider } = earlierVaultClient(client.manifest, client.provider);
    const tx = { hash, nonce: 4, chainId: 31337n, from: account, to: trade.vault, value: 0n, blockNumber: mined.number, blockHash: mined.hash,
      data: child.encodeFunctionData(kind === "deposit" ? "depositQuote" : "redeemQuote", [trade.shares, trade.limit, 1150n]) };
    provider.getTransaction = async () => testDouble(tx);
    provider.getBlock = async tag => testDouble(tag === mined.number ? { ...mined, timestamp: 2000 } : block);
    const entry: Entry = { id: hashValue("trade"), scope: hashValue("scope"), account, review: hashValue("review"), step: kind, block,
      expiresAt: 1150, started: 100, active: hashValue("active"), status: "pending", hashes: [hash], target: trade.vault,
      value: 0n, dataHash: keccak256(tx.data), terms: review };
    const verify = (change: Partial<Entry> = {}) =>
      answer(verifyOutcome({ provider, manifest }, { ...entry, ...change }, trade.receipt()));
    assert.equal(validEntry(entry), true);
    assert.equal(await verify(), "accepted");
    assert.match(await verify({ terms: { ...review, quoteBlock: { ...block, hash: hashValue("reorg") } } }), /^REVIEW_MISMATCH: .*review block/);
    assert.match(await verify({ terms: { ...review, target: asAddress(factory) } }), /^REVIEW_MISMATCH: .*review block/);
    assert.match(await verify({ expiresAt: 1151 }), /^CALL_MISMATCH: .*reviewed limits/);
    assert.match(await verify({ terms: { ...review, assetsHash: hashValue("other") } }), /^REVIEW_MISMATCH: .*reviewed quote/);
    assert.equal(await verify({ terms: undefined }), "accepted");
    provider.getLogs = async () => [testDouble({ transactionHash: hashValue("other"), blockHash: mined.hash })];
    assert.match(await verify(), /^INCOMPLETE_RECEIPT: /);
    assert.equal(await verify({ terms: undefined }), "accepted");
  }
});

test("funded creation uses exact-output pricing without the round-trip preview and rejects edited authorizations", async () => {
  const { client, calls, costs } = fixture(() => assert.fail("Unexpected basket simulation"), false, SeedClient);
  assert(client instanceof SeedClient);
  const quote = await client.prepareCreate(account, draft);
  assert.deepEqual(costs, [4_851_485n]);
  assert.deepEqual(calls, []);
  assert.equal(quote.maxUsdc, 5_000_000n);
  assert.equal(quote.fees?.gross, 4_950_495n);
  assert(creationMatches(quote, terms));
  const signer = testDouble<JsonRpcSigner>({
    provider: client.provider, getAddress: async () => account, getNonce: async () => 1,
    sendUncheckedTransaction: () => assert.fail("Edited quote reached signer"),
  });
  const changed = { ...quote, data: quote.data + "00" };
  changed.fingerprint = quoteFingerprint(changed);
  await assert.rejects(client.reviewSeed(changed, signer), /unmodified local vault quote/);
});

test("direct seeding stops before signing on a reorg or an outstanding wallet transaction", async () => {
  const stale = fixture(() => 4_900_000n, true, SeedClient);
  stale.client.cost = async (_token, _route, amount) => {
    stale.client.provider.getBlock = async () => testDouble({ ...block, hash: keccak256("0xff") });
    return amount;
  };
  await assert.rejects(stale.client.prepareCreate(account, draft), /changed|reorg|replaced/i);
  const { client } = fixture(() => 4_900_000n, false, SeedClient);
  assert(client instanceof SeedClient);
  const quote = await client.prepareCreate(account, draft);
  const signer = testDouble<JsonRpcSigner>({
    provider: client.provider, getNonce: async (tag?: string) => tag === "pending" ? 2 : 1,
    sendUncheckedTransaction: () => assert.fail("Busy wallet reached signer"),
  });
  await assert.rejects(client.reviewSeed(quote, signer), /requires reconciliation/);
});

test("funded resizing leaves room for rounding without loosening the cap", async () => {
  const { client, calls } = fixture(() => assert.fail("Unexpected basket simulation"), false, SeedClient);
  const amounts: bigint[] = [];
  client.cost = async (_token, _route, amount) => {
    amounts.push(amount);
    return amount + 1n;
  };
  client.route = async address => ({ route: { kind: "aerodrome", pool: address }, ratio: { numerator: 1n, denominator: 1n } });
  const quote = await client.prepareCreate(account, { ...draft, picks: [
    { address: first, weight: "50" }, { address: second, weight: "50" },
  ] });
  assert.equal(calls.length, 0);
  assert.equal(amounts.length, 4);
  const [after] = creation.decodeFunctionData("createPortfolio", quote.data);
  assert.equal(after.maxQuote, 5_000_000n);
  assert(after.amounts[0] * 10_000n <= amounts[0] * 9_999n);
  assert.equal(after.amounts[0], after.amounts[1]);
  assert.equal(after.amounts[0], amounts[2]);
});

test("funded review returns the simulated call and gas bound without sending a transaction", async () => {
  const { client } = fixture(() => 4_900_000n);
  const seed = new SeedClient(client.manifest, client.provider);
  seed.validate = client.validate;
  seed.route = client.route;
  seed.cost = client.cost;
  seed.token = client.token;
  const q = await seed.prepareCreate(account, draft);
  const token = new Interface(INDEX_ERC20_ABI);
  let allowances = [5_000_000n], simulated = q.predictedVault;
  const signer = testDouble<JsonRpcSigner>({
    provider: seed.provider, getNonce: async () => 2, getAddress: async () => account,
    call: async (tx: { data: string }) => {
      const spends = token.parseTransaction(tx)?.name === "allowance";
      return toBeHex((spends && allowances.length > 1 ? allowances.shift() : spends ? allowances[0] : 5_000_000n) ?? 0n, 32);
    },
    sendUncheckedTransaction: () => assert.fail("Review must not send a transaction"),
  });
  seed.provider.call = async () => assert.fail("The final simulation must run as the block that will mine it");
  seed.provider.getRpcTransaction = tx => ({ to: String(tx.to), data: String(tx.data) });
  seed.provider.send = async (method, params) => {
    assert.equal(method, "eth_call");
    assert.deepEqual(params, [{ to: factory, data: q.data }, toQuantity(block.number), {},
      { number: toQuantity(block.number + 1), time: toQuantity(block.timestamp) }]);
    return creation.encodeFunctionResult("createPortfolio", [simulated]);
  };
  seed.provider.estimateGas = async () => 500_000n;
  assert.deepEqual(await seed.reviewSeed(q, signer), {
    from: account, to: factory, data: q.data, gasLimit: 600_000n, value: 0n,
  });
  // A refusal must not hand the operator a call to sign.
  allowances = [4_999_999n];
  await assert.rejects(seed.reviewSeed(q, signer), { message: "Fork head or allowance changed before submission." });
  allowances = [5_000_000n, 4_999_999n];
  await assert.rejects(seed.reviewSeed(q, signer), { message: "Approval did not establish the reviewed allowance." });
  allowances = [5_000_000n];
  simulated = account;
  await assert.rejects(seed.reviewSeed(q, signer), { message: "Index creation simulation returned a different vault." });
});

const untouchedSigner = (provider: JsonRpcProvider) => testDouble<Signer>({
  getAddress: async () => account, provider,
  call: () => assert.fail("A refused review reached the approval"),
  sendTransaction: () => assert.fail("A refused review reached the wallet"),
});

test("a launch whose call, simulation or vault no longer matches its review is refused before the approval", async () => {
  const { client } = fixture(() => 4_900_000n);
  const quote = await client.prepareCreate(account, draft);
  const cheaper = { ...quote, maxUsdc: quote.maxUsdc - 1n };
  cheaper.fingerprint = quoteFingerprint(cheaper);
  await assert.rejects(client.execute({ q: cheaper, signer: untouchedSigner(client.provider) }),
    { message: "Index creation calldata differs from the reviewed basket." });

  const dearer = fixture(attempt => attempt === 1 ? 4_900_000n : 4_950_498n);
  const priced = await dearer.client.prepareCreate(account, draft);
  await assert.rejects(dearer.client.execute({ q: priced, signer: untouchedSigner(dearer.client.provider) }),
    { message: "The combined trades leave too little room for the 1% slippage allowance." });
  assert.equal(dearer.calls.length, 2);

  const call = client.provider.call.bind(client.provider);
  client.provider.call = async tx => tx.to === factory ? creation.encodeFunctionResult("predictVault", [toBeHex(109, 20)]) : call(tx);
  await assert.rejects(client.execute({ q: quote, signer: untouchedSigner(client.provider) }),
    { message: "The predicted vault changed. Prepare the quote again." });
  assert.equal((await readEntries(client.provider, await trackedValue(await journalScope(client, account)))).length, 0);
});

test("an incomplete V5 fee review is refused with a code, and neither a launch nor a buy with one is saved or signed", async () => {
  const { client } = fixture(() => 4_900_000n);
  const quote = await client.prepareCreate(account, draft);
  const { fees, predictedVault: vault } = quote;
  assert(fees && vault);
  const refused = { kind: "error", error: { code: "REVIEW_INCOMPLETE", message: "Missing vault fee review. Prepare the quote again." } };
  const missing = { ...quote, fees: undefined };
  for (const incomplete of [
    missing, { ...quote, kind: "redeemInKind" as const },
    { ...quote, binding: { ...quote.binding, scope: undefined } }, { ...quote, binding: { ...quote.binding, manifestHash: undefined } },
  ]) assert.deepEqual(vaultReview(incomplete), refused);
  const buy: IndexQuote = { ...missing, kind: "deposit", to: vault, spender: vault,
    data: child.encodeFunctionData("depositQuote", [quote.shares, quote.maxUsdc, quote.binding.deadline]) };
  const signer = testDouble<Signer>({
    getAddress: async () => account, provider: client.provider,
    call: () => assert.fail("An incomplete review reached the approval"),
    sendTransaction: () => assert.fail("An incomplete review reached the wallet"),
  });
  for (const incomplete of [missing, buy]) {
    const changed = { ...incomplete, fingerprint: quoteFingerprint(incomplete) };
    await assert.rejects(client.execute({ q: changed, signer }), { message: refused.error.message });
  }
  assert.equal((await readEntries(client.provider, await trackedValue(await journalScope(client, account)))).length, 0);
});
