import { assertNever, err, ok, type Result } from "@fusion/catalog-contracts";
import { encodeFunctionData, parseAbi, type Address, type Hex } from "viem";
import { z } from "zod";
import { contractAddress } from "../src/sources.js";

const asset = contractAddress;
const query = z.discriminatedUnion("method", [
  z.strictObject({ method: z.enum(["totalSupply", "cashBalance", "closed", "totalOwed", "assetKind"]), asset }),
  z.strictObject({ method: z.enum(["balanceOf", "collateralBalance"]), asset, argument: contractAddress }),
]);
export const queries = z.array(query).max(2048);
export type ObservationQuery = z.output<typeof query>;
export type Measurement = Result<bigint, { code: "EMPTY_RESULT" | "REVERTED" | "INVALID_RESULT" | "BATCH_LIMIT" }>;
export interface Observation {
  readonly query: ObservationQuery;
  readonly source: Address;
  readonly value: Measurement;
}

const abi = parseAbi([
  "function totalSupply() view returns (uint256)",
  "function cashBalance() view returns (uint256)",
  "function closed() view returns (bool)",
  "function totalOwed() view returns (uint256)",
  "function assetKind(address) view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
  "function collateralBalance(address) view returns (uint256)",
]);

export function argument(query: ObservationQuery): Address | null {
  if (query.method === "assetKind") return query.asset;
  return "argument" in query ? query.argument : null;
}

// Only compile these caller-independent ABI reads. The executor is selected
// from the verified manifest. No input can supply a selector or calldata.
export function compile(
  query: ObservationQuery,
  executor: Address,
): { target: Address; callData: Hex; allowFailure: true } {
  const { asset, method } = query;
  const common = { target: asset, allowFailure: true } as const;
  switch (method) {
    case "totalSupply":
    case "closed":
    case "cashBalance":
    case "totalOwed":
      return { ...common, callData: encodeFunctionData({ abi, functionName: method }) };
    case "balanceOf":
    case "collateralBalance":
      return { ...common, callData: encodeFunctionData({ abi, functionName: method, args: [query.argument] }) };
    case "assetKind":
      return {
        ...common,
        target: executor,
        callData: encodeFunctionData({ abi, functionName: method, args: [asset] }),
      };
    default:
      return assertNever(method);
  }
}

export function measurement(query: ObservationQuery, entry: { success: boolean; returnData: Hex }): Measurement {
  if (!entry.success) return err({ code: "REVERTED" });
  if (entry.returnData === "0x") return err({ code: "EMPTY_RESULT" });
  if (!/^0x[a-f0-9]{64}$/i.test(entry.returnData)) return err({ code: "INVALID_RESULT" });
  const value = BigInt(entry.returnData);
  if ((query.method === "assetKind" && value > 3n) || (query.method === "closed" && value > 1n))
    return err({ code: "INVALID_RESULT" });
  return ok(value);
}

// The old stock route contract is all-or-nothing. An unreadable policy
// decision cannot be interpreted as a stock being unsupported.
export function stockRoutes(
  stocks: readonly Address[],
  observations: readonly Observation[],
): Result<ReadonlySet<Address>, { code: "ROUTES_UNAVAILABLE" }> {
  const kinds = new Map<Address, Measurement>();
  for (const { query, value } of observations) if (query.method === "assetKind") kinds.set(query.asset, value);
  const accepted = new Set<Address>();
  for (const stock of stocks) {
    const kind = kinds.get(stock);
    if (kind?.kind !== "ok") return err({ code: "ROUTES_UNAVAILABLE" });
    if (kind.value === 1n) accepted.add(stock);
  }
  return ok(accepted);
}
