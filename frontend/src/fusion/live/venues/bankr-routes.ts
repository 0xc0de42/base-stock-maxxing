import { Contract, ZeroAddress, ZeroHash, type AbstractProvider } from "ethers";
import { ERC20_ABI, EXECUTOR_ABI, FACTORY_ABI } from "../abi";
import type { Address, BlockRef, DeploymentManifest, PoolKey } from "../types";
import { asAddress, sameAddress } from "../units";
import { BASE_POOL_MANAGER, poolIdOf, readV4SpotStates } from "../valuation";
import nativeAbi from "./bankr-published.json";

// Official native suite, pinned by FusionBankrAdapter as well. Local mocks are only
// admitted on chain 31337; no address is used as a deployment-configuration fallback.
export const BASE_BANKR = {
  factory: "0x8cdE4Edb9A51909eef93F102f5Ce1b950769792E",
  hook: "0xf8Df392d399aF9c1235B02e5df8c56fEdb7978Cc",
  ledger: "0x7C836e937831Cd5931A1ACbB9117dF9714D7d1F7",
  settings: "0xdaaee43D50D7b081C6b990eD362E2d4cFc56e1aa",
} as const;
export const BANKR_ADAPTER_READS = [
  "function fusionFactory() view returns(address)", "function nativeFactory() view returns(address)",
  "function nativeHook() view returns(address)", "function poolManager() view returns(address)",
  "function feeLedger() view returns(address)", "function launchpadId() view returns(uint64)",
  "function markets(address) view returns(address vault,address quote,bytes32 poolId)",
] as const;
const TOKEN_ORIGIN = ["function factory() view returns(address)", "function tradingStart() view returns(uint64)",
  "function balanceLimitEnd() view returns(uint64)"];

