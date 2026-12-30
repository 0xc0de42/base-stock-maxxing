/**
 * node --import ./scripts/register.mjs tests/integration/clanker-portfolio.mts
 * Takes an indexed Clanker token with no registered route through the page's own API and client:
 * register the route, launch a portfolio from the token and two stocks, buy it from a second wallet
 * and sell all of that wallet's shares. Every balance is compared with the receipts.
 *
 * Local demo fork only. Each run registers one more token, so a fork has as many runs as it has
 * tradable tokens without a route.
 */
import assert from "node:assert/strict";
import { Contract, Interface, JsonRpcProvider, Wallet, ZeroHash, formatUnits, type TransactionReceipt } from "ethers";
import { assetDestinationQuery, decodeAssetLoadResponseV2, type AssetRow } from "@fusion/catalog-contracts";
import { accounts } from "../../scripts/demo/accounts.cts";
import { selectBasketAsset } from "../../frontend/src/fusion/index/routeSelection.js";
import { IndexClient } from "../../frontend/src/fusion/index/client.js";
import { VAULT_FEE_DEFAULTS, VAULT_FIRST_PURCHASE, vaultFeeInput } from "../../frontend/src/fusion/index/vaultFees.js";
import type { Address } from "../../frontend/src/fusion/live/types.js";
import { INDEX_ERC20_ABI, INDEX_FACTORY_ABI, FEE_VAULT_ABI } from "../../packages/fusion-read/src/indexAbi.js";
import { parseIndexDeployment, type IndexedVaultDeployment } from "../../packages/fusion-read/src/indexDeployment.js";
import { requiredEnv } from "../../scripts/lib/values.cts";
import { addressValue, bigintValue, recordValue } from "../helpers/assert-values.cts";

const CREATOR = 18, BUYER = 17; // Demo accounts that no seeding step uses.
const BUY_BUDGET = "20", SLIPPAGE = "1";

function loopback(name: string): URL {
  const url = new URL(requiredEnv(name));
  assert.equal(url.hostname, "127.0.0.1", name + " must be the local fork");
  return url;
}
const origin = loopback("FRONTEND_URL"), endpoint = loopback("RPC_URL");

// The page requests its API by path. Resolve those paths the way a browser on this origin does.
const nodeFetch = globalThis.fetch;
globalThis.fetch = (input, init) =>
  nodeFetch(typeof input === "string" && input.startsWith("/") ? new URL(input, origin) : input, init);

async function readJson(response: Response): Promise<unknown> {
  assert(response.ok, response.url + " answered " + response.status);
  return response.json();
}

/** Every row of one picker tab, read page by page as the page does. */
async function listed(manifest: IndexedVaultDeployment, tab: "clanker" | "stocks"): Promise<AssetRow[]> {
  const query = assetDestinationQuery({ chainId: 8453, deploymentId: manifest.contracts.factory.toLowerCase() }, tab);
  const load = async (request: object) => {
    const decoded = decodeAssetLoadResponseV2(await readJson(await fetch("/api/v1/load", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ version: 2, query, ...request }), signal: AbortSignal.timeout(50_000),
    })));
    assert(decoded.kind === "ok" && "snapshot" in decoded.value, "Invalid " + tab + " page");
    return decoded.value.snapshot;
  };
  const rows: AssetRow[] = [];
  let snapshot = await load({ kind: "query" });
  for (;;) {
    rows.push(...snapshot.pages.flatMap(page => page.rows));
    if (snapshot.exhausted) return rows;
    assert(snapshot.nextCursor.kind === "some", "Missing next page of " + tab);
    snapshot = await load({ kind: "continue", snapshotId: snapshot.snapshotId, cursor: snapshot.nextCursor.value, count: 3 });
  }
}

const erc20 = new Interface([...INDEX_ERC20_ABI, "event Transfer(address indexed from,address indexed to,uint256 amount)"]);
const factoryAbi = new Interface(INDEX_FACTORY_ABI);
const transferTopic = erc20.getEvent("Transfer")?.topicHash;
assert(transferTopic);

