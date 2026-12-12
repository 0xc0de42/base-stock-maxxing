import assert from "node:assert/strict";
import test from "node:test";
import { Interface, ZeroAddress, keccak256, toBeHex, type JsonRpcProvider, type Signer, type TransactionReceipt } from "ethers";
import { testDouble } from "../../helpers/test-double.cts";
import { FEE_VAULT_ABI, FEE_VAULT_FACTORY_ABI, STRATEGY_VAULT_ABI, STRATEGY_FACTORY_ABI,
  ALLOCATOR_ABI, INDEX_ERC20_ABI } from "../../../frontend/src/fusion/index/abi.ts";
import { IndexClient, quoteFingerprint, strategyCreationMatches } from "../../../frontend/src/fusion/index/client.ts";
import { checkStrategyLiquidity } from "../../../frontend/src/fusion/index/strategyLiquidity.ts";
import { asAddress } from "../../../frontend/src/fusion/live/units.ts";
import { vaultFeeInput, VAULT_FEE_DEFAULTS } from "../../../frontend/src/fusion/index/vaultFees.ts";
import { checkIndexLaunchReceipt } from "../../../frontend/src/fusion/live/indexReceipt.ts";
import { checkIndexBasketEligibility } from "../../../frontend/src/fusion/index/basketEligibility.ts";
import { runIndexQuickBuy } from "../../../frontend/src/fusion/index/quickBuy.ts";
import { journalScope, readEntries } from "../../../frontend/src/fusion/live/journal.ts";
import { strategyReview } from "../../../frontend/src/fusion/live/strategyReview.ts";
import type { IndexCreateInput } from "../../../frontend/src/fusion/index/types.ts";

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
function fixture(debit: (attempt: number) => bigint, reorgAfterPreview = false, version: 5 | 6 = 5) {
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
            const total = (call.args[0] + 49n) / 50n;
            return child.encodeFunctionResult(call.name, [[total, total / 4n, 0n, total - total / 4n]]);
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
  const client = new IndexClient({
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
    holdings: [{ token: await client.token(first, block), amount: 1n, route: { kind: "aerodrome", pool: first } }],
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
      route: { kind: "aerodrome", pool: first },
      ratio: address === first ? { numerator: units, denominator: 2_425_500n } : { numerator: 1n, denominator: 1n },
    });
    await assert.rejects(client.prepareCreate(account, { ...input, picks: [
      { address: first, weight: "50" }, { address: second, weight: "50" },
    ] }), { code });
    assert.equal(calls.length, 1);
  }
});

