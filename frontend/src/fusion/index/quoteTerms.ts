import { err, ok, type Result } from "@fusion/catalog-contracts";
import { Interface } from "ethers";
import { validWeights } from "../live/strategyReview";
import type { Address } from "../live/types";
import {
  hashValue,
  parseAddress,
  parseTokenAmount,
  sameAddress,
  type AmountFailure,
  type InputFailure,
} from "../live/units";
import { FACTORY_INTERFACES, INDEX_VAULT_ABI } from "./abi";
import { type PreviewFailure } from "./basketPreview";
import { type SizingFailure } from "./basketSizing";
import { strategyFeeQuote, vaultFeeQuote, vaultFeeConfig, type VaultFeePolicy } from "./feePolicy";
import { isForkMetadataUri } from "./identity";
import type { IndexCreateInput, IndexDeployment, IndexFeeQuote, IndexQuote, StrategyWeights } from "./types";
import { VAULT_FIRST_PURCHASE_RAW, type VaultFeeInput } from "./vaultFees";

import type { WalletForkError } from "./quoteReview";
export const BPS = 10000n;
export const vaultInterface = new Interface(INDEX_VAULT_ABI);
/** The client's methods still reject with a message. A refused input or review stops them here, before they go on.
 * Only the `reportedCodes` stay on the error, because the demo's runner reports the code of an error that has one.
 * A wallet on another fork rejects with its `WalletForkError`, which the launch review reads. */
export async function acceptedInput<T>(
  input: Result<T, InputFailure<string> & { fork?: WalletForkError; simulationCode?: string }>,
): Promise<T> {
  if (input.kind === "ok") return input.value;
  const { code, message, fork } = input.error;
  if (fork) return Promise.reject(fork);
  const failure = new Error(message, { cause: input.error });
  if (reportedCodes.has(code)) Object.assign(failure, { code });
  if (input.error.simulationCode) Object.assign(failure, { simulationCode: input.error.simulationCode });
  return Promise.reject(failure);
}
const reportedCodes: ReadonlySet<string> = new Set<
  | "INCOMPLETE"
  | "SHARED_LIQUIDITY"
  | "CHANGED_TERMS"
  | "INVALID_VAULT_FEES"
  | SizingFailure["code"]
  | PreviewFailure["code"]
>([
  "INCOMPLETE",
  "SHARED_LIQUIDITY",
  "CHANGED_TERMS",
  "INVALID_VAULT_FEES",
  "ZERO_QUANTITY",
  "WEIGHT_DRIFT",
  "UNAVAILABLE",
  "INVALID",
  "PURCHASE",
  "DEPOSIT",
  "SALE",
  "SLIPPAGE",
]);
export function parseSlippage(text: string): Result<bigint, AmountFailure | InputFailure<"SLIPPAGE_OUT_OF_RANGE">> {
  const slippage = parseTokenAmount(text, 2);
  if (slippage.kind === "ok" && (slippage.value < 1n || slippage.value > 1000n))
    return err({ code: "SLIPPAGE_OUT_OF_RANGE", message: "Slippage must be between 0.01% and 10%." });
  return slippage;
}
type PicksFailure =
  AmountFailure | InputFailure<"INVALID_ADDRESS" | "ASSET_COUNT" | "WEIGHTS_NOT_WHOLE" | "DUPLICATE_ASSET">;
export function normalizePicks(
  picks: IndexCreateInput["picks"],
): Result<Array<{ address: Address; weight: bigint }>, PicksFailure> {
  if (picks.length < 1 || picks.length > 10)
    return err({ code: "ASSET_COUNT", message: "Choose one to ten basket assets." });
  const rows: Array<{ address: Address; weight: bigint }> = [];
  for (const pick of picks) {
    const address = parseAddress(pick.address);
    if (address.kind === "error") return address;
    const weight = parseTokenAmount(pick.weight, 2);
    if (weight.kind === "error") return weight;
    rows.push({ address: address.value, weight: weight.value });
  }
  if (rows.some((r) => r.weight <= 0n) || rows.reduce((n, r) => n + r.weight, 0n) !== BPS)
    return err({ code: "WEIGHTS_NOT_WHOLE", message: "Positive basket weights must total 100%." });
  if (new Set(rows.map((r) => r.address.toLowerCase())).size !== rows.length)
    return err({ code: "DUPLICATE_ASSET", message: "Choose each basket asset once." });
  return ok(rows.sort((a, b) => (BigInt(a.address) < BigInt(b.address) ? -1 : 1)));
}
/** What a person asked to launch, in the units and order the factory takes. */
interface LaunchTerms {
  metadataURI: string;
  picks: Array<{ address: Address; weight: bigint }>;
  budget: bigint;
  slip: bigint;
  /** Absent for a version 2 deployment, which has no vault fees. */
  policy?: VaultFeePolicy;
  /** Present for a version 6 deployment only. */
  weights?: StrategyWeights;
}
export type LaunchFailure =
  | PicksFailure
  | InputFailure<
      | "INVALID_NAME"
      | "UNSUPPORTED_METADATA"
      | "METADATA_TOO_LONG"
      | "SLIPPAGE_OUT_OF_RANGE"
      | "FIRST_PURCHASE_CHANGED"
      | "FEES_OUT_OF_RANGE"
      | "INVALID_VAULT_FEES"
      | "BUDGET_NOT_POSITIVE"
    >;
