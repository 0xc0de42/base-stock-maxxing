import { AbiCoder, getAddress, isHexString, MaxUint256, ZeroAddress, ZeroHash } from "ethers";
import type { Address, DeploymentManifest, LaunchDraft, NativeLaunchPlan, VenueContext } from "../types";

export const BANKR_NATIVE_CONFIG = "tuple(uint256 poolShares,int24 expectedStartTick,uint256 curveId,uint24 buyFeePips,uint24 sellFeePips,uint16 holdersBps,uint16 autoLpBps,uint256 devBuyMinOut,bytes32 expectedTermsHash,address expectedToken,bytes32 operatorPayeesHash,tuple(bytes32 nonce,uint256 deadline,bytes signature) authorization,tuple(uint256 priceUsdE18,uint64 observedAt,uint64 expiresAt,bytes signature) priceAttestation)";
const AUTH = "tuple(bytes32 nonce,uint256 deadline,bytes signature)";
const PRICE = "tuple(uint256 priceUsdE18,uint64 observedAt,uint64 expiresAt,bytes signature)";
const EMPTY_AUTH = { nonce: ZeroHash, deadline: "0", signature: "0x" };
const EMPTY_PRICE = { priceUsdE18: "0", observedAt: "0", expiresAt: "0", signature: "0x" };
const coder = AbiCoder.defaultAbiCoder();
export const bankrJson = (value: unknown) => JSON.stringify(value, (_, v) => typeof v === "bigint" ? v.toString() : v);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export class BankrInputError extends Error { readonly code = "INVALID_BANKR_INPUT"; }
function object(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new BankrInputError(`${name} must be an object`);
  return value as Record<string, unknown>;
}
function keys(value: Record<string, unknown>, allowed: string[], name: string) {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new BankrInputError(`Unknown ${name} field: ${key.slice(0, 50)}`);
}
function address(value: unknown, name: string): Address {
  try { if (typeof value === "string" && getAddress(value) !== ZeroAddress) return getAddress(value) as Address; } catch { /* Stable error below. */ }
  throw new BankrInputError(`${name} must be a nonzero EVM address`);
}
function uint(value: unknown, name: string, max = MaxUint256): string {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) value = String(value);
  if (typeof value !== "string" || !/^\d{1,78}$/.test(value) || BigInt(value) > max) throw new BankrInputError(`${name} must be an unsigned integer in raw units`);
  return BigInt(value).toString();
}
function text(value: unknown, name: string, size: number): string {
  if (typeof value !== "string" || !value.trim() || new TextEncoder().encode(value).length > size) throw new BankrInputError(`${name} must contain 1–${size} bytes`);
  return value;
}
function hex(value: unknown, name: string, bytes?: number, maxBytes = 4096): string {
  if (typeof value !== "string" || !isHexString(value, bytes) || value.length % 2 || value.length > 2 + 2 * maxBytes) throw new BankrInputError(`${name} must be bounded hex data`);
  return value;
}

