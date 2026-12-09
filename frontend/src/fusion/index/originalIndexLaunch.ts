import type { CreateForm } from "../core";
import { identityMetadata } from "../live/launchMetadata";
import type { IndexCreateInput } from "./types";

/** The original wizard supplies identity and basket configuration, never legacy issuance knobs. */
export function indexInputFromOriginalForm(form: CreateForm, total: string): IndexCreateInput {
  return { name: form.name, symbol: form.symbol, description: form.description, budgetUsdc: total,
    slippagePercent: form.slippage, metadataURI: "data:application/json," + encodeURIComponent(identityMetadata(form)),
    picks: form.picks.map(p => ({ address: p.asset, weight: p.weight })) };
}
