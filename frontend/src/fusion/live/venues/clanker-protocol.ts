import { ANVIL_CHAIN_ID } from "../../../config/constants";
import { encodeExecutionRoute, parseExecutionRoute } from "../executionRoutes";
import { AbiCoder, getAddress, isHexString, keccak256, toUtf8Bytes, ZeroAddress } from "ethers";
import type { Address, DeploymentManifest, Hex, LaunchDraft, NativeLaunchPlan, ReadinessIssue } from "../types";

export const CLANKER_SCALE = 100_000_000n;
export const CLANKER_OPTIONS_TYPE =
  "tuple(uint8 version,uint32 buyTaxRate,uint32 sellTaxRate,uint32 dividendAllocationShare,uint256 minimumDividendHolding,uint64 expectedConfigVersion,uint64 expectedQuoteRevision,int24 expectedStartTick,bool antiSnipeEnabled,bool metadataEditable)";
export const MAX_MINING_ATTEMPTS = 262_144;
const MAX256 = (1n << 256n) - 1n;
const MAX128 = (1n << 128n) - 1n;
const MAX64 = (1n << 64n) - 1n;

export class ClankerInputError extends Error {
  readonly code = "CLANKER_INPUT";
}
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new ClankerInputError(message);
}
function object(value: unknown, label: string): Record<string, unknown> {
  check(value !== null && typeof value === "object" && !Array.isArray(value), `${label} must be an object.`);
  return value as Record<string, unknown>;
}
function keys(value: Record<string, unknown>, allowed: string[], label: string): void {
  const accepted = new Set(allowed);
  for (const key of Object.keys(value)) check(accepted.has(key), `${label} contains unsupported field ${key}.`);
}
export function clankerAddress(value: unknown, label: string): Address {
  check(typeof value === "string", `${label} must be an address.`);
  let result: string;
  try {
    result = getAddress(value);
  } catch {
    throw new ClankerInputError(`${label} must be a valid address.`);
  }
  check(result !== ZeroAddress, `${label} cannot be zero.`);
  return result as Address;
}
function amount(value: unknown, label: string, maximum = MAX256, positive = false): string {
  check(typeof value === "string" && /^\d{1,78}$/.test(value), `${label} must be a raw-unit decimal string.`);
  const n = BigInt(value);
  check(n <= maximum && (!positive || n > 0n), `${label} is out of range.`);
  return n.toString();
}
function small(value: unknown, label: string, minimum: number, maximum: number): number {
  check(
    typeof value === "number" && Number.isSafeInteger(value) && value >= minimum && value <= maximum,
    `${label} must be an integer between ${minimum} and ${maximum}.`,
  );
  return value;
}
function text(value: unknown, label: string, maximum: number, required = false): string {
  check(
    typeof value === "string" && toUtf8Bytes(value).length <= maximum && !value.includes("\0"),
    `${label} is invalid or too long.`,
  );
  check(!required || value.trim().length > 0, `${label} is required.`);
  return value;
}
function flag(value: unknown, label: string, fallback = false): boolean {
  if (value === undefined) return fallback;
  check(typeof value === "boolean", `${label} must be true or false.`);
  return value;
}
function rate(value: unknown, label: string, maximum: bigint): string {
  if (typeof value === "number") {
    check(Number.isSafeInteger(value) && value >= 0, `${label} is invalid.`);
    value = value.toString();
  }
  return amount(value, label, maximum);
}

/** Stable input binding; only integer amounts cross the HTTP boundary. */
export function clankerJson(value: unknown): string {
  const stable = (v: unknown): unknown => {
    if (typeof v === "bigint") return v.toString();
    if (Array.isArray(v)) return v.map(stable);
    if (v && typeof v === "object")
      return Object.fromEntries(
        Object.entries(v)
          .filter(([, x]) => x !== undefined)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, x]) => [k, stable(x)]),
      );
    return v;
  };
  return JSON.stringify(stable(value));
}
export function clankerRequestHash(value: unknown): Hex {
  return keccak256(toUtf8Bytes(clankerJson(value))) as Hex;
}