test("the reviewed net mix settles only accumulation and creator claims after protocol fees", async () => {
  for (const [feeMix, accumulation, creator] of [
    [VAULT_FEE_DEFAULTS.feeMix, 51_450n, 22_050n],
    [[{ id: "creator", bps: 10_000 }], 0n, 73_500n],
    [[{ id: "acc", bps: 10_000 }], 73_500n, 0n],
    [[{ id: "acc", bps: 6_000 }, { id: "creator", bps: 1_000 }, { id: "avantis", bps: 3_000 }], 44_100n, 29_400n],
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
const weights = [4000, 1000, 2000, 1500, 1500] as const;
const terms = { depositPercent: "2", withdrawalPercent: "3", accumulationPercent: "40", weights };
const draft = { ...input, draftId: "review", fees: terms };
const strategyInput = () => fixture(() => 4_900_000n, false, 6);

test("V6 rejects shared parent and leaf liquidity on launch, buy, sale and pre-approval recheck", async () => {
  const { client, calls } = strategyInput();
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
    const abi = tx.to === target || tx.to === parentTarget ? allocator : v6Vault;
    const request = abi.parseTransaction({ data: String(tx.data) });
    assert.ok(request);
    const result = (value: unknown) => abi.encodeFunctionResult(request.name, [value]);
    switch (request.name) {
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
          return abi.encodeFunctionResult(request.name, [[98_000n, 24_500n, 7350n, 29_400n], [14_700n, 11_025n, 11_025n]]);
        }
        assert.equal(request.args[0], 2_449_950n);
        return abi.encodeFunctionResult(request.name, [[48_999n, 12_249n, 3675n, 14_700n], [7350n, 5512n, 5513n]]);
      default: assert.fail(request.name);
    }
  };
  const conflict = { code: "SHARED_LIQUIDITY" };
  await assert.rejects(client.prepareCreate(account, { ...draft, picks }), conflict);
  await assert.rejects(client.prepareDeposit(account, parent, "5", "1"), conflict);
  await assert.rejects(client.prepareRedeem(account, parent, "0.5", "1"), conflict);
  assert.equal(calls.length, 0);
  leafAsset = underlying;
  const quote = await client.prepareCreate(account, { ...draft, picks });
  assert.equal(quote.nestedFees?.childTotal, 48_999n);
  const buy = await client.prepareDeposit(account, parent, "5", "1");
  const sale = await client.prepareRedeem(account, parent, "0.5", "1");
  assert.equal(buy.nestedFees?.childTotal, 48_999n);
  assert.equal(sale.nestedFees?.childTotal, 48_999n);
  assert.equal(calls.length, 1);
  leafAsset = stock;
  const signer = testDouble<Signer>({ getAddress: async () => account, provider: client.provider });
  await assert.rejects(client.execute(quote, signer), conflict);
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
  assert.equal(checkStrategyLiquidity([v3, bridge], [], "create").kind, "ok");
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
    accumulation: 29_400n, strategy: { weights, avantis: 14_700n, llp: 11_025n, hlp: 11_025n } });
  assert.equal(strategyCreationMatches(quote, terms), true);
  assert.equal(strategyCreationMatches(quote, { ...terms, depositPercent: "3" }), false);
  assert.equal(strategyCreationMatches(quote, { ...terms, withdrawalPercent: "2" }), false);
  assert.equal(strategyCreationMatches(quote, { ...terms, accumulationPercent: "39" }), false);
  assert.equal(strategyCreationMatches(quote, { ...terms, weights: [4000, 2000, 1000, 1500, 1500] }), false);
  const signer = testDouble<Signer>({ getAddress: async () => account, provider: client.provider });
  for (const data of ["0x01", quote.data + "00", v6Factory.encodeFunctionData("createPortfolio", [
    { ...config.toObject(), fees: { ...config.fees.toObject(), withdrawalRate: 4_000_000n } }, weights,
  ])]) {
    const changed = { ...quote, data };
    changed.fingerprint = quoteFingerprint(changed);
    assert.equal(strategyCreationMatches(changed, terms), false);
    await assert.rejects(client.execute(changed, signer));
  }
  assert.equal((await client.prepareCreate(account, draft)).intentId, quote.intentId);
  const other = await client.prepareCreate(account, { ...draft, fees: { ...terms, weights: [4000, 2000, 1000, 1500, 1500] } });
  assert.notEqual(other.intentId, quote.intentId);
  assert.notEqual(other.fingerprint, quote.fingerprint);
  const swapped = { ...quote, data: v6Factory.encodeFunctionData("createPortfolio", [config, other.fees?.strategy?.weights]) };
  await assert.rejects(client.execute(swapped, signer), /Quote changed/);
  swapped.fingerprint = quoteFingerprint(swapped);
  assert.equal(strategyCreationMatches(swapped, terms), false);
  await assert.rejects(client.execute(swapped, signer), /differs from the reviewed creation/);
  assert.equal(client.manifest.executionVersion, 6);
  const otherFork = { ...client.manifest, routeConfigHash: keccak256("0xabcd") };
  assert.notEqual(quote.binding.scope, await journalScope({ manifest: otherFork, provider: client.provider }, account));
  await assert.rejects(new IndexClient(otherFork, client.provider).execute(quote, signer), /Quote changed/);
  assert.equal((await readEntries(client.provider, await journalScope(client, account))).length, 0);
});

test("V6 never signs a resized purchase or substitutes a default split, and V5 rejects strategy weights", async () => {
  const { client, calls } = fixture(attempt => attempt === 1 ? 4_950_496n : attempt === 2 ? 4_950_495n : 4_900_000n, false, 6);
  await assert.rejects(client.prepareCreate(account, input), { code: "INVALID_VAULT_FEES" });
  await assert.rejects(client.prepareCreate(account, { ...draft, fees: { ...terms, accumulationPercent: "39" } }), { code: "INVALID_VAULT_FEES" });
  await assert.rejects(client.prepareCreate(account, { ...draft, fees: { ...terms, weights: [4000, 1000, 2000, 1500, 1499] } }),
    { code: "INVALID_VAULT_FEES" });
  await assert.rejects(fixture(() => 0n).client.prepareCreate(account, draft), { code: "INVALID_VAULT_FEES" });
  assert.equal(calls.length, 0);
  const q = await client.prepareCreate(account, draft);
  assert.equal(q.data, calls[1]);
  assert.equal(q.fees?.gross, 4_950_495n);
  const signer = testDouble<Signer>({ getAddress: async () => account, provider: client.provider });
  await assert.rejects(client.execute(q, signer), /Quote changed/);
  assert.equal(calls.length, 3);
  assert.equal(calls[2], q.data);
  await assert.rejects(runIndexQuickBuy(client, { account, token: first, amount: "5", slippage: "1" },
    async () => assert.fail("unexpected wallet request"), () => {}, () => true), /review its fees/);
});

