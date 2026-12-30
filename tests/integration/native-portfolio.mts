import {checkStock} from "../../packages/indexer/reader/stock-check.js";
import {routeRpc} from "../../packages/indexer/reader/route-rpc.js";
import {blockHash,contractAddress} from "../../packages/indexer/src/sources.js";
/**
 * In a separate terminal with BASE_FORK_UPSTREAM_RPC_URL exported, run
 * .demo-local/base-foundry/anvil --base --fork-url "$BASE_FORK_UPSTREAM_RPC_URL" --fork-block-number 77231149 --chain-id 31337 --port 18557 --silent
 * npm run test:native-fork
 * Requires a fresh local fork. Reverts its snapshot on exit.
 */
import assert from "node:assert/strict";
import {
  AbiCoder, Contract, ContractFactory, JsonRpcProvider, ZeroHash,
  id, isError, keccak256, parseEther, toBeHex, type TransactionResponse,
} from "ethers";
import base from "../../contracts/config/base-fork.json" with { type: "json" };
import { nativeBridge, nativeCurrency } from "../../packages/catalog-contracts/src/native-route.js";
import { encodeExecutionRoute } from "../../packages/fusion-read/src/executionRoutes.js";
import { loadHardhat } from "../../scripts/contracts/hardhat-runtime.cts";
import { ax1, legacyMarkets, stockRegistry, v3Router, v4Hook, weth } from "../../scripts/contracts/vault-base-markets.cts";
import { addressValue, bigintValue } from "../helpers/assert-values.cts";

const pin = 77231149;
const hash = "0x3a677963adbb42aee2a68a3b64af23050f2632d2340c6a69e20049f29c853f54";
const rpc = new JsonRpcProvider("http://127.0.0.1:18557", undefined, { cacheTimeout: -1, pollingInterval: 100 });
const { native, settlementToken: usdc } = base;
const lguy = "0x7b20abfb424cbf63c2392dfcdc0e7eed3482cccc";
const usov = "0x5e5a06bC36e70A8af64316472DE18f3ceF94ccCc";
const cap = 5_000_000n;
const gas = { gasLimit: 12_000_000 };
const tokenAbi = ["function balanceOf(address) view returns(uint256)", "function approve(address,uint256) returns(bool)"];

async function mined(label: string, tx: Promise<TransactionResponse>) {
  const receipt = await (await tx).wait();
  assert(receipt && receipt.status === 1, label);
  console.log(label, receipt.hash, receipt.gasUsed);
}

function revertsWith(name: string) {
  return (error: unknown) => isError(error, "CALL_EXCEPTION") && error.data === id(name + "()").slice(0, 10);
}

async function reverted(label: string, tx: Promise<TransactionResponse>) {
  const sent = await tx;
  await assert.rejects(sent.wait(), (error: unknown) =>
    isError(error, "CALL_EXCEPTION") && error.receipt?.status === 0 && error.receipt.hash === sent.hash);
  console.log(label, sent.hash);
}

