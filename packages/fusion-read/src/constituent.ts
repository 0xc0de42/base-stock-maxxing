import type { LaunchHints } from "./launchHints";
import { Contract, ZeroAddress, type AbstractProvider } from "ethers";
import { ERC20_ABI, EXECUTOR_ABI, FACTORY_ABI, VAULT_ABI } from "./nativeAbi";
import type { Address, BlockRef, DeploymentManifest, PoolKey } from "./types";
import { asAddress, errorMessage, sameAddress } from "./readAddress";
import { BASE_POOL_MANAGER, poolIdOf, readV4SpotStates } from "./spot";
import { assessClankerConstituent, type ConstituentEligibility as ClankerEligibility } from "./clanker-eligibility";

export interface ConstituentEligibility extends Omit<ClankerEligibility, "source"> {
  source: ClankerEligibility["source"] | "stock" | "settlement";
  issuer?: string;
}
import { requireConstituentAtSnapshot, isRetryableConstituentError } from "./constituentAvailability";
function requireConstituent(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
const ADAPTER = ["function poolManager() view returns(address)"];

async function suite(provider: AbstractProvider, manifest: DeploymentManifest, block: BlockRef) {
  const at = { blockTag: block.number }, factory = new Contract(manifest.contracts.factory, FACTORY_ABI, provider);
  const executor = new Contract(manifest.contracts.executor, EXECUTOR_ABI, provider);
  const [adapter, boundExecutor, quote, manager, adapterManager] = await Promise.all([
    factory.launchAdapter(at), factory.executor(at), factory.settlementToken(at), executor.manager(at),
    new Contract(manifest.contracts.adapter, ADAPTER, provider).poolManager(at),
  ]);
  requireConstituent(sameAddress(adapter, manifest.contracts.adapter) && sameAddress(boundExecutor, manifest.contracts.executor)
    && sameAddress(quote, manifest.settlementToken) && sameAddress(manager, adapterManager), "Fusion deployment wiring mismatch");
  const configuredManager = manifest.native?.poolManager ?? manifest.native?.manager;
  requireConstituent(!configuredManager || sameAddress(manager, configuredManager), "Configured PoolManager differs from the active executor");
  requireConstituent(manifest.chainId !== 8453 || sameAddress(manager, BASE_POOL_MANAGER), "Unexpected Base PoolManager");
  return { factory, executor, manager: asAddress(manager), at };
}

/** Provenance and swap capability are separate checks. The selected launch venue
 * does not restrict the source of constituents, but only configured deployments
 * authorize native registries, and only the active executor authorizes a route. */
export async function assessConstituent(provider: AbstractProvider, manifest: DeploymentManifest, rawToken: Address,
  block: BlockRef, route: PoolKey[] | undefined, approvedDeployments: DeploymentManifest[], hints: LaunchHints): Promise<ConstituentEligibility> {
  const token = asAddress(rawToken);
  await requireConstituentAtSnapshot(provider, manifest.chainId, token, block);
  const decimals = Number(await new Contract(token, ERC20_ABI, provider).decimals({ blockTag: block.number }));
  requireConstituent(Number.isInteger(decimals) && decimals >= 0 && decimals <= 18, "Unsupported constituent decimals");
  const active = await suite(provider, manifest, block);
  if (sameAddress(token, manifest.settlementToken)) {
    requireConstituent((await provider.getBlock(block.number))?.hash === block.hash, "Constituent snapshot was reorganized");
    return { token, decimals, source: "settlement", route: [] };
  }
  const approved = [manifest, ...approvedDeployments].filter((d, i, all) => d.chainId === manifest.chainId
    && all.findIndex(x => sameAddress(x.contracts.factory, d.contracts.factory)) === i);
  requireConstituent(approved.length <= 8, "Too many approved Fusion deployments");
  let result: ConstituentEligibility | undefined;
  const configured = manifest.assets?.find(a => sameAddress(a.address, token));

  // A Fusion share must belong to a configured registry; catalog metadata is not
  // registration. Each issuer's own factory/adapter/executor binding is checked.
  for (const deployment of approved) {
    const isActive = sameAddress(deployment.contracts.factory, manifest.contracts.factory);
    try {
      const binding = isActive ? active : await suite(provider, deployment, block);
      const vaultAddress = await binding.factory.vaultOf(token, binding.at);
      if (vaultAddress === ZeroAddress) continue;
      const vault = new Contract(vaultAddress, VAULT_ABI, provider);
      const [registered, share, factory, funded, key] = await Promise.all([
        binding.factory.isVault(vaultAddress, binding.at), vault.token(binding.at), vault.factory(binding.at), vault.funded(binding.at), vault.pool(binding.at),
      ]);
      requireConstituent(registered && funded && sameAddress(share, token) && sameAddress(factory, deployment.contracts.factory),
        "Invalid Fusion token-to-vault registration");
      result = { token, decimals, source: "fusion", vault: asAddress(vaultAddress), route: null,
        pricingPool: { currency0: asAddress(key.currency0), currency1: asAddress(key.currency1), hooks: asAddress(key.hooks), fee: Number(key.fee), tickSpacing: Number(key.tickSpacing) } };
      break;
    } catch (error) {
      // An unavailable foreign registry grants no provenance, but must not disable
      // unrelated assets of the active deployment. Its own wiring remains fatal.
      if (isActive) throw error;
    }
  }
  if (!result && configured?.assetClass === "stock") {
    requireConstituent(configured.exactTransferReviewed === true && !!configured.issuer?.trim(),
      "This stock needs issuer and exact-transfer review in the active deployment before it can back Fusion");
    result = { token, decimals, source: "stock", issuer: configured.issuer?.trim(), route: null };
    if (configured.routes?.length === 1) {
      // Pricing provenance is useful even for an explicit in-kind draft. A
      // multi-hop basket path cannot be advertised as one QuickBuy pool.
      try {
        await active.executor.validateRoute(configured.routes, manifest.settlementToken, token, active.at);
        const states = await readV4SpotStates(provider, active.manager, configured.routes, block);
        if (states.get(poolIdOf(configured.routes[0]))) result.pricingPool = configured.routes[0];
      } catch { /* The stock remains in-kind-only until its route is usable. */ }
    }
  }
  if (!result) {
    let reason: unknown;
    for (const deployment of approved.filter(d => d.venue === "clanker")) {
      try { result = await assessClankerConstituent(provider, deployment, token, block, [], hints); break; }
      catch (error) { reason = error; }
    }
    if (!result) throw new Error(reason ? errorMessage(reason)
      : "No approved Fusion or Clanker registration, or reviewed stock configuration, for this constituent");
  }

  try {
    let candidate = route ?? (configured?.routes?.length ? configured.routes : undefined);
    if (!candidate && result.pricingPool) {
      const p = result.pricingPool;
      const paired = sameAddress(p.currency0, token) ? p.currency1 : sameAddress(p.currency1, token) ? p.currency0 : undefined;
      if (paired && sameAddress(paired, manifest.settlementToken)) candidate = [p];
      else if (paired) {
        // A reviewed bridge can join a verified native pair, but a V3 display
        // price or public catalog quote never becomes a V4 execution route.
        const bridge = manifest.assets?.find(a => sameAddress(a.address, paired))?.routes;
        if (bridge?.length && bridge.length < 3) candidate = [...bridge, p];
      }
    }
    requireConstituent(candidate?.length, "No reviewed settlement swap route; in-kind transfers still require full simulation");
    await active.executor.validateRoute(candidate, manifest.settlementToken, token, active.at);
    const states = await readV4SpotStates(provider, active.manager, candidate, block);
    requireConstituent(candidate.every(p => states.get(poolIdOf(p))), "Route has an uninitialized pool or no active liquidity");
    result.route = candidate; delete result.routeReason;
    if (result.source === "stock" && candidate.length === 1) result.pricingPool = candidate[0];
  } catch (error) {
    if (isRetryableConstituentError(error)) throw error;
    result.route = null; result.routeReason = errorMessage(error);
  }
  requireConstituent((await provider.getBlock(block.number))?.hash === block.hash, "Constituent snapshot was reorganized");
  return result;
}
