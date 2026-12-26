import assert from "node:assert/strict";
import test from "node:test";
import { Interface, toBeHex, ZeroAddress, type JsonRpcProvider } from "ethers";
import { BASKET_WETH, V3_BASKET_QUOTER_ABI } from "../../../packages/fusion-read/src/routeQuotes.ts";
import { VAULT_EXECUTION_ABI } from "../../../packages/fusion-read/src/vaultRoutes.ts";
import { FEE_VAULT_ABI, INDEX_ERC20_ABI, INDEX_FACTORY_ABI } from "../../../frontend/src/fusion/index/abi.ts";
import { checkIndexBasketEligibility } from "../../../frontend/src/fusion/index/basketEligibility.ts";
import { IndexClient, parseSlippage } from "../../../frontend/src/fusion/index/client.ts";
import { DEFAULT_VAULT_FEES, vaultFeeConfig } from "../../../frontend/src/fusion/index/feePolicy.ts";
import { runIndexQuickBuy } from "../../../frontend/src/fusion/index/quickBuy.ts";
import type { IndexCreateInput, IndexDeployment, IndexMarket, IndexQuote } from "../../../frontend/src/fusion/index/types.ts";
import { VAULT_FIRST_PURCHASE, VAULT_FIRST_PURCHASE_RAW } from "../../../frontend/src/fusion/index/vaultFees.ts";
import { checkQuickBuyTerms } from "../../../frontend/src/fusion/live/quickBuyTerms.ts";
import { asAddress, parseTokenAmount } from "../../../frontend/src/fusion/live/units.ts";
import { testDouble } from "../../helpers/test-double.cts";

const account = asAddress(toBeHex(1, 20)), vault = asAddress(toBeHex(2, 20)), asset = asAddress(toBeHex(3, 20));
const refused = (code: string, message: string) => ({ kind: "error", error: { code, message } });
const notDecimal = "Enter a nonnegative decimal amount";
const slippageRange = "Slippage must be between 0.01% and 10%.";
const feeRange = "Fees must be 1–10% and accumulation must be 0–100%.";

test("a typed amount becomes raw units, or says why it was refused", () => {
  assert.deepEqual(parseTokenAmount(" 12.5 ", 6), { kind: "ok", value: 12_500_000n });
  assert.deepEqual(parseTokenAmount("0", 6), { kind: "ok", value: 0n });
  for (const text of ["", "-1", "1e2", "1.", ".5", "1,000", "0x10"])
    assert.deepEqual(parseTokenAmount(text, 6), refused("INVALID_AMOUNT", notDecimal), text);
  assert.deepEqual(parseTokenAmount("0.0000001", 6),
    refused("TOO_MANY_DECIMALS", "This token supports at most 6 decimal places"));
  assert.deepEqual(parseTokenAmount("1", 19), refused("UNSUPPORTED_DECIMALS", "Unsupported token decimals"));
  assert.deepEqual(parseTokenAmount(String(1n << 256n), 0),
    refused("AMOUNT_OUT_OF_RANGE", "amount must be a nonnegative raw-unit bigint"));
});

test("a quick buy needs a positive USDC amount and at most 20% slippage", () => {
  assert.deepEqual(checkQuickBuyTerms({ amount: "10", slippage: "20" }), { kind: "ok", value: undefined });
  for (const [amount, slippage, code, message] of [
    ["", "1", "INVALID_AMOUNT", notDecimal],
    ["0", "1", "AMOUNT_OUT_OF_RANGE", "USDC amount must be a positive raw-unit bigint"],
    ["10", "x", "INVALID_AMOUNT", notDecimal],
    ["10", "20.01", "SLIPPAGE_TOO_HIGH", "Slippage must be 20% or less."],
  ])
    assert.deepEqual(checkQuickBuyTerms({ amount, slippage }), refused(code, message));
});