/** The rules for a launch that need no chain read. The message is the text the visitor sees. */
export function checkLaunchTerms(
  manifest: IndexDeployment,
  input: IndexCreateInput,
): Result<LaunchTerms, LaunchFailure> {
  const feeEnabled = manifest.executionVersion !== 2;
  if (!input.name.trim() || input.name.length > 50 || !input.symbol.trim() || input.symbol.length > 25)
    return err({
      code: "INVALID_NAME",
      message: "Enter a name up to 50 characters and symbol up to 25 characters.",
    });
  const metadataURI =
    input.metadataURI ??
    "data:application/json," +
      encodeURIComponent(
        JSON.stringify({
          name: input.name.trim(),
          symbol: input.symbol.trim(),
          description: input.description.trim(),
        }),
      );
  if (
    !/^(data:application\/json,|https:\/\/|ipfs:\/\/)/.test(metadataURI) &&
    !isForkMetadataUri(metadataURI, manifest.chainId)
  )
    return err({ code: "UNSUPPORTED_METADATA", message: "Unsupported metadata URI." });
  if (new TextEncoder().encode(metadataURI).length > 2048)
    return err({
      code: "METADATA_TOO_LONG",
      message: "Identity metadata is too long to store inline. Use a published image URL and shorten the description.",
    });
  const picks = normalizePicks(input.picks);
  if (picks.kind === "error") return picks;
  const budget = parseTokenAmount(input.budgetUsdc, 6);
  if (budget.kind === "error") return budget;
  const slip = parseSlippage(input.slippagePercent);
  if (slip.kind === "error") return slip;
  if (
    feeEnabled &&
    (budget.value !== VAULT_FIRST_PURCHASE_RAW.budget || slip.value !== VAULT_FIRST_PURCHASE_RAW.slippageBps)
  )
    return err({
      code: "FIRST_PURCHASE_CHANGED",
      message: "Review the fixed first purchase before launching this vault.",
    });
  const fees = feeEnabled ? vaultFeeConfig(input.fees) : ok(undefined);
  if (fees.kind === "error") return fees;
  const policy = fees.value;
  const weights = input.fees?.weights;
  if (
    manifest.executionVersion === 6
      ? !validWeights(weights) || BigInt(weights[0]) !== policy?.accumulationBps
      : weights !== undefined
  )
    return err({ code: "INVALID_VAULT_FEES", message: "The reviewed fee weights do not match this deployment." });
  if (budget.value <= 0n) return err({ code: "BUDGET_NOT_POSITIVE", message: "Enter a positive USDC backing budget." });
  return ok({ metadataURI, picks: picks.value, budget: budget.value, slip: slip.value, policy, weights });
}
/** The fees of a launch, before there is a vault to ask. */
export function launchFees(gross: bigint, policy: VaultFeePolicy, weights?: StrategyWeights): IndexFeeQuote {
  return weights
    ? strategyFeeQuote(gross, policy.depositRate, weights)
    : vaultFeeQuote(gross, policy.depositRate, policy.accumulationBps);
}
export function quoteFingerprint(quote: Omit<IndexQuote, "fingerprint"> | IndexQuote): string {
  const { fingerprint: _ignored, ...rest } = quote as IndexQuote;
  return hashValue(rest);
}

/** Compares both rates and the split with the signed call. The first fee alone cannot prove the withdrawal rate. */
export function creationMatches(quote: IndexQuote, selected: VaultFeeInput): boolean {
  if (
    quote.kind !== "create" ||
    !quote.fees ||
    (quote.fees.strategy ? !validWeights(selected.weights) : selected.weights !== undefined) ||
    typeof selected.depositPercent !== "string" ||
    typeof selected.withdrawalPercent !== "string" ||
    typeof selected.accumulationPercent !== "string"
  )
    return false;
  const fees = vaultFeeConfig(selected);
  if (fees.kind === "error") return false;
  const policy = fees.value;
  const { weights } = selected;
  const factory = FACTORY_INTERFACES[weights ? 6 : 5];
  try {
    const [config] = factory.decodeFunctionData("createPortfolio", quote.data);
    return (
      quoteFingerprint(quote) === quote.fingerprint &&
      config.salt === quote.intentId &&
      config.deadline === quote.binding.deadline &&
      config.maxQuote === quote.maxUsdc &&
      quote.maxUsdc === VAULT_FIRST_PURCHASE_RAW.budget &&
      quote.fees.gross * (BPS + VAULT_FIRST_PURCHASE_RAW.slippageBps) <= quote.maxUsdc * BPS &&
      quote.fees.gross - quote.fees.total === quote.estimatedUsdc &&
      quote.shares === quote.estimatedUsdc * 10n ** 12n &&
      quote.rows.length === config.assets.length &&
      quote.rows.length === config.amounts.length &&
      quote.rows.every(
        (row, i) => sameAddress(row.token.address, config.assets[i]) && row.amount === config.amounts[i],
      ) &&
      config.fees.depositRate === policy.depositRate &&
      config.fees.withdrawalRate === policy.withdrawalRate &&
      config.fees.accumulationBps === policy.accumulationBps &&
      (!weights || BigInt(weights[0]) === policy.accumulationBps) &&
      factory.encodeFunctionData("createPortfolio", weights ? [config, weights] : [config]) === quote.data &&
      hashValue(quote.fees) === hashValue(launchFees(quote.fees.gross, policy, weights))
    );
  } catch {
    // expected: Malformed calldata cannot authorize confirmation.
    return false;
  }
}