export interface ClankerPrepareRequest {
  creator: Address;
  expectedFactory: Address;
  chainId: number;
  draft: unknown;
}
export interface ParsedClankerRequest {
  creator: Address;
  requestHash: Hex;
  config: Record<string, unknown>;
}

/** Server entry: addresses, RPC and file paths can never be selected by the body. */
export function parseClankerPrepareRequest(input: unknown, manifest: DeploymentManifest): ParsedClankerRequest {
  const body = object(input, "request");
  keys(body, ["creator", "expectedFactory", "chainId", "draft"], "request");
  check(manifest.venue === "clanker", "This deployment does not serve Clanker launches.");
  check(body.chainId === manifest.chainId, "Selected chain differs from the configured deployment.");
  const creator = clankerAddress(body.creator, "creator");
  const expectedFactory = clankerAddress(body.expectedFactory, "expectedFactory");
  check(
    expectedFactory.toLowerCase() === manifest.contracts.factory.toLowerCase(),
    "Selected factory differs from the configured deployment.",
  );
  const d = object(body.draft, "draft");
  keys(
    d,
    [
      "name",
      "symbol",
      "metadataURI",
      "salt",
      "seedShares",
      "minCreatorShares",
      "quoteBudget",
      "deadline",
      "basket",
      "revenue",
      "mode",
      "maxQuote",
      "venueOptions",
    ],
    "draft",
  );
  const options = object(d.venueOptions, "venueOptions");
  keys(
    options,
    [
      "version",
      "buyTaxRate",
      "sellTaxRate",
      "dividendAllocationShare",
      "minimumDividendHolding",
      "expectedConfigVersion",
      "expectedQuoteRevision",
      "expectedStartTick",
      "antiSnipeEnabled",
      "metadataEditable",
      "miningStartNonce",
      "miningMaxIterations",
    ],
    "venueOptions",
  );
  const nativeOptions: Record<string, unknown> = {
    version: options.version === undefined ? 1 : small(options.version, "version", 1, 1),
    buyTaxRate: rate(options.buyTaxRate, "buyTaxRate", CLANKER_SCALE),
    sellTaxRate: rate(options.sellTaxRate, "sellTaxRate", CLANKER_SCALE),
    dividendAllocationShare: rate(
      options.dividendAllocationShare ?? "0",
      "dividendAllocationShare",
      CLANKER_SCALE - 1n,
    ),
    minimumDividendHolding: amount(options.minimumDividendHolding ?? "0", "minimumDividendHolding"),
    antiSnipeEnabled: flag(options.antiSnipeEnabled, "antiSnipeEnabled"),
    metadataEditable: flag(options.metadataEditable, "metadataEditable"),
  };
  check(
    BigInt(nativeOptions.dividendAllocationShare as string) !== 0n || nativeOptions.minimumDividendHolding === "0",
    "Disabled dividends require a zero minimum holding.",
  );
  for (const key of ["expectedConfigVersion", "expectedQuoteRevision"])
    if (options[key] !== undefined) nativeOptions[key] = amount(options[key], key, MAX64);
  if (options.expectedStartTick !== undefined)
    nativeOptions.expectedStartTick = small(options.expectedStartTick, "expectedStartTick", -8_388_608, 8_388_607);

  const b = object(d.basket, "basket");
  keys(b, ["assets", "amounts", "routes", "executionRoutes"], "basket");
  check(Array.isArray(b.assets) && b.assets.length > 0 && b.assets.length <= 10, "Basket needs one to ten assets.");
  check(
    Array.isArray(b.amounts) &&
      Array.isArray(b.routes) &&
      b.amounts.length === b.assets.length &&
      b.routes.length === b.assets.length,
    "Basket assets, amounts and routes must have matching lengths.",
  );
  const assets = b.assets.map((a, i) => clankerAddress(a, `basket.assets[${i}]`));
  assets.forEach((a, i) =>
    check(i === 0 || BigInt(a) > BigInt(assets[i - 1]), "Basket assets must be strictly sorted and unique."),
  );
  const amounts = b.amounts.map((a, i) => amount(a, `basket.amounts[${i}]`, MAX256, true));
  const routes = b.routes.map((path, i) => {
    check(Array.isArray(path) && path.length <= 3, `basket.routes[${i}] allows at most three hops.`);
    return path.map((item, j) => {
      const p = object(item, `route ${i}/${j}`);
      keys(p, ["currency0", "currency1", "fee", "tickSpacing", "hooks"], `route ${i}/${j}`);
      const c0 = clankerAddress(p.currency0, "currency0");
      const c1 = clankerAddress(p.currency1, "currency1");
      check(BigInt(c0) < BigInt(c1), "Pool currencies must be strictly sorted.");
      let hooks: string;
      try {
        hooks = getAddress(p.hooks as string);
      } catch {
        throw new ClankerInputError("Invalid hook address.");
      }
      return {
        currency0: c0,
        currency1: c1,
        fee: small(p.fee, "fee", 0, 0xffffff),
        tickSpacing: small(p.tickSpacing, "tickSpacing", 1, 8_388_607),
        hooks,
      };
    });
  });
  let executionRoutes: ReturnType<typeof encodeExecutionRoute>[] | undefined;
  if (b.executionRoutes !== undefined) {
    check(
      manifest.executionVersion === 2 && d.mode === "withQuote",
      "Typed routes require a version 2 quote-funded deployment.",
    );
    check(
      Array.isArray(b.executionRoutes) && b.executionRoutes.length === assets.length,
      "Typed route count differs from basket.",
    );
    try {
      executionRoutes = b.executionRoutes.map(parseExecutionRoute).map(encodeExecutionRoute);
    } catch (error) {
      throw new ClankerInputError(error instanceof Error ? error.message : "Invalid typed route");
    }
  }
  const r = object(d.revenue, "revenue");
  keys(r, ["denominator", "accumulation", "retirement", "minStrategyQuote"], "revenue");
  const revenue = {
    denominator: small(r.denominator, "revenue.denominator", 1, 10000),
    accumulation: small(r.accumulation, "revenue.accumulation", 0, 10000),
    retirement: small(r.retirement, "revenue.retirement", 0, 10000),
    minStrategyQuote: amount(r.minStrategyQuote, "revenue.minStrategyQuote"),
  };
  const strategy = revenue.accumulation + revenue.retirement;
  check(
    strategy <= revenue.denominator &&
      (strategy === 0 ? revenue.minStrategyQuote === "0" : BigInt(revenue.minStrategyQuote) > 0n),
    "Revenue weights or minimum strategy quote are inconsistent.",
  );
  check(d.mode === "inKind" || d.mode === "withQuote", "mode must be inKind or withQuote.");
  const config: Record<string, unknown> = {
    creator,
    factory: manifest.contracts.factory,
    name: text(d.name, "name", 128, true),
    symbol: text(d.symbol, "symbol", 32, true),
    metadataURI: text(d.metadataURI, "metadataURI", 4096),
    seedShares: amount(d.seedShares, "seedShares", MAX256, true),
    minCreatorShares: amount(d.minCreatorShares, "minCreatorShares", MAX256, true),
    quoteBudget: amount(d.quoteBudget, "quoteBudget", MAX128, true),
    basket: { assets, amounts, routes, ...(executionRoutes && { executionRoutes }) },
    revenue,
    mode: d.mode,
    options: nativeOptions,
    maxSaltIterations:
      options.miningMaxIterations === undefined
        ? MAX_MINING_ATTEMPTS
        : small(options.miningMaxIterations, "miningMaxIterations", 1, MAX_MINING_ATTEMPTS),
    saltStartNonce: amount(options.miningStartNonce ?? "0", "miningStartNonce"),
    simulate: false,
  };
  const cap = BigInt(amount(manifest.maxSupply, "deployed maximum supply", MAX256, true));
  const seed = BigInt(config.seedShares as string),
    minimum = BigInt(config.minCreatorShares as string);
  check(
    seed <= cap && minimum < seed,
    "Initial shares must not exceed the fixed cap; minimum creator shares must be below initial shares.",
  );
  check(cap - seed + minimum <= MAX128, "Required native launch purchase exceeds uint128.");
  check(
    BigInt(nativeOptions.minimumDividendHolding as string) <= cap,
    "Minimum dividend holding exceeds the fixed cap.",
  );
  if (d.deadline !== undefined) config.deadline = amount(d.deadline, "deadline", MAX64, true);
  if (d.salt !== undefined) {
    check(isHexString(d.salt, 32), "salt must be exactly 32 bytes.");
    config.salt = d.salt;
  }
  if (d.mode === "withQuote") config.maxQuote = amount(d.maxQuote, "maxQuote", MAX256, true);
  else check(d.maxQuote === undefined, "maxQuote applies only to quote-funded creation.");
  return {
    creator,
    config,
    requestHash: clankerRequestHash({ chainId: manifest.chainId, factory: expectedFactory, creator, config }),
  };
}

