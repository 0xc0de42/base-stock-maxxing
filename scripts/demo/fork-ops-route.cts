import { AbiCoder, Contract, keccak256, toQuantity, ZeroAddress, type JsonRpcProvider } from "ethers";
import { isNativeRoute } from "../../packages/catalog-contracts/src/native-route.js";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import type { RegistrationEvidence } from "../../packages/catalog-contracts/src/fork-operations.js";
import { decodeClankerLaunch } from "../../backend/src/catalog/indexer/events";
import { BASE_FACTORY, BASE_HOOK, LEGACY_REGISTRY } from "../../packages/fusion-read/src/clankerRegistration";
import { parseExecutionRoute, encodeExecutionRoute } from "../../packages/fusion-read/src/executionRoutes";
import { ROUTE_TUPLE } from "../../packages/fusion-read/src/indexAbi";
import { BASE_USDC, BASKET_WETH } from "../../packages/fusion-read/src/routeQuotes";

const coder = AbiCoder.defaultAbiCoder();
const unsupported = err("UNSUPPORTED_POOL" as const);
const invalidLaunch = err("NO_LAUNCH" as const);
const reviewedHook = "0xb429d62f8f3bffb98cdb9569533ea23bf0ba28cc";

type Route = ReturnType<typeof encodeExecutionRoute>;
export function savedRoute(evidence: RegistrationEvidence): Result<Route, "UNSUPPORTED_POOL"> {
  const { token, issuer, digest } = evidence;
  try {
    const route = parseExecutionRoute(evidence.route);
    if (route.kind === "v3") {
      if (
        route.tokens[0] !== BASE_USDC ||
        route.tokens.at(-1)?.toLowerCase() !== token ||
        route.fees.some((fee) => ![100, 500, 3000, 10000].includes(fee)) ||
        (route.fees.length === 2 && (route.tokens[1] !== BASKET_WETH || route.fees[0] !== 100))
      )
        return unsupported;
    } else {
      const eth = isNativeRoute(route.pools, token);
      if (eth && (evidence.fork.policy !== 2 || issuer !== BASE_FACTORY.toLowerCase())) return unsupported;
      const [first] = route.pools;
      const bridge = route.pools.length === 2;
      if (
        bridge && !eth &&
        (first.currency0 !== BASKET_WETH ||
          first.currency1 !== BASE_USDC ||
          first.hooks !== ZeroAddress ||
          first.fee !== 3000 ||
          first.tickSpacing !== 60)
      )
        return unsupported;
      const last = route.pools.at(-1);
      const native = issuer === BASE_FACTORY.toLowerCase();
      const quote = eth ? ZeroAddress : bridge ? BASKET_WETH : BASE_USDC;
      if (
        !last ||
        ![last.currency0, last.currency1].some((value) => value === quote) ||
        ![last.currency0, last.currency1].some((value) => value.toLowerCase() === token) ||
        last.hooks.toLowerCase() !== (native ? BASE_HOOK.toLowerCase() : reviewedHook) ||
        last.fee !== (native ? 0 : 0x800000)
      )
        return unsupported;
    }
    const encoded = encodeExecutionRoute(route);
    return keccak256(coder.encode([ROUTE_TUPLE], [encoded])) === digest ? ok(encoded) : unsupported;
  } catch {
    return unsupported;
  }
}

// The fork has access to the original launch receipt through its own
// pinned upstream. Historical receipts and windowed receipts require the
// same proof. The scan cutoff only limits contiguous index coverage.
export async function verifyLaunch(
  provider: JsonRpcProvider,
  evidence: RegistrationEvidence,
): Promise<Result<void, "NO_LAUNCH" | "BLOCK_REPLACED" | "INDEXING" | "UNSUPPORTED_POOL">> {
  const { fork, launch, token, issuer, positionId, route } = evidence;
  if (launch.blockNumber > fork.pinNumber) return invalidLaunch;
  const id = keccak256(
    coder.encode(
      ["string", "bytes32", "bytes32", "address", "uint256"],
      [fork.scopeId, launch.blockHash, launch.transactionHash, issuer, launch.logIndex],
    ),
  );
  if (id !== launch.eventId) return invalidLaunch;
  const [pin, block, receipt] = await Promise.all([
    provider.getBlock(fork.pinNumber),
    provider.getBlock(launch.blockNumber),
    provider.getTransactionReceipt(launch.transactionHash),
  ]);
  if (!pin || !block || !receipt) return err("INDEXING");
  if (block.hash !== launch.blockHash || pin.hash !== fork.pinHash || receipt.blockHash !== launch.blockHash)
    return err("BLOCK_REPLACED");
  if (
    block.timestamp > pin.timestamp ||
    block.number !== launch.blockNumber ||
    pin.number !== fork.pinNumber ||
    block.transactions[launch.transactionIndex] !== launch.transactionHash ||
    receipt.status !== 1 ||
    receipt.hash !== launch.transactionHash ||
    receipt.index !== launch.transactionIndex ||
    receipt.blockNumber !== launch.blockNumber
  )
    return invalidLaunch;
  const log = receipt.logs.find((entry) => entry.index === launch.logIndex);
  if (
    !log ||
    log.removed ||
    log.blockHash !== launch.blockHash ||
    log.blockNumber !== launch.blockNumber ||
    log.transactionHash !== launch.transactionHash ||
    log.transactionIndex !== launch.transactionIndex
  )
    return invalidLaunch;
  const decoded = decodeClankerLaunch({
    address: log.address,
    data: log.data,
    topics: log.topics,
    blockHash: log.blockHash,
    blockNumber: toQuantity(log.blockNumber),
    transactionHash: log.transactionHash,
    transactionIndex: toQuantity(log.transactionIndex),
    logIndex: toQuantity(log.index),
  });
  if (decoded.kind === "error" || decoded.value.token !== token || decoded.value.factory.toLowerCase() !== issuer)
    return invalidLaunch;
  const event = decoded.value;
  const native = event.version === "v4" || event.version === "v5";
  if (native !== (route.kind === "v4")) return unsupported;
  const attested = event.version === "v0" || event.version === "v1";
  if (
    attested
      ? positionId === "0" || event.positionId.kind !== "some" || event.positionId.value !== positionId
      : positionId !== "0"
  )
    return invalidLaunch;
  if (route.kind === "v4") {
    if (event.pairType.kind !== "some" || event.pairType.value !== (route.pools.length === 1 ? "USDC" : isNativeRoute(route.pools, token) ? "ETH" : "WETH"))
      return unsupported;
  } else if (!attested) {
    const registry = new Contract(issuer, LEGACY_REGISTRY, provider);
    const registered = await registry.deploymentInfoForToken(token);
    if (
      registered.token.toLowerCase() !== token ||
      event.positionId.kind !== "some" ||
      registered.positionId !== BigInt(event.positionId.value)
    )
      return invalidLaunch;
  }
  return ok(undefined);
}