function transferred(receipt: TransactionReceipt, token: Address, holder: Address): bigint {
  let change = 0n;
  for (const log of receipt.logs) {
    if (addressValue(log.address) !== token || log.topics[0] !== transferTopic) continue;
    const { from, to, amount } = erc20.decodeEventLog("Transfer", log.data, log.topics);
    if (to === holder) change += bigintValue(amount);
    if (from === holder) change -= bigintValue(amount);
  }
  return change;
}

/** The balance change of every holder in the receipt's block must be what its Transfer events say. */
async function checkBalances(rpc: JsonRpcProvider, receipt: TransactionReceipt, tokens: Address[], holders: Address[]) {
  for (const token of tokens) {
    const contract = new Contract(token, erc20, rpc);
    const created = await rpc.getCode(token, receipt.blockNumber - 1) === "0x";
    for (const holder of holders) {
      const before = created ? 0n : bigintValue(await contract.balanceOf(holder, { blockTag: receipt.blockNumber - 1 }));
      const after = bigintValue(await contract.balanceOf(holder, { blockTag: receipt.blockNumber }));
      assert.equal(after - before, transferred(receipt, token, holder), `Balance of ${holder} in ${token} after ${receipt.hash}`);
    }
  }
}

async function run(wallet: JsonRpcProvider, app: JsonRpcProvider) {
  const config = recordValue(await readJson(await fetch("/api/config", { signal: AbortSignal.timeout(15_000) })));
  const manifest = parseIndexDeployment(config.indexDeployment ?? config.manifest);
  assert(manifest.executionVersion === 5 && manifest.routePolicyVersion === 1 && manifest.chainId === 31337, "Expected the local indexed vault deployment");
  assert.equal((await wallet.getNetwork()).chainId, 31337n);
  const client = new IndexClient(manifest, app);
  const head = await client.block();
  assert.equal((await wallet.getBlock(head.number))?.hash, head.hash, "The page and the wallet are on different forks");

  // Pick the token from what the page lists, and the stocks beside it.
  const executor = new Contract(manifest.contracts.executor, ["function routeDigest(address) view returns(bytes32)"], wallet);
  const selection = (row: AssetRow) => ({ row, symbol: row.metadata.symbol, address: addressValue(row.identity.address) });
  let token: ReturnType<typeof selection> | undefined;
  for (const row of await listed(manifest, "clanker")) {
    if (await executor.routeDigest(row.identity.address) !== ZeroHash) continue;
    token = selection(row);
    break;
  }
  assert(token, "This scenario requires a tradable indexed launch without a registered route.");
  const stocks = (await listed(manifest, "stocks")).filter(row => row.capabilities.status !== "unavailable").slice(0, 2).map(selection);
  assert.equal(stocks.length, 2, "Expected two listed stocks");
  const picks = [token, ...stocks];
  console.log("Portfolio of", picks.map(pick => pick.symbol).join(", "));

  // Selecting a token in the picker registers its route.
  for (const pick of picks) {
    const result = await selectBasketAsset({ client, block: await client.block(), token: pick.address, count: picks.length, signal: AbortSignal.timeout(60_000) }, pick.row);
    assert.equal(result.status, "available", pick.symbol + ": " + ("reason" in result ? result.reason : result.status));
  }
  assert.notEqual(await executor.routeDigest(token.address), ZeroHash, "The route was not registered");

  // The restricted listener accepts signed submissions only. Use disposable demo credentials.
  const demo = accounts();
  const creatorSigner = new Wallet(demo[CREATOR].privateKey, wallet);
  const buyerSigner = new Wallet(demo[BUYER].privateKey, wallet);
  const creator = addressValue(creatorSigner.address), buyer = addressValue(buyerSigner.address);
  const usdc = manifest.settlementToken;
  const fees = vaultFeeInput(VAULT_FEE_DEFAULTS, manifest.executionVersion);
  assert(fees.kind === "ok");

  const creation = await client.prepareCreate(creator, {
    name: "Portfolio check " + token.symbol.slice(0, 20), symbol: "CHECK", description: "", ...VAULT_FIRST_PURCHASE,
    picks: picks.map((pick, i) => ({ address: pick.address, weight: i ? "33" : "34" })), fees: fees.value,
  });
  const vault = creation.predictedVault;
  assert(vault);
  const launch = await client.execute({ q: creation, signer: creatorSigner });
  const created = launch.logs.filter(log => addressValue(log.address) === manifest.contracts.factory)
    .map(log => factoryAbi.parseLog(log)).filter(event => event?.name === "PortfolioCreated");
  assert.equal(created.length, 1);
  assert.equal(created[0]?.args.vault, vault);
  assert.equal(created[0]?.args.creator, creator);

  const contract = new Contract(vault, FEE_VAULT_ABI, wallet);
  const holders = [creator, buyer, vault, addressValue(await contract.feeEscrow())];
  const constituents = picks.map(pick => pick.address);
  const tokens = [addressValue(usdc), vault, ...constituents];
  await checkBalances(wallet, launch, tokens, holders);
  const spent = -transferred(launch, addressValue(usdc), creator);
  assert(spent > 0n && spent <= creation.maxUsdc, "The launch cost must stay inside the signed limit");
  const seeded = transferred(launch, vault, creator);
  assert(seeded > 0n);
  assert.deepEqual([created[0]?.args.shares, created[0]?.args.spent], [seeded, spent]);
  for (const row of creation.rows)
    assert.equal(transferred(launch, addressValue(row.token.address), vault), row.amount, row.token.symbol + " delivery");

  const purchase = await client.prepareDeposit(buyer, vault, BUY_BUDGET, SLIPPAGE);
  const buy = await client.execute({ q: purchase, signer: buyerSigner });
  await checkBalances(wallet, buy, tokens, holders);
  assert.equal(transferred(buy, vault, buyer), purchase.shares);
  const paid = -transferred(buy, addressValue(usdc), buyer);
  assert(paid > 0n && paid <= purchase.maxUsdc, "The purchase must stay inside the signed limit");

  const owned = bigintValue(await contract.balanceOf(buyer));
  assert.equal(owned, purchase.shares);
  const redemption = await client.prepareRedeem({ account: buyer, address: vault, sharesText: formatUnits(owned, 18), slippage: SLIPPAGE });
  const sale = await client.execute({ q: redemption, signer: buyerSigner });
  await checkBalances(wallet, sale, tokens, holders);
  assert.equal(transferred(sale, vault, buyer), -owned);
  const received = transferred(sale, addressValue(usdc), buyer);
  const minimum = bigintValue(contract.interface.decodeFunctionData("redeemQuote", redemption.data)[1]);
  assert(minimum > 0n && received >= minimum, "The sale must pay at least the signed minimum");

  // The end state is the sum of the three receipts, with nothing left for the buyer.
  assert.equal(await contract.balanceOf(buyer), 0n);
  assert.equal(await contract.balanceOf(creator), seeded);
  assert.equal(await contract.totalSupply(), seeded);
  for (const address of constituents) {
    const total: bigint =transferred(launch, address, vault) + transferred(buy, address, vault) + transferred(sale, address, vault);
    assert(total > 0n);
    assert.equal(await new Contract(address, erc20, wallet).balanceOf(vault), total);
    assert.equal(await contract.collateralBalance(address), total);
  }
  console.log(`Registered ${token.symbol} and launched ${vault} for ${formatUnits(spent, 6)} USDC`);
  console.log(`Bought for ${formatUnits(paid, 6)} USDC and sold for ${formatUnits(received, 6)} USDC`);
  console.log("Receipts", launch.hash, buy.hash, sale.hash);
}

const wallet = new JsonRpcProvider(endpoint.href, undefined, { cacheTimeout: -1, pollingInterval: 150 });
const app = new JsonRpcProvider(new URL("/api/rpc", origin).href, undefined, { batchMaxCount: 50, cacheTimeout: -1 });
try {
  await run(wallet, app);
} finally {
  wallet.destroy();
  app.destroy();
}
