import assert from "node:assert/strict";
import test from "node:test";
import { nestedActionSchema } from "@fusion/catalog-contracts";
import { BASE_POOL_MANAGER } from "../../../frontend/src/fusion/live/valuation.ts";
import { muiHoldings, muiLaunch } from "../../fixtures/frontend/mui.mts";
import { Interface, ZeroAddress, keccak256, toBeHex, toQuantity, type JsonRpcProvider, type JsonRpcSigner, type Signer, type TransactionReceipt } from "ethers";
import { SeedClient, seedEvidence, verifySeedReceipt } from "../../../scripts/demo/seed-client.ts";
import { testDouble } from "../../helpers/test-double.cts";
import { vaultFixture } from "../catalog/fixtures/vault.mts";
import { FEE_VAULT_ABI, FEE_VAULT_FACTORY_ABI, STRATEGY_VAULT_ABI, STRATEGY_FACTORY_ABI,
  ALLOCATOR_ABI, INDEX_ERC20_ABI } from "../../../frontend/src/fusion/index/abi.ts";
import { IndexClient, earlierVaultClient, quoteFingerprint, creationMatches } from "../../../frontend/src/fusion/index/client.ts";
import { checkStrategyLiquidity } from "../../../frontend/src/fusion/index/strategyLiquidity.ts";
import { asAddress, hashValue } from "../../../frontend/src/fusion/live/units.ts";
import { strategyFeeQuote, vaultFeeQuote } from "../../../frontend/src/fusion/index/feePolicy.ts";
import type { Checked } from "../../../frontend/src/fusion/live/receiptFailure.ts";
import { checkStrategyFill } from "../../../frontend/src/fusion/live/strategyReceipt.ts";
import { vaultFeeInput, VAULT_FEE_DEFAULTS } from "../../../frontend/src/fusion/index/vaultFees.ts";
import { checkIndexLaunchReceipt } from "../../../frontend/src/fusion/live/indexReceipt.ts";
import { checkIndexBasketEligibility } from "../../../frontend/src/fusion/index/basketEligibility.ts";
import { runIndexQuickBuy } from "../../../frontend/src/fusion/index/quickBuy.ts";
import { journalScope, readEntries, validEntry, type Entry } from "../../../frontend/src/fusion/live/journal.ts";
import { trackedValue } from "../../../frontend/src/fusion/live/stepFailure.ts";
import { verifyOutcome } from "../../../frontend/src/fusion/live/receiptChecks.ts";
import { childCommitment, strategyReview, type StrategyReview } from "../../../frontend/src/fusion/live/strategyReview.ts";
import type { IndexCreateInput, IndexQuote } from "../../../frontend/src/fusion/index/types.ts";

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