/** Only the operator-owned deployment supplies the factory, quote and supply. */
export function parseBankrPrepareRequest(raw: unknown, manifest: DeploymentManifest) {
  if (manifest.venue !== "bankr") throw new BankrInputError("Bankr preparation requires a configured Bankr deployment");
  const input = object(raw, "request"); keys(input, ["chainId", "factory", "creator", "launch", "bankr"], "request");
  if (input.chainId !== manifest.chainId || address(input.factory, "factory") !== address(manifest.contracts.factory, "Configured factory"))
    throw new BankrInputError("Requested chain or factory differs from the configured Bankr deployment");
  const creator = address(input.creator, "creator"), l = object(input.launch, "launch"), b = object(input.bankr, "bankr");
  keys(l, ["name", "symbol", "metadataURI", "salt", "maxSupply", "seedShares", "minCreatorShares", "quoteBudget", "deadline"], "launch");
  keys(b, ["poolShares", "expectedStartTick", "startFdvUsd", "curveId", "buyFeePips", "sellFeePips", "holdersBps", "autoLpBps", "devBuyMinOut", "authorization", "priceAttestation"], "bankr");
  const cap = uint(manifest.maxSupply, "Configured supply");
  if (BigInt(cap) === 0n || (l.maxSupply != null && uint(l.maxSupply, "maxSupply") !== cap)) throw new BankrInputError("Requested fixed supply differs from the deployment");
  const launch: Record<string, string> = { name: text(l.name, "name", 64), symbol: text(l.symbol, "symbol", 16),
    metadataURI: text(l.metadataURI, "metadata URI", 2048), salt: hex(l.salt, "salt", 32), maxSupply: cap,
    seedShares: uint(l.seedShares, "seedShares"), minCreatorShares: uint(l.minCreatorShares, "minCreatorShares"), quoteBudget: uint(l.quoteBudget ?? "0", "quoteBudget") };
  if (l.deadline != null) launch.deadline = uint(l.deadline, "deadline");
  const bankr: Record<string, unknown> = { poolShares: uint(b.poolShares, "poolShares") };
  const seed = BigInt(launch.seedShares), pool = BigInt(bankr.poolShares as string), minimum = BigInt(launch.minCreatorShares);
  if (pool === 0n || pool > seed || pool >= BigInt(cap) || seed > BigInt(cap) || minimum === 0n || minimum >= seed)
    throw new BankrInputError("Require 0 < poolShares <= seedShares <= supply, poolShares < supply and 0 < minimum creator shares < seedShares");
  if (b.expectedStartTick != null && b.startFdvUsd != null) throw new BankrInputError("Choose initial FDV or an explicit start tick, not both");
  if (b.expectedStartTick != null) {
    if (typeof b.expectedStartTick !== "number" || !Number.isInteger(b.expectedStartTick) || Math.abs(b.expectedStartTick) > 887200 || b.expectedStartTick % 200)
      throw new BankrInputError("Initial tick must be aligned to the native 200-tick grid");
    bankr.expectedStartTick = b.expectedStartTick;
  }
  if (b.startFdvUsd != null) {
    const fdv = typeof b.startFdvUsd === "number" ? String(b.startFdvUsd) : b.startFdvUsd;
    if (typeof fdv !== "string" || !/^\d{1,16}(\.\d{1,8})?$/.test(fdv) || !(Number(fdv) > 0) || Number(fdv) > Number.MAX_SAFE_INTEGER)
      throw new BankrInputError("Initial FDV must be a positive bounded decimal USD value");
    bankr.startFdvUsd = fdv;
  }
  for (const key of ["curveId", "devBuyMinOut"]) if (b[key] != null) bankr[key] = uint(b[key], key);
  for (const key of ["buyFeePips", "sellFeePips"]) if (b[key] != null) {
    bankr[key] = uint(b[key], key, 100_000n);
    if (bankr[key] === "0") throw new BankrInputError(`${key} must be positive`);
  }
  for (const key of ["holdersBps", "autoLpBps"]) bankr[key] = uint(b[key] ?? "0", key, 9999n);
  if (BigInt(bankr.holdersBps as string) + BigInt(bankr.autoLpBps as string) >= 10_000n)
    throw new BankrInputError("Native holder and LP shares must leave a positive vault residual");
  const buyMin = BigInt((bankr.devBuyMinOut as string | undefined) ?? "0"), budget = BigInt(launch.quoteBudget);
  if ((budget === 0n && buyMin !== 0n) || (budget > 0n && buyMin === 0n)) throw new BankrInputError("A launch buy needs a positive minimum output; no buy requires zero minimum");
  if (b.authorization != null) {
    const v = object(b.authorization, "authorization"); keys(v, ["nonce", "deadline", "signature"], "authorization");
    bankr.authorization = { nonce: hex(v.nonce, "authorization nonce", 32), deadline: uint(v.deadline, "authorization deadline"), signature: hex(v.signature, "authorization signature") };
  }
  if (b.priceAttestation != null) {
    const v = object(b.priceAttestation, "priceAttestation"); keys(v, ["priceUsdE18", "observedAt", "expiresAt", "signature"], "priceAttestation");
    bankr.priceAttestation = { priceUsdE18: uint(v.priceUsdE18, "attested price"), observedAt: uint(v.observedAt, "observedAt", (1n << 64n) - 1n),
      expiresAt: uint(v.expiresAt, "expiresAt", (1n << 64n) - 1n), signature: hex(v.signature, "pricing signature") };
  }
  return { factory: manifest.contracts.factory, creator, launch, bankr };
}

export function bankrPrepareRequest(context: VenueContext, draft: LaunchDraft, salt: string) {
  return { chainId: context.manifest.chainId, factory: context.manifest.contracts.factory, creator: context.account,
    launch: { name: draft.name, symbol: draft.symbol, metadataURI: draft.metadataURI, salt, maxSupply: context.manifest.maxSupply,
      seedShares: draft.seedShares, minCreatorShares: draft.minCreatorShares, quoteBudget: draft.quoteBudget, deadline: draft.deadline }, bankr: draft.venueOptions };
}