const deferred = new Set(["LAUNCH_NOT_SIMULATED", "TOKEN_ALLOWANCE", "TOKEN_BALANCE", "NATIVE_BALANCE"]);
/** Keep funding and simulation prerequisites separate from native policy blockers. */
export function nativePlanFromClankerPlanner(
  raw: Record<string, unknown>,
  manifest: DeploymentManifest,
  request: ParsedClankerRequest,
): NativeLaunchPlan {
  const prediction = object(raw.prediction, "planner prediction");
  const launch = object(raw.launchConfig, "planner launchConfig");
  const snapshot = object(raw.snapshot, "planner snapshot");
  const economics = object(raw.economics, "planner economics");
  const blockers = (raw.blockers as ReadinessIssue[]).filter(
    (issue) => !deferred.has(issue.code) && !(manifest.chainId === ANVIL_CHAIN_ID && issue.code === "NOT_BASE"),
  );
  const warnings = [...(raw.warnings as ReadinessIssue[]), ...((raw.strategyBlockers as ReadinessIssue[]) ?? [])];
  if (manifest.chainId === ANVIL_CHAIN_ID)
    warnings.push({
      code: "LOCAL_MOCK_ONLY",
      message: "Local development network; this plan is not a Base mainnet launch.",
    });
  return {
    venue: "clanker",
    chainId: manifest.chainId,
    factory: manifest.contracts.factory,
    creator: request.creator,
    block: { number: Number(snapshot.number), hash: String(snapshot.hash), timestamp: Number(snapshot.timestamp) },
    launchConfig: {
      name: String(launch.name),
      symbol: String(launch.symbol),
      metadataURI: String(launch.metadataURI),
      salt: launch.salt as Hex,
      maxSupply: BigInt(String(launch.maxSupply)),
      seedShares: BigInt(String(launch.seedShares)),
      minCreatorShares: BigInt(String(launch.minCreatorShares)),
      quoteBudget: BigInt(String(launch.quoteBudget)),
      deadline: BigInt(String(launch.deadline)),
      protocolData: launch.protocolData as Hex,
    },
    predictedVault: prediction.vault as Address,
    predictedToken: prediction.token as Address,
    nativeValue: BigInt(String(economics.requiredNativeLaunchFeeWei)),
    blockers,
    warnings,
    details: {
      requestHash: request.requestHash,
      economics,
      native: raw.native,
      options: raw.optionsV5,
      prediction,
      unsignedTransaction: raw.unsignedTransaction,
      requiredApprovals: raw.requiredApprovals,
      deferredFundingIssues: (raw.blockers as ReadinessIssue[]).filter((issue) => deferred.has(issue.code)),
      strategyBlockers: raw.strategyBlockers,
      fullCreationSimulationRequired: true,
    },
  };
}