test("V6 picker probes use a complete two-argument simulation without selecting any strategy route", async () => {
  const { client, calls } = strategyInput();
  const eligibility = await checkIndexBasketEligibility(client, block, first, 1, new AbortController().signal);
  assert.equal(eligibility.status, "available");
  const [config, split] = v6Factory.decodeFunctionData("createPortfolio", calls[0]);
  assert.equal(config.assets[0], first);
  assert.deepEqual(Array.from(split), [7000n, 3000n, 0n, 0n, 0n]);
});

test("V6 buys, partial sales and final exits check previewAllocation at the quote block", async () => {
  const { client } = strategyInput();
  const vault = toBeHex(104, 20), target = toBeHex(107, 20);
  const supply = 10n ** 18n;
  const directions: boolean[] = [];
  client.proceeds = async (_asset, _route, amount) => amount;
  let wrong = false;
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
      case "allocator": return result(target);
      case "vault": return result(vault);
      case "settlement": return result(client.manifest.settlementToken);
      case "routeConfigHash": return result(routeConfigHash);
      case "weights": return result(weights[Number(call.args[0])]);
      case "previewRedeem": return result([4_900_000n]);
      case "previewDeposit": return result([4_802_000n]);
      case "previewCash": return result(0n);
      case "fees": return abi.encodeFunctionResult(call.name, [2_000_000n, 2_000_000n, 4000n]);
      case "previewAllocation": {
        const [gross, deposit, shares] = call.args;
        assert.equal(gross, 4_900_000n);
        directions.push(deposit);
        const closing = !deposit && shares === supply;
        return abi.encodeFunctionResult(call.name, [
          [98_000n, 24_500n, closing ? 36_750n : 7_350n, closing ? 0n : 29_400n],
          wrong ? [11_025n, 14_700n, 11_025n] : [14_700n, 11_025n, 11_025n],
        ]);
      }
      default: assert.fail(call.name);
    }
  };
  const buy = await client.prepareDeposit(account, vault, "5", "1");
  const sale = await client.prepareRedeem(account, vault, "0.4", "1");
  const close = await client.prepareRedeem(account, vault, "1", "1");
  assert.deepEqual(directions, [true, false, false]);
  assert.equal(buy.fees?.creator, 7_350n);
  assert.equal(sale.estimatedUsdc, 4_802_000n);
  assert.equal(close.fees?.creator, 36_750n);
  assert.equal(close.fees?.accumulation, 0n);
  assert.deepEqual(close.fees?.strategy, sale.fees?.strategy);
  wrong = true;
  await assert.rejects(client.prepareDeposit(account, vault, "5", "1"), /fee preview differs/);
});

test("a rejected V6 prompt releases the review and a lost approval response blocks every subsequent write", async () => {
  const { client } = strategyInput();
  const q = await client.prepareCreate(account, draft);
  const scope = await journalScope(client, account);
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
  await assert.rejects(client.execute(q, signer), /rejected/);
  assert.equal((await readEntries(client.provider, scope)).length, 0);
  await assert.rejects(client.execute(q, signer), /outcome unknown/);
  const [approval] = await readEntries(client.provider, scope);
  assert.deepEqual(approval.strategy, strategyReview(q));
  assert.equal(approval.status, "unknown");
  assert.equal(approval.nonceHint, 3);
  await assert.rejects(client.execute(q, signer), /previous wallet operation/);
  assert.equal(sends, 2);
});

