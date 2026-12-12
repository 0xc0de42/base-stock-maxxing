import assert from "node:assert/strict";
import test from "node:test";
import { Interface, ZeroAddress, keccak256, toBeHex, type JsonRpcProvider } from "ethers";
import { testDouble } from "../../helpers/test-double.cts";
import { FEE_VAULT_ABI, FEE_VAULT_FACTORY_ABI } from "../../../frontend/src/fusion/index/abi.ts";
import { IndexClient, quoteFingerprint } from "../../../frontend/src/fusion/index/client.ts";
import { vaultFeeInput, VAULT_FEE_DEFAULTS } from "../../../frontend/src/fusion/index/vaultFees.ts";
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

function fixture(debit: (attempt: number) => bigint, reorgAfterPreview = false) {
  const calls: string[] = [];
  const costs: bigint[] = [];
  const provider = testDouble<JsonRpcProvider>({
    getBlock: async () => reorgAfterPreview && calls.length ? { ...block, hash: keccak256("0xff") } : block,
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
    schemaVersion: 1, chainId: 31337, issuanceModel: "clanker-vault", executionVersion: 5,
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