/** Verify every user-controlled field before common code constructs a transaction. */
export function decodeBankrPlanResponse(raw: unknown, context: VenueContext, draft: LaunchDraft, salt: string): NativeLaunchPlan {
  const r = object(raw, "report"), a = object(r.addresses, "addresses"), c = object(r.fusionConfig, "launch config");
  if (r.mode !== "read-only" || r.broadcast !== false || r.fullCreationSimulation !== false || r.readyForSubmission !== false)
    throw new BankrInputError("Unexpected Bankr planner execution status");
  if (Number(r.chainId) !== context.manifest.chainId || address(r.factory, "factory") !== getAddress(context.manifest.contracts.factory)
    || address(r.creator, "creator") !== getAddress(context.account) || address(a.adapter, "adapter") !== getAddress(context.manifest.contracts.adapter)
    || address(a.quote, "quote") !== getAddress(context.manifest.settlementToken)) throw new BankrInputError("Bankr plan belongs to a different deployment or creator");
  const config = { name: text(c.name, "name", 64), symbol: text(c.symbol, "symbol", 16), metadataURI: text(c.metadataURI, "metadata URI", 2048),
    salt: hex(c.salt, "salt", 32) as `0x${string}`, maxSupply: BigInt(uint(c.maxSupply, "maxSupply")), seedShares: BigInt(uint(c.seedShares, "seedShares")),
    minCreatorShares: BigInt(uint(c.minCreatorShares, "minCreatorShares")), quoteBudget: BigInt(uint(c.quoteBudget, "quoteBudget")),
    deadline: BigInt(uint(c.deadline, "deadline")), protocolData: hex(c.protocolData, "native configuration", undefined, 16_384) as `0x${string}` };
  if (config.name !== draft.name || config.symbol !== draft.symbol || config.metadataURI !== draft.metadataURI || !same(config.salt, salt)
    || config.maxSupply !== BigInt(context.manifest.maxSupply) || config.seedShares !== draft.seedShares || config.minCreatorShares !== draft.minCreatorShares
    || config.quoteBudget !== draft.quoteBudget || (draft.deadline != null && config.deadline !== draft.deadline)) throw new BankrInputError("Bankr planner changed the requested Fusion fields");
  const n = coder.decode([BANKR_NATIVE_CONFIG], config.protocolData)[0];
  for (const key of ["poolShares", "curveId", "buyFeePips", "sellFeePips", "holdersBps", "autoLpBps", "devBuyMinOut", "expectedStartTick"])
    if (draft.venueOptions[key] != null && BigInt(String(draft.venueOptions[key])) !== n[key]) throw new BankrInputError(`Bankr planner changed ${key}`);
  for (const key of ["curveId", "holdersBps", "autoLpBps", "devBuyMinOut"])
    if (draft.venueOptions[key] == null && n[key] !== 0n) throw new BankrInputError(`Bankr planner changed the default ${key}`);
  if (coder.encode([AUTH], [n.authorization]) !== coder.encode([AUTH], [draft.venueOptions.authorization ?? EMPTY_AUTH])
    || coder.encode([PRICE], [n.priceAttestation]) !== coder.encode([PRICE], [draft.venueOptions.priceAttestation ?? EMPTY_PRICE]))
    throw new BankrInputError("Bankr planner changed supplied authorization or pricing attestation");
  if (draft.venueOptions.startFdvUsd != null) {
    const placement = object(object(r.preflight, "preflight").startPlacement, "price placement");
    if (Number(placement.targetFdvUsd) !== Number(draft.venueOptions.startFdvUsd) || BigInt(String(placement.tick)) !== n.expectedStartTick)
      throw new BankrInputError("Bankr planner changed the initial FDV placement");
  }
  if (!Array.isArray(r.blockers)) throw new BankrInputError("Bankr planner omitted readiness blockers");
  const blockers = r.blockers.map(value => { const i = object(value, "blocker"); return { code: text(i.code, "blocker code", 100), message: typeof i.detail === "string" ? i.detail : bankrJson(i.detail) }; });
  const resolved = r.resolved == null ? null : object(r.resolved, "resolved terms");
  const token = resolved ? address(resolved.predictedToken, "predicted token") : ZeroAddress as Address;
  if (resolved && (!same(token, n.expectedToken) || !same(hex(resolved.resolvedHash, "resolved hash", 32), n.expectedTermsHash)))
    throw new BankrInputError("Bankr token and terms pins differ from the launch configuration");
  if (n.expectedToken === ZeroAddress || n.expectedTermsHash === ZeroHash) blockers.push({ code: "UNRESOLVED_NATIVE_PINS", message: "Native launch identity or terms are unresolved" });
  const number = Number(r.blockNumber), timestamp = Number(r.blockTimestamp), hash = hex(r.blockHash, "block hash", 32);
  if (!Number.isSafeInteger(number) || number < 0 || !Number.isSafeInteger(timestamp) || timestamp < 0) throw new BankrInputError("Invalid Bankr planning snapshot");
  if (draft.deadline == null && config.deadline !== BigInt(timestamp) + 1800n) throw new BankrInputError("Bankr planner changed the default launch deadline");
  return { venue: "bankr", chainId: context.manifest.chainId, factory: getAddress(context.manifest.contracts.factory) as Address,
    creator: getAddress(context.account) as Address, block: { number, timestamp, hash }, launchConfig: config,
    predictedVault: address(a.vault, "predicted vault"), predictedToken: token, nativeValue: 0n, blockers,
    warnings: [{ code: "FULL_CREATION_NOT_SIMULATED", message: "Native terms are prepared. Full Fusion creation still needs balances, approvals and simulation." }],
    details: { preflight: r.preflight, nativeParams: r.nativeParams, resolved: r.resolved, nativeConfig: r.bankrConfig,
      nativeTermsHashForAuthorization: r.nativeTermsHashForAuthorization, authorizationDigest: r.authorizationDigest, source: r.source } };
}