test("V6 creation receipts verify the exact emitters, refund, backing, escrow and allocator credits at the mined block", async () => {
  const { client } = strategyInput();
  const q = await client.prepareCreate(account, draft);
  const vault = q.predictedVault;
  assert.ok(vault);
  const target = toBeHex(112, 20), escrow = toBeHex(113, 20), protocol = toBeHex(114, 20);
  const avantis = toBeHex(115, 20), dispatcher = toBeHex(116, 20), usdc = client.manifest.settlementToken;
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
  const allocated = [account, true, 4_900_000n, 98_000n, 24_500n, 29_400n, 7_350n, 14_700n, 11_025n, 11_025n];
  const logs = [
    log(factory, v6Factory, "PortfolioCreated", [account, vault, vault, q.shares, 4_900_000n]),
    log(target, allocator, "Configured", [vault, routeConfigHash, usdc, weights, avantis, dispatcher]),
    log(vault, erc, "Transfer", [ZeroAddress, account, q.shares]),
    log(vault, v6Vault, "Deposited", [account, q.shares, 4_900_000n, [amount]]),
    log(vault, v6Vault, "FeeCharged", [account, true, 4_900_000n, 98_000n, 24_500n, 7_350n, 29_400n]),
    log(first, v6Vault, "FeeAllocated", allocated), log(vault, v6Vault, "FeeAllocated", allocated),
    log(usdc, erc, "Transfer", [account, vault, 5_000_000n]), log(usdc, erc, "Transfer", [vault, escrow, 31_850n]),
    log(usdc, erc, "Transfer", [vault, target, 36_750n]), log(usdc, erc, "Transfer", [vault, account, 100_000n]),
  ];
  const balances = new Map<string, bigint>([[account, 100_000n], [vault, 29_400n], [escrow, 31_850n], [target, 36_750n]]);
  let idle = [14_700n, 11_025n, 11_025n];
  let stored = [...weights];
  client.provider.getBlock = async () => testDouble(mined);
  client.provider.getTransaction = async () => testDouble(tx);
  client.provider.call = async request => {
    const to = request.to, after = request.blockTag === mined.number;
    assert.ok(after || request.blockTag === block.number);
    const abi = to === factory ? v6Factory : to === vault ? v6Vault : to === target ? allocator : to === escrow ? claims : erc;
    const call = abi.parseTransaction({ data: String(request.data) });
    assert.ok(call);
    const [arg] = call.args;
    if (call.name === "fees") return abi.encodeFunctionResult("fees", [2_000_000n, 3_000_000n, 4000n]);
    const values: Record<string, unknown> = {
      predictVault: vault, isVault: arg === vault, vaultOf: vault, factory, creator: account, funded: true, closed: false,
      settlementToken: usdc, executor: client.manifest.contracts.executor, constituents: [first], totalSupply: q.shares,
      allocator: target, feeEscrow: escrow, vault, settlement: usdc, protocolRecipient: protocol, creatorRecipient: account,
      totalOwed: 31_850n, owed: arg === protocol ? 24_500n : 7_350n, collateralBalance: amount, cashBalance: 29_400n,
      routeConfigHash, avantis, dispatcher, weights: stored[Number(arg)], idle: idle[Number(arg)],
      balanceOf: to === vault ? q.shares : to === first ? (after ? amount : 0n)
        : after ? balances.get(arg) : arg === account ? 5_000_000n : 0n,
    };
    return abi.encodeFunctionResult(call.name, [values[call.name]]);
  };
  const check = (events = logs) => checkIndexLaunchReceipt(client,
    testDouble<TransactionReceipt>({ ...tx, status: 1, logs: events }), account, vault, undefined, strategyReview(q));
  assert.equal((await check()).vault, vault);
  await assert.rejects(check(logs.filter(row => row !== logs[6])), /unique strategy FeeAllocated/);
  await assert.rejects(check(logs.filter(row => row !== logs[1])), /unique strategy Configured/);
  await assert.rejects(check(logs.slice(0, -1)), /refund/);
  const combined = log(vault, v6Vault, "FeeCharged", [account, true, 4_900_000n, 98_000n, 24_500n, 44_100n, 29_400n]);
  await assert.rejects(check(logs.map(row => row === logs[4] ? combined : row)), /fee allocation/);
  stored = [4000, 2000, 1000, 1500, 1500];
  await assert.rejects(check(), /fee allocation/);
  stored = [...weights];
  idle = [11_025n, 14_700n, 11_025n];
  await assert.rejects(check(), /allocator credit/);
  idle = [14_700n, 11_025n, 11_025n];
  balances.set(escrow, 31_849n);
  await assert.rejects(check(), /escrow funding/);
  balances.set(escrow, 31_850n);
  client.provider.getBlock = async () => testDouble({ ...mined, hash: block.hash });
  await assert.rejects(check(), /receipt block changed/);
});
