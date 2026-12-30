import { isDeepStrictEqual } from "node:util";
import { encodeAbiParameters, keccak256, zeroAddress, type Address } from "viem";
import { localVerifier, verifierLeaseMs, type ForkProfile } from "../../catalog-contracts/src/fork-operations.js";
import { isNativeRoute } from "../../catalog-contracts/src/native-route.js";
import type { CheckTask, InputTask } from "../../catalog-contracts/src/route-evidence.js";
import { routesAbi, policyIssuers } from "../src/route-proof.js";
import { activeExecutor } from "../src/sources.js";
import type { ReaderConfig } from "./manifest.js";
import type { VerifiedHead } from "./verification.js";

export const usdc = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
export const weth = "0x4200000000000000000000000000000000000006";
export const v3Factory = "0x33128a8fc17869897dce68ed026d694621f6fdfd";
export const manager = "0x498581ff718922c3f8e6a244956af099b2652b2b";
export const v4Hook = "0xb429d62f8f3bffb98cdb9569533ea23bf0ba28cc";
export const nativeHook = "0x5e320ea6278107968c119942e57d876c5f922acc";
export const spacing = new Map([
  [100, 1],
  [500, 10],
  [3000, 60],
  [10000, 200],
]);

export type Path = CheckTask["route"];
export type Key = Extract<Path, { kind: "v4" }>["pools"][number];
const tuple = routesAbi[0].inputs[2];

export function bound(config: ReaderConfig, head: VerifiedHead, task: InputTask): boolean {
  const { manifest } = config;
  const source = activeExecutor(manifest.sources);
  if (
    !source ||
    source.verifier !== localVerifier ||
    manifest.profile === "fixture" ||
    manifest.sources[0].settlementToken !== usdc ||
    task.blockNumber !== Number(head.number) ||
    source.deploymentBlock <= manifest.pin.blockNumber ||
    config.chainId !== 31337
  )
    return false;
  const fork: ForkProfile = {
    scopeId: config.scopeId,
    generationId: config.generationId,
    runtimeGeneration: manifest.runtimeGeneration,
    ...(source.policy === 2 && { policy: source.policy }),
    profile: manifest.profile,
    chainId: 31337,
    instanceId: config.instanceId,
    pinNumber: manifest.pin.blockNumber,
    pinHash: manifest.pin.blockHash,
    deploymentHash: manifest.sources[0].anchorHash,
    factory: source.factory,
    executor: source.executor,
    headHash: head.hash,
  };
  return isDeepStrictEqual(task.fork, fork);
}

export function permitted(task: InputTask): boolean {
  return task.token !== usdc && task.token !== weth && policyIssuers[task.version].toLowerCase() === task.issuer;
}

export function ready(task: CheckTask, now: number): boolean {
  const proof = task.readiness;
  return (
    proof !== null &&
    task.fork.profile !== "demo" &&
    proof.binding.verifier === localVerifier &&
    isDeepStrictEqual(task.fork, proof.binding.fork) &&
    proof.observedAtMs <= now &&
    proof.expiresAtMs > now &&
    proof.expiresAtMs - proof.observedAtMs <= verifierLeaseMs
  );
}

export function ordered(a: Address, b: Address) {
  return BigInt(a) < BigInt(b) ? { currency0: a, currency1: b } : { currency0: b, currency1: a };
}
export function poolId(pool: Key) {
  return keccak256(
    encodeAbiParameters(tuple.components[1].components, [
      pool.currency0,
      pool.currency1,
      pool.fee,
      pool.tickSpacing,
      pool.hooks,
    ]),
  );
}
export function routeTuple(path: Path) {
  return path.kind === "v3"
    ? { protocol: 1, tokens: path.tokens, fees: path.fees, v4: [] }
    : { protocol: 0, tokens: [], fees: [], v4: path.pools };
}
function validPath(task: InputTask, path: Path, digest: string): boolean {
  const { version, token, paired } = task;
  const count = path.kind === "v3" ? path.fees.length : path.pools.length;
  const native = path.kind === "v4" && isNativeRoute(path.pools, token);
  if (native && (task.fork.policy !== 2 || version !== "v5" || paired !== zeroAddress || task.poolId === null))
    return false;
  const quote = native ? zeroAddress : count === 1 ? usdc : weth;
  if (paired !== null && paired !== quote) return false;
  if (path.kind === "v3") {
    const { tokens, fees } = path;
    if (
      version === "v4" ||
      version === "v5" ||
      tokens.length !== count + 1 ||
      tokens[0] !== usdc ||
      tokens[count] !== token ||
      (count === 2 && (tokens[1] !== weth || fees[0] !== 100)) ||
      !fees.every((fee) => spacing.has(fee))
    )
      return false;
    if (task.position) {
      const pair = ordered(token, quote);
      if (
        task.position.token0 !== pair.currency0 ||
        task.position.token1 !== pair.currency1 ||
        task.position.fee !== fees[count - 1]
      )
        return false;
    }
  } else {
    if (version !== "v4" && version !== "v5") return false;
    const first = path.pools[0];
    if (
      count === 2 &&
      !native &&
      (first.currency0 !== weth ||
        first.currency1 !== usdc ||
        first.fee !== 3000 ||
        first.tickSpacing !== 60 ||
        first.hooks !== zeroAddress)
    )
      return false;
    const last = path.pools[count - 1];
    const pair = ordered(token, quote);
    if (
      last.currency0 !== pair.currency0 ||
      last.currency1 !== pair.currency1 ||
      last.tickSpacing <= 0 ||
      last.tickSpacing > 32767 ||
      last.hooks !== (version === "v5" ? nativeHook : v4Hook) ||
      last.fee !== (version === "v5" ? 0 : 0x800000) ||
      (task.poolId !== null && task.poolId !== poolId(last))
    )
      return false;
  }
  return keccak256(encodeAbiParameters([tuple], [routeTuple(path)])) === digest;
}

export function validRegistration(task: InputTask) {
  const reg = task.registration;
  return (
    reg !== null &&
    (task.version === "v5") === (reg.positionId === "0") &&
    (task.positionId === null || task.positionId === reg.positionId) &&
    validPath(task, reg.route, reg.digest)
  );
}

export function validSavedPath(task: CheckTask) {
  const { registration, route, poolRefs, positionId, attestationPositionId } = task;
  const attested = task.version === "v0" || task.version === "v1";
  if (attested ? attestationPositionId === "0" || attestationPositionId !== positionId : attestationPositionId !== "0")
    return false;
  if (registration && (registration.digest !== task.digest || !validRegistration(task))) return false;
  if (!validPath(task, route, task.digest)) return false;
  if (route.kind === "v4")
    return poolRefs.length === route.pools.length && route.pools.every((pool, i) => poolId(pool) === poolRefs[i]);
  // The reader's saved_route view additionally requires each address to agree
  // with route_input from the canonical factory lookup for this discovery.
  return (
    poolRefs.length === route.fees.length &&
    new Set(poolRefs).size === poolRefs.length &&
    poolRefs.every((ref) => ref.length === 42)
  );
}