test("vault fees are refused outside the contract's limits, and the fixed terms match their text", () => {
  const fees = { depositPercent: "2", withdrawalPercent: "3", accumulationPercent: "40" };
  assert.deepEqual(vaultFeeConfig(fees),
    { kind: "ok", value: { depositRate: 2_000_000n, withdrawalRate: 3_000_000n, accumulationBps: 4_000n } });
  for (const change of [{ depositPercent: "0.99" }, { withdrawalPercent: "10.01" }, { accumulationPercent: "100.01" }])
    assert.deepEqual(vaultFeeConfig({ ...fees, ...change }), refused("FEES_OUT_OF_RANGE", feeRange));
  for (const field of ["depositPercent", "withdrawalPercent", "accumulationPercent"])
    assert.deepEqual(vaultFeeConfig({ ...fees, [field]: "two" }), refused("INVALID_AMOUNT", notDecimal), field);
  for (const invalid of [{ ...fees, extra: "10" }, { ...fees, depositPercent: undefined }, { ...fees, withdrawalPercent: 0 }])
    assert.deepEqual(vaultFeeConfig(testDouble<typeof fees>(invalid)),
      refused("INVALID_VAULT_FEES", "The reviewed fee weights do not match this deployment."));
  assert.deepEqual(vaultFeeConfig(), { kind: "ok", value: DEFAULT_VAULT_FEES });
  assert.deepEqual(parseTokenAmount(VAULT_FIRST_PURCHASE.budgetUsdc, 6), { kind: "ok", value: VAULT_FIRST_PURCHASE_RAW.budget });
  assert.deepEqual(parseSlippage(VAULT_FIRST_PURCHASE.slippagePercent), { kind: "ok", value: VAULT_FIRST_PURCHASE_RAW.slippageBps });
});

test("a refused input stops every quote with its message, before a call is prepared", async () => {
  const unused = async () => assert.fail("The chain must not be read for a refused input");
  const provider = testDouble<JsonRpcProvider>({ getBlock: unused, getNetwork: unused, call: unused });
  const client = new IndexClient({
    schemaVersion: 1, chainId: 31337, issuanceModel: "clanker-vault", executionVersion: 5, routePolicyVersion: 1,
    preview: toBeHex(4, 20), deploymentBlock: 1, settlementToken: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    contracts: { factory: toBeHex(5, 20), implementation: toBeHex(6, 20), executor: toBeHex(7, 20) },
  }, provider);
  const input: IndexCreateInput = {
    name: "Test", symbol: "TST", description: "", ...VAULT_FIRST_PURCHASE, picks: [{ address: asset, weight: "100" }],
  };
  const fees = { depositPercent: "11", withdrawalPercent: "2", accumulationPercent: "70" };
  const refusals: Array<[Partial<IndexCreateInput>, string]> = [
    [{ picks: [] }, "Choose one to ten basket assets."],
    [{ picks: [{ address: asset, weight: "99" }] }, "Positive basket weights must total 100%."],
    [{ picks: [{ address: "0x12", weight: "100" }] }, "invalid address"],
    [{ budgetUsdc: "five" }, notDecimal],
    [{ slippagePercent: "0" }, slippageRange],
    [{ fees }, feeRange],
  ];
  for (const [change, message] of refusals)
    await assert.rejects(client.prepareCreate(account, { ...input, ...change }), { message });

  client.market = async () => testDouble<IndexMarket>({
    closed: false, supply: 10n ** 18n, backingUsdc: 1_000_000n, userShares: 10n ** 18n,
    block: { number: 1, hash: toBeHex(1, 32), timestamp: 1 },
  });
  await assert.rejects(client.prepareDeposit(account, vault, "1e2", "1"), { message: notDecimal });
  await assert.rejects(client.prepareDeposit(account, vault, "5", "11"), { message: slippageRange });
  await assert.rejects(client.prepareRedeem({ account, address: vault, sharesText: "half", slippage: "1" }), { message: notDecimal });
});