/** Hydrate the HTTP result and reject a response that changes the wallet's intent. */
export function hydrateClankerPlan(
  value: unknown,
  manifest: DeploymentManifest,
  creator: Address,
  draft: LaunchDraft,
): NativeLaunchPlan {
  const p = object(value, "plan");
  check(p.venue === "clanker" && p.chainId === manifest.chainId, "Preparation returned a different venue or chain.");
  check(
    String(p.factory).toLowerCase() === manifest.contracts.factory.toLowerCase() &&
      String(p.creator).toLowerCase() === creator.toLowerCase(),
    "Preparation returned a different creator or factory.",
  );
  const c = object(p.launchConfig, "launchConfig");
  for (const key of ["name", "symbol", "metadataURI"] as const)
    check(c[key] === draft[key], `Preparation changed ${key}.`);
  for (const key of ["seedShares", "minCreatorShares", "quoteBudget"] as const)
    check(amount(c[key], key) === draft[key].toString(), `Preparation changed ${key}.`);
  check(
    amount(c.maxSupply, "maxSupply") === BigInt(manifest.maxSupply).toString(),
    "Preparation changed the deployed maximum supply.",
  );
  check(
    isHexString(c.salt, 32) && isHexString(c.protocolData) && (c.protocolData as string).length === 642,
    "Invalid native salt or options encoding.",
  );
  if (draft.salt !== undefined) check(c.salt === draft.salt, "Preparation changed the chosen salt.");
  const block = object(p.block, "block");
  const timestamp = small(block.timestamp, "block timestamp", 1, Number.MAX_SAFE_INTEGER);
  const deadline = BigInt(amount(c.deadline, "deadline", MAX64));
  check(deadline > BigInt(timestamp), "Preparation has already expired at its snapshot.");
  if (draft.deadline !== undefined) check(deadline === draft.deadline, "Preparation changed the chosen deadline.");
  else check(deadline <= BigInt(timestamp + 3600), "Preparation supplied an excessive default deadline.");
  const [options] = AbiCoder.defaultAbiCoder().decode([CLANKER_OPTIONS_TYPE], c.protocolData as string);
  check(options.version === 1n, "Unsupported native options version.");
  for (const key of ["buyTaxRate", "sellTaxRate", "dividendAllocationShare", "minimumDividendHolding"])
    check(options[key] === BigInt(String(draft.venueOptions[key] ?? "0")), `Preparation changed native ${key}.`);
  for (const key of ["antiSnipeEnabled", "metadataEditable"])
    check(options[key] === (draft.venueOptions[key] ?? false), `Preparation changed native ${key}.`);
  for (const key of ["expectedConfigVersion", "expectedQuoteRevision", "expectedStartTick"])
    if (draft.venueOptions[key] !== undefined)
      check(options[key] === BigInt(String(draft.venueOptions[key])), `Preparation changed ${key}.`);
  check(Array.isArray(p.blockers) && Array.isArray(p.warnings), "Preparation omitted readiness information.");
  return {
    venue: "clanker",
    chainId: manifest.chainId,
    factory: manifest.contracts.factory,
    creator,
    block: {
      number: small(block.number, "block number", 0, Number.MAX_SAFE_INTEGER),
      hash: String(block.hash),
      timestamp,
    },
    launchConfig: {
      name: draft.name,
      symbol: draft.symbol,
      metadataURI: draft.metadataURI,
      salt: c.salt as Hex,
      maxSupply: BigInt(String(c.maxSupply)),
      seedShares: draft.seedShares,
      minCreatorShares: draft.minCreatorShares,
      quoteBudget: draft.quoteBudget,
      deadline,
      protocolData: c.protocolData as Hex,
    },
    predictedVault: clankerAddress(p.predictedVault, "predicted vault"),
    predictedToken: clankerAddress(p.predictedToken, "predicted token"),
    nativeValue: BigInt(amount(p.nativeValue, "native value")),
    blockers: p.blockers as ReadinessIssue[],
    warnings: p.warnings as ReadinessIssue[],
    details: p.details as Record<string, unknown> | undefined,
  };
}