async function run() {
  const stock = stockRegistry.pools.find(row => row.symbol === "AAPLc");
  assert(stock);
  const boar = legacyMarkets(addressValue(usdc)).find(row => row.label === "boar");
  assert(boar);
  const hre = loadHardhat();
  await hre.run("compile");
  const [creator, buyer, treasury] = await Promise.all([0, 1, 2].map(i => rpc.getSigner(i)));
  async function deploy(name: string, ...args: unknown[]) {
    const artifact = await hre.artifacts.readArtifact(name);
    const deployment = await new ContractFactory(artifact.abi, artifact.bytecode, creator).deploy(...args, gas);
    await deployment.waitForDeployment();
    return new Contract(await deployment.getAddress(), artifact.abi, creator);
  }
  const stocks = await deploy("AeroStockExecutor", stockRegistry.factory, usdc, [stock.address], [stock.pool]);
  const market = await deploy("FusionExecutor", native.poolManager, [native.hook, v4Hook], base.referenceFactory, v3Router, weth);
  const routes = await deploy("LocalClankerVaultExecution", usdc, stocks.target, market.target, native.factory, creator.address);
  const factory = await deploy("LocalClankerVaultFactory", usdc, routes.target, treasury.address);
  assert.equal(await routes.routePolicyVersion(), 2n);
  assert.equal(await factory.executionVersion(), 5n);
  const latest = await rpc.getBlock("latest");
  assert(latest);
  const probe=await checkStock(routeRpc({rpcUrl:"http://127.0.0.1:18557"},{hash:blockHash.parse(latest.hash),number:BigInt(latest.number),timestamp:BigInt(latest.timestamp)},fetch,{validation:0,structural:0,quotes:0,simulations:0,writes:0},new Map(),12000),contractAddress.parse(routes.target),contractAddress.parse(stock.address),contractAddress.parse(stock.pool));
  console.log("AAPLc",probe);
  assert.equal(probe.outcome,"ready");
  const deadline = latest.timestamp + 800;
  const nativePath = encodeExecutionRoute({ kind: "v4", pools: [nativeBridge, {
    currency0: nativeCurrency, currency1: lguy, fee: 0, tickSpacing: 200, hooks: addressValue(native.hook),
  }] });
  const direct = (asset: string) => encodeExecutionRoute({ kind: "v4", pools: [{
    currency0: addressValue(asset), currency1: addressValue(usdc), fee: 0, tickSpacing: 200, hooks: addressValue(native.hook),
  }] });
  const invalid = { ...nativePath, v4: [{ ...nativeBridge, fee: 3000, tickSpacing: 60 }, nativePath.v4[1]] };
  await assert.rejects(routes.registerRoute.staticCall(lguy, native.factory, invalid, 0, deadline), revertsWith("InvalidPool"));
  // The USOV pool is initialized but has no active liquidity at this pin.
  const usovPool = "0xfbb9cac081052d259bc34901265a6dcaa29643a5aeb1437cdaf8d153eaebed28";
  const poolSlot = BigInt(keccak256(AbiCoder.defaultAbiCoder().encode(["bytes32", "uint256"], [usovPool, 6])));
  assert(BigInt.asUintN(160, BigInt(await rpc.getStorage(native.poolManager, poolSlot))) > 0n);
  assert.equal(BigInt(await rpc.getStorage(native.poolManager, poolSlot + 3n)), 0n);
  await assert.rejects(routes.registerRoute.staticCall(usov, native.factory, direct(usov), 0, deadline), revertsWith("InvalidPool"));
  assert.equal(await routes.routeDigest(usov), ZeroHash);
  await mined("LGUY", routes.registerRoute(lguy, native.factory, nativePath, 0, deadline, gas));
  await mined("AX1", routes.registerRoute(ax1, native.factory, direct(ax1), 0, deadline, gas));
  await mined("boar", routes.registerRoute(boar.asset, "0xE85A59c628F7d27878ACeB4bf3b35733630083a9", boar.route, 0, deadline, gas));

  const quote = new Contract(usdc, tokenAbi, creator);
  for (const signer of [creator, buyer]) {
    const slot = keccak256(AbiCoder.defaultAbiCoder().encode(["address", "uint256"], [signer.address, 9]));
    await rpc.send("anvil_setStorageAt", [usdc, slot, toBeHex(100_000_000n, 32)]);
    assert.equal(await quote.balanceOf(signer.address), 100_000_000n);
  }
  await mined("approve factory", quote.approve(factory.target, cap * 3n, gas));
  const vaultAbi = (await hre.artifacts.readArtifact("ClankerVault")).abi;
  const wrapped = new Contract(weth, tokenAbi, rpc);
  async function lifecycle(symbol: string, assets: string[], amounts: bigint[]) {
    const salt = id(symbol);
    const address = addressValue(await factory.predictVault(creator.address, salt));
    const vault = new Contract(address, vaultAbi, creator);
    const investor = new Contract(address, vaultAbi, buyer);
    const tokens = assets.map(asset => new Contract(asset, tokenAbi, rpc));
    const intermediates = [address, factory.target, routes.target, market.target, stocks.target, v3Router];
    const balances = () => Promise.all(intermediates.flatMap(holder => [rpc.getBalance(holder), wrapped.balanceOf(holder)]));
    const initial = await balances();
    async function check(multiplier: bigint) {
      assert.deepEqual(await balances(), initial);
      for (const [i, token] of tokens.entries()) {
        assert.equal(await token.balanceOf(address), amounts[i] * multiplier);
        assert.equal(await vault.collateralBalance(assets[i]), amounts[i] * multiplier);
      }
      assert.equal(await quote.balanceOf(address), await vault.cashBalance());
    }
    const before = bigintValue(await quote.balanceOf(creator.address));
    await mined(symbol + " launch", factory.createPortfolio({
      name: symbol, symbol, metadataURI: "", salt, assets, amounts, maxQuote: cap, deadline,
      fees: { depositRate: 2_000_000, withdrawalRate: 2_000_000, accumulationBps: 7_000 },
    }, gas));
    const spent = before - bigintValue(await quote.balanceOf(creator.address));
    assert(spent > 0n && spent <= cap);
    const shares = bigintValue(await vault.balanceOf(creator.address));
    assert(shares > 0n);
    assert.equal(await vault.totalSupply(), shares);
    await check(1n);

    await mined("approve vault", new Contract(usdc, tokenAbi, buyer).approve(address, cap, gas));
    const paid = bigintValue(await investor.depositQuote.staticCall(shares, cap, deadline));
    assert(paid > 0n && paid <= cap);
    await assert.rejects(investor.depositQuote.staticCall(shares, paid - 1n, deadline), revertsWith("Slippage"));
    const cash = bigintValue(await quote.balanceOf(buyer.address));
    await reverted(symbol + " rejected buy", investor.depositQuote(shares, paid - 1n, deadline, gas));
    assert.equal(await quote.balanceOf(buyer.address), cash);
    assert.equal(await vault.totalSupply(), shares);
    await check(1n);
    await mined(symbol + " buy", investor.depositQuote(shares, paid, deadline, gas));
    assert.equal(await quote.balanceOf(buyer.address), cash - paid);
    assert.equal(await vault.balanceOf(buyer.address), shares);
    assert.equal(await vault.totalSupply(), 2n * shares);
    await check(2n);

    async function redeem(holder: Contract, account: string, label: "partial" | "full") {
      const proceeds = bigintValue(await holder.redeemQuote.staticCall(shares, 1n, deadline));
      assert(proceeds > 0n);
      await assert.rejects(holder.redeemQuote.staticCall(shares, proceeds + 1n, deadline), revertsWith("Slippage"));
      const start = bigintValue(await quote.balanceOf(account));
      await reverted(symbol + " rejected " + label, holder.redeemQuote(shares, proceeds + 1n, deadline, gas));
      assert.equal(await quote.balanceOf(account), start);
      assert.equal(await vault.balanceOf(account), shares);
      await check(label === "partial" ? 2n : 1n);
      await mined(symbol + " " + label, holder.redeemQuote(shares, proceeds, deadline, gas));
      assert.equal(await quote.balanceOf(account), start + proceeds);
      assert.equal(await vault.balanceOf(account), 0n);
      return proceeds;
    }
    const partial = await redeem(investor, buyer.address, "partial");
    assert.equal(await vault.totalSupply(), shares);
    await check(1n);
    const full = await redeem(vault, creator.address, "full");
    assert.equal(await vault.totalSupply(), 0n);
    assert.equal(await vault.closed(), true);
    assert.equal(await vault.cashBalance(), 0n);
    await check(0n);
    console.log(symbol, { spent, paid, partial, full });
  }
  const quantity = parseEther("500000");
  await lifecycle("ETH", [lguy], [quantity]);
  await lifecycle("STOCK", [lguy, stock.address], [quantity, 250_000n]);
  await lifecycle("MIX", [lguy, boar.asset, ax1], [quantity, parseEther("100000"), parseEther("100")]);
}

try {
  assert.equal((await rpc.getNetwork()).chainId, 31337n);
  assert.equal(await rpc.getBlockNumber(), pin);
  assert.equal((await rpc.getBlock(pin))?.hash, hash);
  const snapshot: unknown = await rpc.send("evm_snapshot", []);
  assert(typeof snapshot === "string");
  try {
    await run();
  } finally {
    assert.equal(await rpc.send("evm_revert", [snapshot]), true);
  }
} finally {
  rpc.destroy();
}