test("a launch that breaks a rule is refused with its exact message before the chain is read", async () => {
  const unused = async () => assert.fail("The chain must not be read for a refused launch");
  const provider = testDouble<JsonRpcProvider>({ getBlock: unused, getNetwork: unused, call: unused });
  const base = {
    schemaVersion: 1, chainId: 31337, deploymentBlock: 1, settlementToken: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    contracts: {
      factory: asAddress(toBeHex(5, 20)), implementation: asAddress(toBeHex(6, 20)), executor: asAddress(toBeHex(7, 20)),
    },
  } as const;
  const v2: IndexDeployment = { ...base, issuanceModel: "deposit", executionVersion: 2 };
  const v5: IndexDeployment = { ...base, issuanceModel: "clanker-vault", executionVersion: 5 };
  const input: IndexCreateInput = {
    name: "Test", symbol: "TST", description: "", ...VAULT_FIRST_PURCHASE, picks: [{ address: asset, weight: "100" }],
  };
  const nameRule = "Enter a name up to 50 characters and symbol up to 25 characters.";
  const metadataLimit = "Identity metadata is too long to store inline. Use a published image URL and shorten the description.";
  const firstPurchase = "Review the fixed first purchase before launching this vault.";
  const fees = { depositPercent: "2", withdrawalPercent: "2", accumulationPercent: "40" };
  const refusals: Array<[IndexDeployment, Partial<IndexCreateInput>, string, string?]> = [
    [v5, { name: " " }, nameRule],
    [v5, { name: "n".repeat(51) }, nameRule],
    [v5, { symbol: "" }, nameRule],
    [v5, { symbol: "s".repeat(26) }, nameRule],
    [v5, { metadataURI: "http://example.com/a.json" }, "Unsupported metadata URI."],
    [v5, { metadataURI: "ipfs://" + "a".repeat(2042) }, metadataLimit],
    [v5, { description: "d".repeat(2048) }, metadataLimit],
    [v5, { budgetUsdc: "6" }, firstPurchase],
    [v5, { slippagePercent: "2" }, firstPurchase],
    [v5, { fees: testDouble<NonNullable<IndexCreateInput["fees"]>>({ ...fees, weights: [4_000, 6_000, 0, 0, 0] }) },
      "The reviewed fee weights do not match this deployment.", "INVALID_VAULT_FEES"],
    [v2, { budgetUsdc: "0" }, "Enter a positive USDC backing budget."],
    // The first broken rule is the one that is shown.
    [v5, { name: "", picks: [], budgetUsdc: "6" }, nameRule],
    [v5, { picks: [], budgetUsdc: "6" }, "Choose one to ten basket assets."],
  ];
  for (const [manifest, change, message, code] of refusals)
    await assert.rejects(new IndexClient(manifest, provider).prepareCreate(account, { ...input, ...change }), (error) => {
      assert(error instanceof Error);
      assert.deepEqual([error.message, "code" in error ? error.code : undefined], [message, code]);
      return true;
    });
});