export function bankrRequire(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

/** The manifest selects a deployed Fusion suite. The suite must in turn point to
 * the same native factory, hook and PoolManager; catalog rows never authorize them. */
export async function verifyBankrDeployment(provider: AbstractProvider, manifest: DeploymentManifest, block: BlockRef) {
  bankrRequire(manifest.venue === "bankr" && [8453, 31337].includes(manifest.chainId)
    && (await provider.getNetwork()).chainId === BigInt(manifest.chainId), "Wrong Bankr deployment or chain");
  const at = { blockTag: block.number };
  const fusion = new Contract(manifest.contracts.factory, FACTORY_ABI, provider);
  const adapter = new Contract(manifest.contracts.adapter, BANKR_ADAPTER_READS, provider);
  const executor = new Contract(manifest.contracts.executor, EXECUTOR_ABI, provider);
  const [boundAdapter, boundExecutor, quote, owner, factoryAddress, hook, ledger, manager, executorManager] = await Promise.all([
    fusion.launchAdapter(at), fusion.executor(at), fusion.settlementToken(at), adapter.fusionFactory(at),
    adapter.nativeFactory(at), adapter.nativeHook(at), adapter.feeLedger(at), adapter.poolManager(at), executor.manager(at),
  ]);
  bankrRequire(sameAddress(boundAdapter, manifest.contracts.adapter) && sameAddress(boundExecutor, manifest.contracts.executor)
    && sameAddress(quote, manifest.settlementToken) && sameAddress(owner, manifest.contracts.factory)
    && sameAddress(manager, executorManager), "Bankr Fusion deployment wiring mismatch");
  const expected = { factory: factoryAddress, hook, ledger, poolManager: manager };
  for (const [key, actual] of Object.entries(expected)) {
    bankrRequire(actual !== ZeroAddress, `Bankr ${key} is unavailable`);
    if (manifest.native[key]) bankrRequire(sameAddress(actual, manifest.native[key]), `Configured Bankr ${key} differs from the deployed suite`);
  }
  if (manifest.native.manager) bankrRequire(sameAddress(manager, manifest.native.manager), "Configured PoolManager differs from the deployed suite");
  const native = new Contract(factoryAddress, nativeAbi.factory, provider);
  const [nativeHook, nativeLedger, nativeManager, settings] = await Promise.all([
    native.hook(at), native.ledger(at), native.poolManager(at), native.settings(at),
  ]);
  bankrRequire(sameAddress(nativeHook, hook) && sameAddress(nativeLedger, ledger) && sameAddress(nativeManager, manager),
    "Bankr factory, ledger, hook or PoolManager binding changed");
  if (manifest.native.settings) bankrRequire(sameAddress(settings, manifest.native.settings), "Configured Bankr settings differ from the deployed suite");
  if (manifest.chainId === 8453 || sameAddress(manager, BASE_POOL_MANAGER)) {
    bankrRequire(sameAddress(manager, BASE_POOL_MANAGER) && sameAddress(factoryAddress, BASE_BANKR.factory)
      && sameAddress(hook, BASE_BANKR.hook) && sameAddress(ledger, BASE_BANKR.ledger) && sameAddress(settings, BASE_BANKR.settings),
    "Unexpected Base Bankr native deployment");
  }
  const codes = await Promise.all([factoryAddress, hook, ledger, manager, settings].map(a => provider.getCode(a, block.number)));
  bankrRequire(codes.every(code => code !== "0x"), "A required Bankr native contract has no code");
  return { fusion, adapter, executor, native, at, nativeFactory: asAddress(factoryAddress), hook: asAddress(hook),
    ledger: asAddress(ledger), manager: asAddress(manager), settings: asAddress(settings) };
}

export interface BankrNativePool {
  pool: PoolKey; poolId: string; quote: Address; launcher: Address;
  tradingStart: bigint; balanceLimitEnd: bigint;
}

/** An ordinary native launch pool. IndexVault/IndexHook assets are deliberately
 * outside this factory registry and must not be treated as launch-curve tokens. */
export async function readBankrNativePool(provider: AbstractProvider, manifest: DeploymentManifest, rawToken: Address,
  block: BlockRef, verified?: Awaited<ReturnType<typeof verifyBankrDeployment>>): Promise<BankrNativePool | null> {
  const binding = verified ?? await verifyBankrDeployment(provider, manifest, block);
  return registeredBankrPool(provider, binding, rawToken, block);
}

export async function readBaseBankrPool(provider: AbstractProvider, rawToken: Address, block: BlockRef) {
  if (await provider.getCode(BASE_BANKR.factory, block.number) === "0x") return null;
  const at = { blockTag: block.number };
  const native = new Contract(BASE_BANKR.factory, nativeAbi.factory, provider);
  const [manager, hook] = await Promise.all([native.poolManager(at), native.hook(at)]);
  bankrRequire(sameAddress(manager, BASE_POOL_MANAGER) && sameAddress(hook, BASE_BANKR.hook), "Unexpected Base Bankr pool wiring");
  return registeredBankrPool(provider, { native, at, nativeFactory: BASE_BANKR.factory, hook }, rawToken, block);
}

async function registeredBankrPool(provider: AbstractProvider,
  b: { native: Contract; at: { blockTag: number }; nativeFactory: string; hook: string }, rawToken: Address,
  block: BlockRef): Promise<BankrNativePool | null> {
  const token = asAddress(rawToken);
  const record = await b.native.poolOf(token, b.at);
  if (record[0] === ZeroHash) return null;
  bankrRequire(await provider.getCode(token, block.number) !== "0x", "Registered Bankr token has no code");
  const key = record[1];
  const pool: PoolKey = { currency0: asAddress(key.currency0), currency1: asAddress(key.currency1), hooks: asAddress(key.hooks),
    fee: Number(key.fee), tickSpacing: Number(key.tickSpacing) };
  bankrRequire((sameAddress(pool.currency0, token) || sameAddress(pool.currency1, token))
    && pool.currency0 !== ZeroAddress && pool.currency1 !== ZeroAddress && pool.fee === 0x800000 && pool.tickSpacing === 200
    && sameAddress(pool.hooks, b.hook) && poolIdOf(pool) === record[0], "Invalid Bankr native pool registration");
  const share = new Contract(token, TOKEN_ORIGIN, provider);
  const [issuer, launcher, tradingStart, balanceLimitEnd, decimals] = await Promise.all([
    share.factory(b.at), b.native.launcherOf(token, b.at), share.tradingStart(b.at), share.balanceLimitEnd(b.at),
    new Contract(token, ERC20_ABI, provider).decimals(b.at),
  ]);
  bankrRequire(sameAddress(issuer, b.nativeFactory) && launcher !== ZeroAddress && Number(decimals) === 18,
    "Bankr token origin does not match its native registration");
  const quote = sameAddress(pool.currency0, token) ? pool.currency1 : pool.currency0;
  bankrRequire(await provider.getCode(quote, block.number) !== "0x", "Bankr pool quote is not an ERC20 contract");
  return { pool, poolId: String(record[0]), quote, launcher: asAddress(launcher), tradingStart: BigInt(tradingStart),
    balanceLimitEnd: BigInt(balanceLimitEnd) };
}

/** Direct native pair or an operator-configured route. It must pass the actual
 * executor allowlist and all pool-state checks; a public API supplies neither. */
export async function resolveBankrAssetRoute(provider: AbstractProvider, manifest: DeploymentManifest, token: Address): Promise<PoolKey[] | null> {
  try {
    const latest = await provider.getBlock("latest");
    bankrRequire(latest?.hash, "No confirmed Bankr route snapshot");
    const block = { number: latest.number, hash: latest.hash, timestamp: latest.timestamp };
    const b = await verifyBankrDeployment(provider, manifest, block);
    const native = await readBankrNativePool(provider, manifest, token, block, b);
    if (!native || native.tradingStart > BigInt(block.timestamp) || native.balanceLimitEnd > BigInt(block.timestamp)) return null;
    const configured = manifest.assets?.find(a => sameAddress(a.address, token))?.routes;
    const route = configured?.length ? configured : sameAddress(native.quote, manifest.settlementToken) ? [native.pool] : null;
    if (!route) return null;
    await b.executor.validateRoute(route, manifest.settlementToken, token, b.at);
    const states = await readV4SpotStates(provider, b.manager, route, block);
    if (route.some(p => !states.get(poolIdOf(p))) || (await provider.getBlock(block.number))?.hash !== block.hash) return null;
    return route;
  } catch { return null; }
}