const routeConfigHash = keccak256("0x0102");
function fixture(debit: (attempt: number) => bigint, reorgAfterPreview = false, version: 5 | 6 = 5, Client: typeof IndexClient = IndexClient) {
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
    ...(version === 6 ? { executionVersion: 6 as const, routeConfigHash } : { executionVersion: 5 as const }),
    routePolicyVersion: 1, preview, deploymentBlock: 1,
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

const v6Factory = new Interface(STRATEGY_FACTORY_ABI), v6Vault = new Interface(STRATEGY_VAULT_ABI);
const allocator = new Interface(ALLOCATOR_ABI);
const weights = [4000, 1000, 5000, 0, 0] as const;
const terms = { depositPercent: "2", withdrawalPercent: "3", accumulationPercent: "40", weights };
const draft = { ...input, draftId: "review", fees: terms };
const strategyInput = () => fixture(() => 4_900_000n, false, 6);
const versions = [5, 6] as const;
/** The same draft in each version. Only version 6 carries the weights of its allocator. */
const drafts = { 5: { ...draft, fees: { depositPercent: "2", withdrawalPercent: "3", accumulationPercent: "40" } }, 6: draft };
const factoryAbis = { 5: creation, 6: v6Factory }, vaultAbis = { 5: child, 6: v6Vault };
function reviewed(quote: IndexQuote): StrategyReview {
  const review = strategyReview(quote, quote.fees?.strategy ? 6 : 5);
  assert(review.kind === "ok");
  return review.value;
}

/** A wallet that may name its account and nothing else: a refused review must stop before the approval. */
const untouchedSigner = (provider: JsonRpcProvider) => testDouble<Signer>({
  getAddress: async () => account, provider,
  call: () => assert.fail("A refused review reached the approval"),
  sendTransaction: () => assert.fail("A refused review reached the wallet"),
});

test("a launch whose call, simulation or vault no longer matches its review is refused before the approval", async () => {
  const { client } = strategyInput();
  const quote = await client.prepareCreate(account, draft);
  const cheaper = { ...quote, maxUsdc: quote.maxUsdc - 1n };
  cheaper.fingerprint = quoteFingerprint(cheaper);
  await assert.rejects(client.execute({ q: cheaper, signer: untouchedSigner(client.provider) }),
    { message: "Index creation calldata differs from the reviewed basket." });

  const dearer = fixture(attempt => attempt === 1 ? 4_900_000n : 4_950_498n, false, 6);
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

for (const version of versions)
test(`V${version} rejects MUI's repeated bridge before approval, separately from duplicate picks`, async () => {
  const { client, calls } = fixture(() => 4_900_000n, false, version);
  const draft = drafts[version];
  const picks = muiHoldings.map(({ token }) => ({ address: token.address, weight: "10" }));
  client.route = async address => {
    const holding = muiHoldings.find(h => h.token.address === address);
    assert.ok(holding);
    return { route: holding.route, ratio: { numerator: 1n, denominator: 1n } };
  };
  for (const action of ["create", "deposit", "redeem"] as const) {
    const result = checkStrategyLiquidity(muiHoldings, [], action);
    assert.equal(result.kind, "error");
    assert.equal(result.error.code, "SHARED_LIQUIDITY");
  }
  await assert.rejects(client.prepareCreate(account, { ...draft, picks }), { code: "SHARED_LIQUIDITY" });
  await assert.rejects(client.prepareCreate(account, { ...draft, picks: [picks[1], ...picks.slice(1)] }),
    /Choose each basket asset once/);
  assert.equal(calls.length, 0);
});

for (const version of versions)
test(`V${version} MUI fails during child sizing with a direct stock or a second leaf`, async () => {
  const { client, calls } = fixture(() => 4_900_000n, false, version);
  const draft = drafts[version];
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
    const request = v6Vault.parseTransaction({ data: String(tx.data) });
    assert.ok(request);
    previews.push(request.name);
    switch (request.name) {
      case "fees": return v6Vault.encodeFunctionResult(request.name, Object.values(muiLaunch.fees));
      case "previewCash": return v6Vault.encodeFunctionResult(request.name, [muiLaunch.fee.basket]);
      case "previewDeposit": return v6Vault.encodeFunctionResult(request.name, [muiHoldings.map(h => h.amount)]);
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

for (const version of versions)
test(`V${version} requires ordered evidence for shared parent and leaf liquidity on launch, buy, sale and pre-approval recheck`, async t => {
  const { client, calls } = fixture(() => 4_900_000n, false, version);
  const draft = drafts[version], factoryAbi = factoryAbis[version], vaultAbi = vaultAbis[version];
  const stock = asAddress(first), native = asAddress(second), leaf = asAddress(toBeHex(3, 20));
  const underlying = asAddress(toBeHex(4, 20)), parent = asAddress(toBeHex(104, 20)), target = asAddress(toBeHex(107, 20));
  const parentTarget = asAddress(toBeHex(108, 20));
  const pool = { currency0: native, currency1: client.manifest.settlementToken, hooks: asAddress(factory), fee: 0, tickSpacing: 200 };
  const picks = [{ address: stock, weight: "25" }, { address: native, weight: "25" }, { address: leaf, weight: "50" }];
  let leafAsset = stock;
  client.route = async address => ({
    route: address === leaf ? { kind: "index", address } : address === native
      ? { kind: "v4", pools: [pool] } : { kind: "aerodrome", pool: address },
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
    const abi = tx.to === target || tx.to === parentTarget ? allocator : vaultAbi;
    const request = abi.parseTransaction({ data: String(tx.data) });
    assert.ok(request);
    const result = (value: unknown) => abi.encodeFunctionResult(request.name, [value]);
    switch (request.name) {
      case "previewFee":
      case "previewExitFee":
        assert.equal(request.args[0], tx.to === parent ? 4_900_000n : 2_449_950n);
        return result(tx.to === parent ? [98_000n, 24_500n, 44_100n, 29_400n] : [48_999n, 12_249n, 22_050n, 14_700n]);
      case "allocator": return result(tx.to === leaf ? target : parentTarget);
      case "vault": return result(tx.to === target ? leaf : parent);
      case "settlement": return result(client.manifest.settlementToken);
      case "routeConfigHash": return result(routeConfigHash);
      case "weights": return result(weights[Number(request.args[0])]);
      case "previewDeposit": return result(tx.to === leaf ? [2_400_951n] : [1n, 1n, 1n]);
      case "previewRedeem": return result(tx.to === leaf ? [2_449_950n] : [1_249_524n, 1_249_525n, 1n]);
      case "previewCash": return result(0n);
      case "fees": return abi.encodeFunctionResult(request.name, [2_000_000n, 2_000_000n, 4000n]);
      case "previewAllocation":
        if (tx.to === parent) {
          assert.equal(request.args[0], 4_900_000n);
          return abi.encodeFunctionResult(request.name, [[98_000n, 24_500n, 7350n, 29_400n], [36_750n, 0n, 0n]]);
        }
        assert.equal(request.args[0], 2_449_950n);
        return abi.encodeFunctionResult(request.name, [[48_999n, 12_249n, 3675n, 14_700n], [18375n, 0n, 0n]]);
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
    const strategy = version === 6;
    if (action.kind === "create") assert.deepEqual(action.weights, strategy ? [...weights] : undefined);
    const data = action.kind === "create" ? factoryAbi.encodeFunctionData("createPortfolio",
      [{ ...action, maxQuote: action.limit }, ...(strategy ? [action.weights] : [])])
      : vaultAbi.encodeFunctionData(buy ? "depositQuote" : "redeemQuote", [action.shares, action.limit, action.deadline]);
    // "split" moves one unit from another part of the fee to the creator, so the total still adds up.
    const moved = corrupt === "split" ? 1 : 0;
    const child = { vault: leaf, holder: parent, shares: amounts[2], gross: "2449950", cash: "0", net: "2400951",
      totalFee: "48999", protocol: "12249", creatorFee: String((strategy ? 3675 : 22_050) + moved),
      basket: String(strategy ? 14_700 : 14_700 - moved), ...(strategy && { avantis: String(18_375 - moved) }), refund: buy ? "98000" : "0",
      legs: [{ asset: stock, amount: buy ? "2400951" : "2449950", usdc: buy ? "2400951" : "2449950", pools: ["aero:" + stock] }] };
    const parentProof = { vault: parent, holder: account, shares: action.kind === "create" ? "4802000000000000000" : action.shares,
      gross: "4900000", cash: "0", net: "4802000", totalFee: corrupt === "fee" ? "98001" : "98000",
      protocol: "24500", creatorFee: strategy ? "7350" : "44100", basket: "29400", ...(strategy && { avantis: "36750" }),
      refund: buy ? "100000" : "0",
      legs: [
        { asset: stock, amount: amounts[0], usdc: buy ? "1176025" : "1249524", pools: ["aero:" + stock] },
        { asset: native, amount: amounts[1], usdc: buy ? "1176025" : "1249525",
          pools: [["v4", BASE_POOL_MANAGER, native, pool.currency1, 0, 200, factory].join(":").toLowerCase()] },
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
    if (version === 6) assert.equal(reviewed(candidate).settlement?.version, 1);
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

test("V6 checks every active pool across siblings and within a leaf, including bridge hops", () => {
  const [a, b, c, d] = [1, 2, 3, 4].map(i => asAddress(toBeHex(i, 20)));
  const v3 = { amount: 1n, route: { kind: "v3" as const, tokens: [a, b, c], fees: [100, 500] } };
  const bridge = { amount: 1n, route: { kind: "v3" as const, tokens: [b, a, d], fees: [100, 3000] } };
  const key = { currency0: a, currency1: b, hooks: asAddress(factory), fee: 0, tickSpacing: 200 };
  const v4 = { amount: 1n, route: { kind: "v4" as const, pools: [key, { ...key, currency0: b, currency1: c }] } };
  const sibling = { amount: 1n, route: { kind: "v4" as const, pools: [key, { ...key, currency0: b, currency1: d }] } };
  assert.equal(checkStrategyLiquidity([], [v3, bridge], "create").kind, "error");
  assert.equal(checkStrategyLiquidity([v4], [sibling], "create").kind, "error");
  assert.equal(checkStrategyLiquidity([v3, bridge], [], "deposit").kind, "error");
  assert.equal(checkStrategyLiquidity([v3, bridge], [], "create").kind, "error");
  assert.equal(checkStrategyLiquidity([v3], [{ ...bridge, amount: 0n }], "redeem").kind, "ok");
  assert.equal(checkStrategyLiquidity([v3], [v4], "create").kind, "ok");
  assert.equal(checkStrategyLiquidity([v3], [{ ...bridge, route: { ...bridge.route, fees: [500, 3000] } }], "create").kind, "ok");
});

test("V6 binds the entire allocation to the simulated bytes, draft, review and deployment journal", async () => {
  const { client, calls } = strategyInput();
  const quote = await client.prepareCreate(account, draft);
  const [config, allocation] = v6Factory.decodeFunctionData("createPortfolio", quote.data);
  assert.deepEqual(Array.from(allocation), weights.map(BigInt));
  assert.equal(config.fees.withdrawalRate, 3_000_000n);
  assert.equal(config.salt, quote.intentId);
  assert.equal(quote.data, calls[0]);
  assert.equal(config.maxQuote, 5_000_000n);
  assert.deepEqual(quote.fees, { gross: 4_900_000n, total: 98_000n, protocol: 24_500n, creator: 7_350n,
    accumulation: 29_400n, strategy: { weights, avantis: 36_750n } });
  assert.equal(creationMatches(quote, terms), true);
  assert.equal(creationMatches(quote, { ...terms, depositPercent: "3" }), false);
  assert.equal(creationMatches(quote, { ...terms, withdrawalPercent: "2" }), false);
  assert.equal(creationMatches(quote, { ...terms, accumulationPercent: "39" }), false);
  assert.equal(creationMatches(quote, { ...terms, weights: [4000, 5000, 1000, 0, 0] }), false);
  const signer = testDouble<Signer>({ getAddress: async () => account, provider: client.provider });
  for (const data of ["0x01", quote.data + "00", v6Factory.encodeFunctionData("createPortfolio", [
    { ...config.toObject(), fees: { ...config.fees.toObject(), withdrawalRate: 4_000_000n } }, weights,
  ])]) {
    const changed = { ...quote, data };
    changed.fingerprint = quoteFingerprint(changed);
    assert.equal(creationMatches(changed, terms), false);
    await assert.rejects(client.execute({ q: changed, signer }));
  }
  assert.equal((await client.prepareCreate(account, draft)).intentId, quote.intentId);
  const other = await client.prepareCreate(account, { ...draft, fees: { ...terms, weights: [4000, 5000, 1000, 0, 0] } });
  assert.notEqual(other.intentId, quote.intentId);
  assert.notEqual(other.fingerprint, quote.fingerprint);
  const swapped = { ...quote, data: v6Factory.encodeFunctionData("createPortfolio", [config, other.fees?.strategy?.weights]) };
  await assert.rejects(client.execute({ q: swapped, signer }), /Quote changed/);
  swapped.fingerprint = quoteFingerprint(swapped);
  assert.equal(creationMatches(swapped, terms), false);
  await assert.rejects(client.execute({ q: swapped, signer }), /differs from the reviewed creation/);
  assert.equal(client.manifest.executionVersion, 6);
  const otherFork = { ...client.manifest, routeConfigHash: keccak256("0xabcd") };
  assert.notEqual(quote.binding.scope, await trackedValue(await journalScope({ manifest: otherFork, provider: client.provider }, account)));
  await assert.rejects(new IndexClient(otherFork, client.provider).execute({ q: quote, signer }), /Quote changed/);
  assert.equal((await readEntries(client.provider, await trackedValue(await journalScope(client, account)))).length, 0);
});

for (const version of versions)
test(`V${version} reviews start only from a deployment whose policy, preview and funding are verified`, async () => {
  const { manifest, provider, state } = vaultFixture(version);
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
  const { manifest, provider, state } = vaultFixture(5);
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
  const quote = await client.prepareCreate(account, drafts[5]);
  const [config] = creation.decodeFunctionData("createPortfolio", quote.data);
  assert.equal(quote.data, calls[0]);
  assert.equal(config.salt, quote.intentId);
  assert.equal(quote.binding.manifestHash, hashValue(manifest));
  assert.equal(quote.binding.scope, await trackedValue(await journalScope(client, account)));
  assert.deepEqual(quote.settlement, { cash: 0n, children: [], ordered: undefined });
  assert.deepEqual(quote.fees, { gross: 4_900_000n, total: 98_000n, protocol: 24_500n, creator: 44_100n, accumulation: 29_400n });
  assert.equal((await client.prepareCreate(account, drafts[5])).intentId, quote.intentId);
  const chosen = drafts[5].fees;
  assert.equal(creationMatches(quote, chosen), true);
  for (const other of [{ depositPercent: "3" }, { withdrawalPercent: "2" }, { accumulationPercent: "39" }, { weights }])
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

test("V6 never signs a resized purchase or substitutes a default split, and V5 rejects strategy weights", async () => {
  const { client, calls } = fixture(attempt => attempt === 1 ? 4_950_496n : attempt === 2 ? 4_950_495n : 4_900_000n, false, 6);
  await assert.rejects(client.prepareCreate(account, input), { code: "INVALID_VAULT_FEES" });
  await assert.rejects(client.prepareCreate(account, { ...draft, fees: { ...terms, accumulationPercent: "39" } }), { code: "INVALID_VAULT_FEES" });
  await assert.rejects(client.prepareCreate(account, { ...draft, fees: { ...terms, weights: [4000, 1000, 4999, 0, 0] } }),
    { code: "INVALID_VAULT_FEES" });
  await assert.rejects(fixture(() => 0n).client.prepareCreate(account, draft), { code: "INVALID_VAULT_FEES" });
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

test("V6 picker probes use a complete two-argument simulation without selecting any strategy route", async () => {
  const { client, calls } = strategyInput();
  const eligibility = await checkIndexBasketEligibility({ client, block, token: first, count: 1, signal: new AbortController().signal });
  assert.equal(eligibility.status, "available");
  const [config, split] = v6Factory.decodeFunctionData("createPortfolio", calls[0]);
  assert.equal(config.assets[0], first);
  assert.deepEqual(Array.from(split), [7000n, 3000n, 0n, 0n, 0n]);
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

test("V6 buys, partial sales and final exits check previewAllocation at the quote block", async () => {
  const { client } = strategyInput();
  const vault = toBeHex(104, 20), target = toBeHex(107, 20);
  const supply = 10n ** 18n;
  const directions: boolean[] = [];
  client.proceeds = async (_asset, _route, amount) => amount;
  let wrong = false, owner = vault, linked: string = target, basket = 4_802_000n;
  client.market = async () => ({
    address: vault, name: "Leaf", symbol: "L", creator: account, metadataURI: "", supply, userShares: supply,
    closed: false, block, backingUsdc: 4_802_000n,
    holdings: [{ token: await client.token(first, block), amount: 4_802_000n, route: { kind: "aerodrome", pool: first } }],
  });
  client.provider.call = async tx => {
    assert.equal(tx.blockTag, block.number);
    const abi = tx.to === vault ? v6Vault : allocator;
    const call = abi.parseTransaction({ data: String(tx.data) });
    assert.ok(call);
    const result = (value: unknown) => abi.encodeFunctionResult(call.name, [value]);
    switch (call.name) {
      case "allocator": return result(linked);
      case "vault": return result(owner);
      case "settlement": return result(client.manifest.settlementToken);
      case "routeConfigHash": return result(routeConfigHash);
      case "weights": return result(weights[Number(call.args[0])]);
      case "previewRedeem": return result([4_900_000n]);
      case "previewDeposit": return result([basket]);
      case "previewCash": return result(0n);
      case "redeemQuote": return result(4_801_999n);
      case "fees": return abi.encodeFunctionResult(call.name, [2_000_000n, 2_000_000n, 4000n]);
      case "previewAllocation": {
        const [gross, deposit, shares] = call.args;
        assert.equal(gross, 4_900_000n);
        directions.push(deposit);
        const closing = !deposit && shares === supply;
        return abi.encodeFunctionResult(call.name, [
          [98_000n, 24_500n, closing ? 36_750n : 7_350n, closing ? 0n : 29_400n],
          wrong ? [11_025n, 14_700n, 11_025n] : [36_750n, 0n, 0n],
        ]);
      }
      default: assert.fail(call.name);
    }
  };
  const buy = await client.prepareDeposit(account, vault, "5", "1");
  const sale = await client.prepareRedeem({ account, address: vault, sharesText: "0.4", slippage: "1" });
  const close = await client.prepareRedeem({ account, address: vault, sharesText: "1", slippage: "1" });
  assert.deepEqual(directions, [true, false, false]);
  assert.equal(buy.fees?.creator, 7_350n);
  assert.equal(sale.estimatedUsdc, 4_802_000n);
  assert.equal(close.fees?.creator, 36_750n);
  assert.equal(close.fees?.accumulation, 0n);
  assert.deepEqual(close.fees?.strategy, sale.fees?.strategy);
  // One unit less than the review promised is not the trade that was reviewed.
  await assert.rejects(client.execute({ q: sale, signer: untouchedSigner(client.provider) }),
    { message: "The simulated trade differs from the reviewed amount. Prepare the quote again." });
  // The same price for one more raw unit is not the basket that was reviewed.
  client.cost = async () => 4_802_000n;
  basket = 4_802_001n;
  await assert.rejects(client.execute({ q: buy, signer: untouchedSigner(client.provider) }), { message: "Vault amounts or fees changed. Prepare the quote again." });
  basket = 4_802_000n;
  wrong = true;
  await assert.rejects(client.prepareDeposit(account, vault, "5", "1"), /fee preview differs/);
  wrong = false;
  owner = first;
  await assert.rejects(client.prepareDeposit(account, vault, "5", "1"), { message: "Vault allocator configuration mismatch." });
  linked = ZeroAddress;
  await assert.rejects(client.prepareRedeem({ account, address: vault, sharesText: "0.4", slippage: "1" }), { message: "Missing vault allocator." });
});

test("an incomplete V6 fee review is refused with a code, and neither a launch nor a buy with one is saved or signed", async () => {
  const { client } = strategyInput();
  const quote = await client.prepareCreate(account, draft);
  const { fees, predictedVault: vault } = quote;
  assert(fees?.strategy && vault);
  const refused = { kind: "error", error: { code: "REVIEW_INCOMPLETE", message: "Missing strategy fee review. Prepare the quote again." } };
  const uneven: IndexQuote = { ...quote, fees: { ...fees, strategy: { ...fees.strategy, weights: [4000, 1000, 4999, 0, 0] } } };
  for (const incomplete of [
    uneven, { ...quote, kind: "redeemInKind" as const }, { ...quote, fees: undefined }, { ...quote, fees: { ...fees, strategy: undefined } },
    { ...quote, binding: { ...quote.binding, scope: undefined } }, { ...quote, binding: { ...quote.binding, manifestHash: undefined } },
  ]) assert.deepEqual(strategyReview(incomplete, 6), refused);
  const buy: IndexQuote = { ...uneven, kind: "deposit", to: vault, spender: vault,
    data: v6Vault.encodeFunctionData("depositQuote", [quote.shares, quote.maxUsdc, quote.binding.deadline]) };
  const signer = testDouble<Signer>({
    getAddress: async () => account, provider: client.provider,
    call: () => assert.fail("An incomplete review reached the approval"),
    sendTransaction: () => assert.fail("An incomplete review reached the wallet"),
  });
  for (const incomplete of [uneven, buy]) {
    const changed = { ...incomplete, fingerprint: quoteFingerprint(incomplete) };
    await assert.rejects(client.execute({ q: changed, signer }), { message: refused.error.message });
  }
  assert.equal((await readEntries(client.provider, await trackedValue(await journalScope(client, account)))).length, 0);
});

for (const version of versions)
test(`a rejected V${version} prompt releases the review and a lost approval response blocks every subsequent write`, async () => {
  const { client } = fixture(() => 4_900_000n, false, version);
  const q = await client.prepareCreate(account, drafts[version]);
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
  assert.deepEqual(approval.terms?.weights, version === 6 ? weights : undefined);
  assert.equal(validEntry(approval), true);
  assert.equal(validEntry({ ...approval, terms: { ...approval.terms, settlement: undefined } }), true);
  assert.equal(validEntry({ ...approval, terms: { ...approval.terms, settlement: { version: 1, hash: "broken" } } }), false);
  assert.equal(validEntry({ ...approval, terms: { ...approval.terms, weights: [4000, 1000, 4999, 0, 0] } }), false);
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
async function minedLaunch(gross = 4_900_000n, version: 5 | 6 = 6) {
  const factoryAbi = factoryAbis[version], vaultAbi = vaultAbis[version];
  const total = gross / 50n, protocolFee = gross / 200n, rest = total - protocolFee;
  const accumulation = rest * 4n / 10n, credit = version === 6 ? rest / 2n : 0n, creatorFee = rest - accumulation - credit;
  const shares = (gross - total) * 10n ** 12n, claimed = protocolFee + creatorFee, refund = gross < 5_000_000n ? 5_000_000n - gross : 0n;
  const { client } = fixture(() => 4_900_000n, false, version);
  const q = await client.prepareCreate(account, drafts[version]);
  const vault = q.predictedVault;
  assert.ok(vault);
  const target = toBeHex(112, 20), escrow = toBeHex(113, 20), protocol = toBeHex(114, 20);
  const avantis = toBeHex(115, 20), usdc = client.manifest.settlementToken;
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
  const allocated = [account, true, gross, total, protocolFee, accumulation, creatorFee, credit, 0n, 0n];
  const configured = log(target, allocator, "Configured", [vault, routeConfigHash, usdc, weights, avantis, ZeroAddress]);
  const charged = log(vault, vaultAbi, "FeeCharged", [account, true, gross, total, protocolFee, creatorFee, accumulation]);
  const allocation = log(vault, v6Vault, "FeeAllocated", allocated);
  const logs = [
    log(factory, factoryAbi, "PortfolioCreated", [account, vault, vault, shares, gross]),
    log(vault, erc, "Transfer", [ZeroAddress, account, shares]),
    log(vault, vaultAbi, "Deposited", [account, shares, gross, [amount]]), charged,
    ...(version === 6 ? [configured, log(first, v6Vault, "FeeAllocated", allocated), allocation,
      log(usdc, erc, "Transfer", [vault, target, credit])] : []),
    log(usdc, erc, "Transfer", [account, vault, 5_000_000n]), log(usdc, erc, "Transfer", [vault, escrow, claimed]),
    log(usdc, erc, "Transfer", [vault, account, refund]),
  ];
  const balances = new Map<string, bigint>([[account, refund], [vault, accumulation], [escrow, claimed], [target, credit]]);
  const state = { idle: [credit, 0n, 0n], stored: [...weights] as number[] };
  client.provider.getBlock = async () => testDouble(mined);
  client.provider.getTransaction = async () => testDouble(tx);
  client.provider.call = async request => {
    const to = request.to, after = request.blockTag === mined.number;
    assert.ok(after || request.blockTag === block.number);
    const abi = to === factory ? factoryAbi : to === vault ? vaultAbi : to === target ? allocator : to === escrow ? claims : erc;
    const call = abi.parseTransaction({ data: String(request.data) });
    assert.ok(call);
    const [arg] = call.args;
    if (call.name === "fees") return abi.encodeFunctionResult("fees", [2_000_000n, 3_000_000n, 4000n]);
    const values: Record<string, unknown> = {
      predictVault: vault, isVault: arg === vault, vaultOf: vault, factory, creator: account, funded: true, closed: false,
      settlementToken: usdc, executor: client.manifest.contracts.executor, constituents: [first], totalSupply: shares,
      allocator: target, feeEscrow: escrow, vault, settlement: usdc, protocolRecipient: protocol, creatorRecipient: account,
      totalOwed: claimed, owed: arg === protocol ? protocolFee : creatorFee, collateralBalance: amount, cashBalance: accumulation,
      routeConfigHash, avantis, weights: state.stored[Number(arg)], idle: state.idle[Number(arg)],
      balanceOf: to === vault ? shares : to === first ? (after ? amount : 0n)
        : after ? balances.get(arg) : arg === account ? 5_000_000n : 0n,
    };
    return abi.encodeFunctionResult(call.name, [values[call.name]]);
  };
  const own = { transactionHash: tx.hash, blockHash: mined.hash };
  client.provider.getLogs = async () => [testDouble(own)];
  const check = (events = logs, review = reviewed(q), seedBatch?: true) => checkIndexLaunchReceipt({
    reader: { provider: client.provider, manifest: client.manifest, seedBatch },
    receipt: testDouble<TransactionReceipt>({ ...tx, status: 1, logs: events }), account, predictedVault: vault, supplied: undefined, review });
  return { client, q, vault, escrow, claimed, mined, tx, log, logs, configured, charged, allocation, own, balances, state, check };
}

test("a seed run stops at a refused receipt, and an incomplete one keeps the code that its journal records", async () => {
  const { client, q, mined, tx, logs, own } = await minedLaunch(4_900_000n, 5);
  const verify = (events = logs) => verifySeedReceipt(client, testDouble<TransactionReceipt>({ ...tx, status: 1, logs: events }), seedEvidence(q), {
    parent: testDouble(block), mined: testDouble(mined), tx: testDouble(tx),
    transfers: async usdc => logs.filter(row => row.address === usdc).map(row => testDouble({ ...row, ...own })),
  });
  await verify();
  await assert.rejects(verify(logs.slice(0, -1)), (error: unknown) => {
    assert(error instanceof Error);
    assert.equal(error.message, "Strategy spend, refund or share delivery mismatch.");
    return !("code" in error);
  });
  client.provider.getLogs = async () => [];
  await assert.rejects(verify(), { code: "INCOMPLETE_RECEIPT", message: /Reconciliation required/ });
});

for (const version of versions)
test(`V${version} creation receipts verify the exact emitters, fees, refund, backing and escrow at the mined block`, async () => {
  const { client, q, vault, escrow, claimed, mined, log, logs, configured, charged, allocation, own, balances, state, check } =
    await minedLaunch(4_900_000n, version);
  const launched = await check();
  assert.equal(launched.kind === "ok" && launched.value.vault, vault);
  client.provider.getLogs = async () => [testDouble(own), testDouble({ ...own, transactionHash: keccak256("0xabab") })];
  assert.match(await answer(check()), /^INCOMPLETE_RECEIPT: Unable to isolate this vault transaction/);
  client.provider.getLogs = async () => [testDouble(own)];
  assert.match(await answer(check(logs, { ...reviewed(q), settlement: { version: 1, hash: keccak256("0xabcd") } })),
    /^REVIEW_MISMATCH: Individual child/);
  assert.match(await answer(check(logs.filter(row => row !== charged))), /^EVENT_MISSING: /);
  assert.match(await answer(check(logs.slice(0, -1))), /^DELIVERY_MISMATCH: .*refund/);
  // The total adds up, but the creator gets what the basket or the allocator should have.
  const moved = version === 6 ? [44_100n, 29_400n] : [44_101n, 29_399n];
  const combined = log(vault, vaultAbis[version], "FeeCharged", [account, true, 4_900_000n, 98_000n, 24_500n, ...moved]);
  assert.match(await answer(check(logs.map(row => row === charged ? combined : row))),
    version === 6 ? /^DELIVERY_MISMATCH: .*fee allocation/ : /^DELIVERY_MISMATCH: Vault launch fee mismatch/);
  if (version === 6) {
    assert.match(await answer(check(logs.filter(row => row !== allocation))), /^EVENT_MISSING: .*unique strategy FeeAllocated/);
    assert.match(await answer(check(logs.filter(row => row !== configured))), /^EVENT_MISSING: .*unique strategy Configured/);
    state.stored = [4000, 5000, 1000, 0, 0];
    assert.match(await answer(check()), /^DELIVERY_MISMATCH: .*fee allocation/);
    state.stored = [4000, 5000, 999, 0, 0];
    assert.equal(await answer(check()), "ALLOCATOR_MISMATCH: Vault allocator configuration mismatch.");
    state.stored = [...weights];
    state.idle = [11_025n, 14_700n, 11_025n];
    assert.match(await answer(check()), /^DELIVERY_MISMATCH: .*allocator credit/);
    state.idle = [36_750n, 0n, 0n];
  }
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

test("a page launch may cost anything up to the signed limit, while its basket, weights, fees and refund stay exact", async () => {
  // Cheaper, dearer, and past the 1% headroom that only the quote needs.
  for (const version of versions) for (const gross of [4_898_000n, 4_902_000n, 4_990_000n]) {
    const launch = await minedLaunch(gross, version);
    const launched = await launch.check();
    assert.equal(launched.kind === "ok" && launched.value.vault, launch.vault);
    const review = reviewed(launch.q);
    assert.match(await answer(launch.check(launch.logs, { ...review, assetsHash: keccak256("0xabcd") })), /^REVIEW_MISMATCH: .*differs from the reviewed quote/);
    assert.match(await answer(launch.check(launch.logs, { ...review, weights: [4000, 5000, 1000, 0, 0] })), /^REVIEW_MISMATCH: .*differs from the reviewed quote/);
    assert.match(await answer(launch.check(launch.logs.slice(0, -1))), /^DELIVERY_MISMATCH: .*refund/);
    launch.client.provider.getLogs = async () => [testDouble(launch.own), testDouble({ ...launch.own, transactionHash: keccak256("0xabab") })];
    assert.match(await answer(launch.check()), /^INCOMPLETE_RECEIPT: /);
  }
  // Seed batches hold the quoted time, so a moved cost there is a defect.
  const seeded = await minedLaunch(4_902_000n);
  assert.match(await answer(seeded.check(seeded.logs, reviewed(seeded.q), true)), /^REVIEW_MISMATCH: .*differs from the reviewed quote/);
  for (const version of versions)
    assert.match(await answer(minedLaunch(5_002_000n, version).then(launch => launch.check())), /^DELIVERY_MISMATCH: .*funding mismatch/);
});

/** A mined buy or sale of one share in an existing vault that settled at `gross`, whatever its quote said.
 * The quote is 1 USDC gross, and the signed limit leaves 1% on either side of it. A "nested" basket holds shares of
 * another vault, which charges a fee of its own. A "closing" sale is the last one. */
function minedTrade(kind: "deposit" | "redeem", gross: bigint, version: 5 | 6 = 6, shape: "leaf" | "nested" | "closing" = "leaf") {
  const { client } = fixture(() => assert.fail("Unexpected basket simulation"), false, version), { manifest } = client;
  assert(manifest.executionVersion !== 2);
  const vaultAbi = vaultAbis[version], deposit = kind === "deposit", closing = shape === "closing";
  const principal = 1_000n, sign = deposit ? 1n : -1n, usdc = manifest.settlementToken, protocol = asAddress(toBeHex(119, 20));
  const mined = { number: 60, hash: keccak256("0x60") }, hash = keccak256("0x61");
  const erc = new Interface([...INDEX_ERC20_ABI, "event Transfer(address indexed from,address indexed to,uint256 amount)"]);
  const log = (address: string, abi: Interface, name: string, args: unknown[]) => ({ address, ...abi.encodeEventLog(name, args) });
  const charge = (value: bigint) => {
    const rate = deposit ? 2_000_000n : 3_000_000n;
    return version === 6 ? strategyFeeQuote(value, rate, [...weights], closing) : vaultFeeQuote(value, rate, closing ? 0n : 4000n);
  };
  /** One vault's part of the trade: who paid it, what it holds and what it settled. */
  const settle = (first: number, holder: string, asset: string, shares: bigint, amount: bigint, gross: bigint, limit: bigint) => {
    const [vault, target, escrow] = [0, 1, 2].map(i => asAddress(toBeHex(first + i, 20)));
    const fee = charge(gross), net = gross - fee.total, claimed = fee.protocol + fee.creator, credit = fee.strategy?.avantis ?? 0n;
    const charged = log(vault, vaultAbi, "FeeCharged", [holder, deposit, gross, fee.total, fee.protocol, fee.creator, fee.accumulation]);
    const logs = [
      log(vault, vaultAbi, deposit ? "Deposited" : "Redeemed", [holder, shares, deposit ? gross : net, [amount]]), charged,
      ...(version === 6 ? [log(vault, v6Vault, "FeeAllocated", [holder, deposit, gross, fee.total, fee.protocol, fee.accumulation,
        fee.creator, credit, 0n, 0n]), log(usdc, erc, "Transfer", [vault, target, credit])] : []),
      log(vault, erc, "Transfer", deposit ? [ZeroAddress, holder, shares] : [holder, ZeroAddress, shares]),
      log(usdc, erc, "Transfer", [vault, escrow, claimed]),
      ...(deposit ? [log(usdc, erc, "Transfer", [holder, vault, limit])] : []),
      log(usdc, erc, "Transfer", [vault, holder, deposit ? (gross < limit ? limit - gross : 0n) : net]),
    ];
    const cash = fee.accumulation + sign * principal;
    return { vault, target, escrow, asset, shares, amount, fee, claimed, credit, cash, charged, logs };
  };
  const quoted = charge(1_000_000n), limit = deposit ? 1_010_000n : (1_000_000n - quoted.total) * 99n / 100n;
  const nested = shape === "nested", leaf = asAddress(toBeHex(130, 20));
  const parent = settle(120, account, nested ? leaf : first, 10n ** 18n, 700n, gross, limit);
  const children = nested ? [settle(130, parent.vault, first, parent.amount, 300n, 500_000n, 500_100n)] : [];
  const positions = [parent, ...children], { vault, shares, amount, fee } = parent;
  const logs = [...children, parent].flatMap(position => position.logs);
  const changes = new Map<string, bigint>([[account, deposit ? -gross : gross - fee.total],
    ...positions.flatMap(({ vault, escrow, target, cash, claimed, credit }): [string, bigint][] =>
      [[vault, cash], [escrow, claimed], [target, credit]])]);
  const abis = [vaultAbi, factoryAbis[version], ...(version === 6 ? [allocator] : []), erc, new Interface([
    "function vault() view returns(address)", "function settlement() view returns(address)",
    "function creatorRecipient() view returns(address)", "function owed(address,address) view returns(uint256)",
    "function totalOwed() view returns(uint256)"])];
  client.provider.call = async request => {
    const to = String(request.to), data = String(request.data), after = Number(request.blockTag) === mined.number;
    const abi = abis.find(candidate => candidate.getFunction(data.slice(0, 10)));
    const call = abi?.parseTransaction({ data }); assert(abi && call);
    const position = positions.find(({ vault, target, escrow }) => [vault, target, escrow].includes(asAddress(to))) ?? parent;
    const { fee } = position;
    const arg = call.args.length ? call.args[0] : undefined, moved = (change: bigint) => 10_000_000n + (after ? change : 0n);
    const held = positions.find(({ vault, asset }) => vault === arg && asset === to);
    if (call.name === "fees") return abi.encodeFunctionResult("fees", [2_000_000n, 3_000_000n, 4000n]);
    const values: Record<string, unknown> = {
      isVault: positions.some(({ vault }) => vault === arg), vaultOf: arg, factory, creator: account, funded: true,
      closed: closing && after, settlementToken: usdc, executor: manifest.contracts.executor, constituents: [position.asset],
      totalSupply: closing ? (after ? 0n : shares) : 9n * 10n ** 18n + (after ? sign * position.shares : 0n),
      allocator: position.target, feeEscrow: position.escrow, vault: position.vault, settlement: usdc,
      protocolRecipient: protocol, creatorRecipient: account,
      totalOwed: moved(position.claimed), owed: moved(arg === protocol ? fee.protocol : fee.creator),
      collateralBalance: moved(sign * position.amount), cashBalance: moved(position.cash), previewCash: principal,
      routeConfigHash, weights: weights[Number(arg)], idle: moved(Number(arg) === 0 ? position.credit : 0n),
      balanceOf: held ? moved(sign * held.amount) : to === position.vault ? 5n * 10n ** 18n + (after ? sign * position.shares : 0n)
        : moved(changes.get(arg) ?? 0n),
    };
    return abi.encodeFunctionResult(call.name, [values[call.name]]);
  };
  client.provider.getLogs = async () => [testDouble({ transactionHash: hash, blockHash: mined.hash })];
  const review: StrategyReview = {
    kind, target: vault, maxUsdc: deposit ? limit : 0n, ...(version === 6 && { weights: [...weights] }), gross: 1_000_000n, shares,
    childTotal: children.reduce((sum, position) => sum + position.fee.total, 0n),
    feesHash: hashValue(quoted), assetsHash: hashValue([[parent.asset.toLowerCase()], [amount]]),
    quoteBlock: block, settlement: { version: 1, hash: hashValue([principal, children.map(position =>
      childCommitment({ vault: position.vault, shares: position.shares, cash: principal, fees: position.fee, assets: [asAddress(position.asset)], amounts: [position.amount] }))]) },
  };
  const receipt = (events = logs) => testDouble<TransactionReceipt>({ hash, from: account, to: vault, blockNumber: mined.number,
    blockHash: mined.hash, status: 1, logs: events });
  const check = (terms = review, events = logs, bought = shares) => checkStrategyFill({context: { provider: client.provider, manifest, receipt: receipt(events) }, address: vault, holder: account, shares: bought, purchase: { kind, limit }, review: terms });
  return { client, review, logs, log, hash, mined, fee, shares, limit, vault, changes, children, charged: parent.charged, receipt, check };
}

test("a buy or sale may settle anywhere inside the signed limit, while its shares, basket, fees and delivery stay exact", async () => {
  for (const version of versions) for (const kind of ["deposit", "redeem"] as const) {
    for (const gross of [1_000_000n, 998_000n, 1_004_000n]) {
      const trade = minedTrade(kind, gross, version);
      const settled = await trade.check();
      assert.equal(settled.kind === "ok" && settled.value.total, trade.fee.total);
      assert.match(await answer(trade.check({ ...trade.review, assetsHash: keccak256("0xabcd") })), /^REVIEW_MISMATCH: .*differs from the reviewed quote/);
      assert.match(await answer(trade.check({ ...trade.review, weights: [4000, 5000, 1000, 0, 0] })), /^REVIEW_MISMATCH: .*differs from the reviewed quote/);
      assert.match(await answer(trade.check(trade.review, trade.logs, trade.shares + 1n)), /^REGISTRATION_MISMATCH: .*delivery mismatch/);
      assert.match(await answer(trade.check(trade.review, trade.logs.slice(0, -1))), /^DELIVERY_MISMATCH: .*share delivery mismatch/);
      trade.changes.set(account, 0n);
      assert.match(await answer(trade.check()), /^DELIVERY_MISMATCH: .*do not match the receipt/);
      const mixed = minedTrade(kind, gross, version);
      mixed.client.provider.getLogs = async () => [testDouble({ transactionHash: keccak256("0xabab"), blockHash: mixed.mined.hash })];
      assert.match(await answer(mixed.check()), /^INCOMPLETE_RECEIPT: /);
    }
    // One step past the limit: dearer than the buyer allowed, or less than the seller accepted.
    assert.match(await answer(minedTrade(kind, kind === "deposit" ? 1_012_000n : 988_000n, version).check()), /^DELIVERY_MISMATCH: .*spend, refund or share delivery mismatch/);
  }
  // The same price still has to match every quoted term.
  for (const version of versions) {
    const exact = minedTrade("deposit", 1_000_000n, version);
    assert.match(await answer(exact.check({ ...exact.review, feesHash: keccak256("0xabcd") })), /^REVIEW_MISMATCH: .*differs from the reviewed quote/);
    assert.match(await answer(exact.check({ ...exact.review, settlement: { version: 1, hash: keccak256("0xabcd") } })), /^REVIEW_MISMATCH: Individual child/);
  }
});

test("a nested trade counts the fee event of the parent and of its child, each at its own vault", async () => {
  for (const version of versions) for (const kind of ["deposit", "redeem"] as const) {
    const trade = minedTrade(kind, 1_000_000n, version, "nested"), [leaf] = trade.children;
    assert.equal(await answer(trade.check()), "accepted");
    assert.match(await answer(trade.check(trade.review, trade.logs.filter(row => row !== leaf.charged))), /^EVENT_MISSING: .*FeeCharged/);
    // The child's fee still adds up, but one unit of its basket went to the creator.
    const { fee } = leaf;
    const moved = trade.log(leaf.vault, vaultAbis[version], "FeeCharged", [trade.vault, kind === "deposit", fee.gross, fee.total,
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
  for (const version of versions) {
    const trade = minedTrade("redeem", 1_000_000n, version, "closing"), { fee } = trade;
    assert.equal(fee.accumulation, 0n);
    assert.equal(await answer(trade.check()), "accepted");
    const kept = trade.log(trade.vault, vaultAbis[version], "FeeCharged", [account, false, fee.gross, fee.total, fee.protocol,
      fee.creator - 1n, 1n]);
    assert.match(await answer(trade.check(trade.review, trade.logs.map(row => row === trade.charged ? kept : row))),
      /^DELIVERY_MISMATCH: .*fee allocation/);
  }
});

test("a mined V5 trade must match its reviewed terms, and one that was saved without them keeps the checks it had", async () => {
  for (const kind of ["deposit", "redeem"] as const) {
    const trade = minedTrade(kind, 1_004_000n, 5), { client, review, mined, hash } = trade;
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
  const { client, calls, costs } = fixture(() => assert.fail("Unexpected basket simulation"), false, 6, SeedClient);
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
  await assert.rejects(client.reviewSeed(changed, signer), /unmodified local strategy quote/);
});

test("direct seeding stops before signing on a reorg or an outstanding wallet transaction", async () => {
  const stale = fixture(() => 4_900_000n, true, 6, SeedClient);
  stale.client.cost = async (_token, _route, amount) => {
    stale.client.provider.getBlock = async () => testDouble({ ...block, hash: keccak256("0xff") });
    return amount;
  };
  await assert.rejects(stale.client.prepareCreate(account, draft), /changed|reorg|replaced/i);
  const { client } = fixture(() => 4_900_000n, false, 6, SeedClient);
  assert(client instanceof SeedClient);
  const quote = await client.prepareCreate(account, draft);
  const signer = testDouble<JsonRpcSigner>({
    provider: client.provider, getNonce: async (tag?: string) => tag === "pending" ? 2 : 1,
    sendUncheckedTransaction: () => assert.fail("Busy wallet reached signer"),
  });
  await assert.rejects(client.reviewSeed(quote, signer), /requires reconciliation/);
});

test("funded resizing leaves room for rounding without loosening the cap", async () => {
  const { client, calls } = fixture(() => assert.fail("Unexpected basket simulation"), false, 6, SeedClient);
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
  const [after] = v6Factory.decodeFunctionData("createPortfolio", quote.data);
  assert.equal(after.maxQuote, 5_000_000n);
  assert(after.amounts[0] * 10_000n <= amounts[0] * 9_999n);
  assert.equal(after.amounts[0], after.amounts[1]);
  assert.equal(after.amounts[0], amounts[2]);
});

test("funded review returns the simulated call and gas bound without sending a transaction", async () => {
  const { client } = strategyInput();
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
    return v6Factory.encodeFunctionResult("createPortfolio", [simulated]);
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