test("a deposit or withdrawal that breaks a rule gets its exact message and no quote", async () => {
  const usdc = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const block = { number: 1, hash: toBeHex(1, 32), timestamp: 1 };
  const vaultAbi = new Interface(FEE_VAULT_ABI);
  // What the vault holds for the asked shares. USDC is its only asset, so this is also what the trade costs or pays.
  let backing = 500_000n;
  const provider = testDouble<JsonRpcProvider>({
    getBlock: async () => block,
    call: async (tx: { data: string }) => {
      const call = vaultAbi.parseTransaction(tx);
      assert.ok(call);
      const answers: Record<string, unknown> = {
        previewDeposit: [backing], previewRedeem: [backing], previewCash: 0n, previewFee: [0n, 0n, 0n, 0n], previewExitFee: [0n, 0n, 0n, 0n],
      };
      return vaultAbi.encodeFunctionResult(call.name, call.name === "fees" ? [0n, 0n, 0n] : [answers[call.name]]);
    },
  });
  const base = {
    schemaVersion: 1, chainId: 31337, deploymentBlock: 1, settlementToken: usdc,
    contracts: {
      factory: asAddress(toBeHex(5, 20)), implementation: asAddress(toBeHex(6, 20)), executor: asAddress(toBeHex(7, 20)),
    },
  } as const;
  const v2: IndexDeployment = { ...base, issuanceModel: "deposit", executionVersion: 2 };
  const v5: IndexDeployment = { ...base, issuanceModel: "clanker-vault", executionVersion: 5 };
  const clientFor = (manifest: IndexDeployment, change: Partial<IndexMarket> = {}) => {
    const client = new IndexClient(manifest, provider);
    client.market = async () => testDouble<IndexMarket>({
      address: vault, closed: false, supply: 10n ** 18n, backingUsdc: 1_000_000n, userShares: 10n ** 18n, block,
      holdings: [{
        token: { address: usdc, name: "USD Coin", symbol: "USDC", decimals: 6 }, amount: 1_000_000n, route: { kind: "v4", pools: [] },
      }],
      ...change,
    });
    return client;
  };
  // Without a broken rule the same fixture does reach a quote.
  for (const manifest of [v2, v5]) {
    assert.equal((await clientFor(manifest).prepareDeposit(account, vault, "1", "1")).estimatedUsdc, 500_000n);
    assert.equal((await clientFor(manifest).prepareRedeem({ account, address: vault, sharesText: "1", slippage: "1" })).estimatedUsdc, 500_000n);
  }
  assert.equal((await clientFor(v2).prepareRedeem({ account, address: vault, sharesText: "1", slippage: "1", inKind: true })).kind, "redeemInKind");

  const unavailable = "Portfolio is closed or cannot be valued.", balance = "Enter shares within your wallet balance.";
  const stopped = async (refusal: Promise<unknown>, message: string) =>
    assert.rejects(refusal, (error) => {
      assert(error instanceof Error);
      assert.deepEqual([error.message, "code" in error], [message, false]);
      return true;
    });
  for (const manifest of [v2, v5]) {
    for (const change of [{ closed: true }, { backingUsdc: undefined }, { backingUsdc: 0n }, { supply: 0n }])
      // The portfolio's own state is reported before what was typed.
      await stopped(clientFor(manifest, change).prepareDeposit(account, vault, "x", "x"), unavailable);
    await stopped(clientFor(manifest).prepareDeposit(account, vault, "x", "0"), notDecimal);
    await stopped(clientFor(manifest).prepareDeposit(account, vault, "0", "0"), slippageRange);
    await stopped(clientFor(manifest).prepareDeposit(account, vault, "0", "1"), "Enter a positive deposit.");
    await stopped(clientFor(manifest).prepareRedeem({ account, address: vault, sharesText: "0", slippage: "0" }), balance);
    await stopped(clientFor(manifest).prepareRedeem({ account, address: vault, sharesText: "1.1", slippage: "1" }), balance);
    await stopped(clientFor(manifest).prepareRedeem({ account, address: vault, sharesText: "1", slippage: "0" }), slippageRange);
  }
  await stopped(clientFor(v5).prepareRedeem({ account, address: vault, sharesText: "1", slippage: "1", inKind: true }), "This vault settles withdrawals in USDC.");
  await stopped(clientFor(v2, { supply: 1n }).prepareDeposit(account, vault, "0.5", "1"), "Deposit is too small.");

  backing = 0n;
  await stopped(clientFor(v5).prepareRedeem({ account, address: vault, sharesText: "1", slippage: "1" }), "Redemption is too small for a USDC quote.");
  await stopped(clientFor(v2).prepareRedeem({ account, address: vault, sharesText: "1", slippage: "1" }),
    "Redemption is too small for a USDC quote. Use return basket assets.");

  backing = 2_000_000n;
  const overLimit: Array<[IndexDeployment, string]> = [
    [v2, "Deposit cannot fit its USDC limit."], [v5, "Deposit cannot fit its USDC limit including fees."],
  ];
  for (const [manifest, message] of overLimit) {
    await stopped(clientFor(manifest).prepareDeposit(account, vault, "1", "1"), message);
    // Quick Buy stops there too: nothing to review, and no signer.
    await stopped(runIndexQuickBuy({ client: clientFor(manifest), input: { account, token: vault, amount: "1", slippage: "1" },
      signer: async () => assert.fail("Quick Buy must not request a signer"), report: () => {}, isCurrent: () => true,
      review: async () => assert.fail("There is no quote to review") }), message);
  }
});

