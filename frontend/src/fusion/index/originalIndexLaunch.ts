import type { CreateForm } from "../core";
import { identityMetadata } from "../live/launchMetadata";
import { hashValue } from "../live/units";
import type { IndexCreateInput } from "./types";
import { vaultFeeInput } from "./vaultFees";

/** The original wizard supplies identity and basket configuration, never legacy issuance knobs. */
export function indexInputFromOriginalForm(
  form: CreateForm,
  total: string,
  executionVersion?: number,
): IndexCreateInput {
  const fees = executionVersion === 6 ? vaultFeeInput(form, executionVersion) : undefined;
  // Preserve the original V5 journal identity, including its preview order.
  // V6 identifies a selection by the same canonical weights the factory receives.
  const draftTerms = fees?.kind === "ok" ? [form.draftId, 6, fees.value.weights] : [form.draftId, form.feeMix];
  return {
    name: form.name,
    symbol: form.symbol,
    description: form.description,
    budgetUsdc: total,
    ...(form.draftId && { draftId: hashValue(draftTerms) }),
    ...(fees?.kind === "ok" && { fees: fees.value }),
    slippagePercent: form.slippage,
    metadataURI: "data:application/json," + encodeURIComponent(identityMetadata(form)),
    picks: form.picks.map((p) => ({ address: p.asset, weight: p.weight })),
  };
}