test("a portfolio that is unknown, wired elsewhere or nested too deep is refused, and an unreadable price stays unknown", async () => {
  const usdc = asAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");
  const factory = asAddress(toBeHex(5, 20)), implementation = asAddress(toBeHex(6, 20)), executor = asAddress(toBeHex(7, 20));
  const child = asAddress(toBeHex(8, 20)), grandchild = asAddress(toBeHex(9, 20)), pool = asAddress(toBeHex(10, 20));
  const abi = new Interface([...INDEX_FACTORY_ABI, ...FEE_VAULT_ABI, ...INDEX_ERC20_ABI, ...VAULT_EXECUTION_ABI]);
  const block = { number: 1, hash: toBeHex(1, 32), timestamp: 1 };
  const manifest: IndexDeployment = {
    schemaVersion: 1, chainId: 31337, issuanceModel: "clanker-vault", executionVersion: 5, deploymentBlock: 1,
    settlementToken: usdc, contracts: { factory, implementation, executor },
  };
  const clientFor = (holdings: Record<string, string[]>, change: Record<string, string> = {}) => {
    const provider = testDouble<JsonRpcProvider>({
      getBlock: async () => block,
      getNetwork: async () => ({ chainId: 31337n }),
      getCode: async () => "0x01",
      call: async (tx: { to: string; data: string }) => {
        if (tx.to === pool) throw new Error("RPC unavailable");
        const call = abi.parseTransaction(tx);
        assert.ok(call);
        const held = holdings[tx.to] ?? [];
        const answers: Record<string, unknown> = {
          issuanceModel: "clanker-vault", executionVersion: 5n, implementation, factory, executor, settlementToken: usdc,
          name: "Fixture", symbol: "FIX", decimals: 6n, metadataURI: "", creator: account, closed: false,
          totalSupply: 10n ** 18n, balanceOf: 10n ** 18n, constituents: held, collateralBalance: 500_000n, cashBalance: 100n,
          assetKind: 1n, stockPool: pool, previewRedeem: held.map(() => 500_000n), previewCash: 0n, fees: [0n, 0n, 0n],
          ...(tx.to === vault && change),
          ...(call.name === "isVault" && { isVault: String(call.args[0]) in holdings }),
        };
        assert.ok(call.name in answers, call.name);
        const answer = answers[call.name];
        return abi.encodeFunctionResult(call.name, call.name === "fees" && Array.isArray(answer) ? answer : [answer]);
      },
    });
    return new IndexClient(manifest, provider);
  };
  const stopped = async (refusal: Promise<unknown>, message: string) =>
    assert.rejects(refusal, (error) => {
      assert(error instanceof Error);
      assert.deepEqual([error.message, "code" in error], [message, false]);
      return true;
    });

  // Without a broken rule the same fixture does reach a valued portfolio, also through a vault it holds.
  const read = await clientFor({ [vault]: [usdc] }).market(vault, account);
  assert.deepEqual([read.backingUsdc, read.cashUsdc, read.userShares], [500_100n, 100n, 10n ** 18n]);
  const nested = await clientFor({ [vault]: [usdc, child], [child]: [usdc] }).market(vault);
  assert.deepEqual(nested.holdings.map(({ route }) => route.kind), ["v4", "index"]);
  assert.notEqual(nested.backingUsdc, undefined);

  const refusals: Array<[IndexClient, string]> = [
    [clientFor({}), "Unregistered portfolio."],
    ...["factory", "executor", "settlementToken"].map((field): [IndexClient, string] =>
      [clientFor({ [vault]: [usdc] }, { [field]: asset }), "Portfolio wiring mismatch."]),
  ];
  for (const [client, message] of refusals) {
    await stopped(client.market(vault), message);
    await stopped(client.prepareRedeem({ account, address: vault, sharesText: "1", slippage: "1" }), message);
    await stopped(runIndexQuickBuy({ client, input: { account, token: vault, amount: "1", slippage: "1" },
      signer: async () => assert.fail("Quick Buy must not request a signer"), report: () => {}, isCurrent: () => true,
      review: async () => assert.fail("There is no quote to review") }), message);
  }

  const deep = clientFor({ [vault]: [child], [child]: [grandchild, usdc], [grandchild]: [usdc] });
  await stopped(deep.market(child, undefined, block, false), "Invalid nested vault depth.");
  await stopped(deep.prepareRedeem({ account, address: vault, sharesText: "1", slippage: "1" }), "Invalid nested vault depth.");
  assert.deepEqual((await deep.market(vault)).holdings.map(({ valueUsdc }) => valueUsdc), [undefined]);

  const unpriced = clientFor({ [vault]: [usdc, asset] });
  const partial = await unpriced.market(vault);
  assert.deepEqual(partial.holdings.map(({ amount, valueUsdc }) => [amount, valueUsdc]), [[500_000n, 500_000n], [500_000n, undefined]]);
  assert.equal(partial.backingUsdc, undefined);
  await stopped(unpriced.prepareDeposit(account, vault, "1", "1"), "Portfolio is closed or cannot be valued.");
});

test("an asset without a usable route, price or quote is refused with its message, and nothing is quoted or signed", async () => {
  const usdc = asAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");
  const factory = asAddress(toBeHex(5, 20)), implementation = asAddress(toBeHex(6, 20)), executor = asAddress(toBeHex(7, 20));
  const child = asAddress(toBeHex(8, 20)), pool = asAddress(toBeHex(10, 20));
  const abi = new Interface([
    ...INDEX_FACTORY_ABI, ...FEE_VAULT_ABI, ...INDEX_ERC20_ABI, ...VAULT_EXECUTION_ABI, ...V3_BASKET_QUOTER_ABI,
    "function isLaunchToken(address) view returns(bool)", "function getPool(address,address,uint24) view returns(address)",
    "function validateTypedRoute((uint8,(address,address,uint24,int24,address)[],address[],uint24[]),address,address) view",
    "function slot0() view returns(uint160)", "function liquidity() view returns(uint128)",
  ]);
  const block = { number: 1, hash: toBeHex(1, 32), timestamp: 1 };
  const base = {
    schemaVersion: 1, chainId: 31337, deploymentBlock: 1, settlementToken: usdc, contracts: { factory, implementation, executor },
  } as const;
  const v3 = { kind: "v3" as const, tokens: [usdc, asset], fees: [500] };
  const v2: IndexDeployment = { ...base, issuanceModel: "deposit", executionVersion: 2 };
  const routed: IndexDeployment = { ...v2, assets: [{ address: asset, route: v3 }] };
  const v5: IndexDeployment = { ...base, issuanceModel: "clanker-vault", executionVersion: 5 };
  const clientFor = (manifest: IndexDeployment, unreadable = "", change: Record<string, unknown> = {}) => {
    const provider = testDouble<JsonRpcProvider>({
      getBlock: async () => block,
      getNetwork: async () => ({ chainId: 31337n }),
      getCode: async () => "0x01",
      call: async (tx: { to: string; data: string }) => {
        const call = abi.parseTransaction(tx);
        assert.ok(call);
        if (call.name === unreadable) throw new Error("RPC unavailable");
        if (call.name === "validateTypedRoute") return "0x";
        if (call.name === "quoteExactOutput") return abi.encodeFunctionResult(call.name, [42n, [], [], 1n]);
        const answers: Record<string, unknown> = {
          name: "Fixture", symbol: "FIX", decimals: 6n, isVault: call.name === "isVault" && call.args[0] === child, nestingDepth: 1n, assetKind: 1n,
          stockPool: pool, slot0: 1n << 96n, liquidity: 1n, isLaunchToken: false, getPool: ZeroAddress, previewDeposit: [500_000n],
          factory: "0x33128a8fC17869897dcE68Ed026d694621f6FDfD", WETH9: BASKET_WETH, ...change,
        };
        assert.ok(call.name in answers, call.name);
        return abi.encodeFunctionResult(call.name, [answers[call.name]]);
      },
    });
    const client = new IndexClient(manifest, provider);
    client.validate = async () => {};
    return client;
  };
  const stopped = async (refusal: Promise<unknown>, message: string) =>
    assert.rejects(refusal, (error) => {
      assert(error instanceof Error);
      assert.deepEqual([error.message, "code" in error], [message, false]);
      return true;
    });

  // Without a broken rule the same fixture does reach a price and a cost.
  const even = { numerator: 1n << 192n, denominator: 1n << 192n };
  assert.deepEqual(await clientFor(v5).route(asset, block), { route: { kind: "aerodrome", pool }, ratio: even });
  assert.equal(await clientFor(v2).cost(asset, v3, 100n, block), 42n);

  const input: IndexCreateInput = { name: "Test", symbol: "TST", description: "", ...VAULT_FIRST_PURCHASE, picks: [] };
  const refusals: Array<[IndexClient, typeof asset, string]> = [
    [clientFor(v5), child, "Only leaf vaults can be selected as constituents."],
    [clientFor(v5, "", { liquidity: 0n }), asset, `No approved USDC value for ${asset}.`],
    [clientFor(v2), asset, `No liquid USDC route for ${asset}.`],
    [clientFor(routed), asset, `No active price for ${asset}.`],
  ];
  for (const [client, address, message] of refusals) {
    await stopped(client.route(address, block), message);
    await stopped(client.prepareCreate(account, { ...input, picks: [{ address, weight: "100" }] }), message);
    assert.deepEqual(await checkIndexBasketEligibility({ client, block, token: address, count: 1, signal: new AbortController().signal }),
      { status: "unavailable", reason: message });
  }
  // A read that fails is not a refusal: it keeps its own error.
  await assert.rejects(clientFor(v5, "liquidity").route(asset, block), { message: "RPC unavailable" });

  const tooSmall = "Deposit is too small for one of the basket assets.", noQuote = `This deposit amount cannot be quoted for ${asset}.`;
  const costs: Array<[string, bigint, string]> = [["", 0n, tooSmall], ["quoteExactOutput", 500_000n, noQuote]];
  for (const [unreadable, amount, message] of costs) {
    const client = clientFor(v2, unreadable, { previewDeposit: [amount] });
    await stopped(client.cost(asset, v3, amount, block), message);
    client.market = async () => testDouble<IndexMarket>({
      address: vault, closed: false, supply: 10n ** 18n, backingUsdc: 1_000_000n, userShares: 0n, block,
      holdings: [{ token: { address: asset, name: "Fixture", symbol: "FIX", decimals: 6 }, amount: 1_000_000n, route: v3 }],
    });
    await stopped(runIndexQuickBuy({ client, input: { account, token: vault, amount: "1", slippage: "1" },
      signer: async () => assert.fail("Quick Buy must not request a signer"), report: () => {}, isCurrent: () => true,
      review: async () => assert.fail("There is no quote to review") }), message);
  }
});

test("a quick buy whose amount can't be read never asks for a signer", async () => {
  const quote = testDouble<IndexQuote>({ kind: "deposit", to: vault, binding: { account }, maxUsdc: 0n });
  const client = testDouble<IndexClient>({
    manifest: { executionVersion: 2 },
    prepareDeposit: async () => quote,
    execute: async () => assert.fail("Nothing may be signed"),
  });
  const result = await runIndexQuickBuy({ client, input: { account, token: vault, amount: "1e2", slippage: "1" },
    signer: async () => assert.fail("Quick Buy must not request a signer"), report: () => {}, isCurrent: () => true });
  assert.deepEqual(result, { kind: "error", error: "INVALID_TERMS" });
});
