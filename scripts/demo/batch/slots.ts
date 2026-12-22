import type { Result } from "@fusion/catalog-contracts";
import { originalIdentity, type Naming } from "./naming";

/** Apply batch naming to a planned original slot. Fresh naming returns the slot unchanged. */
export function namedSlot<T extends { form: { name: string; symbol: string } }>(naming: Naming, index: number, slot: T):
  Result<T, "INVALID_BATCH_SERIAL"> {
  const named = originalIdentity(naming, index, { name: slot.form.name, symbol: slot.form.symbol });
  if (named.kind === "error") return named;
  return { kind: "ok", value: { ...slot, form: { ...slot.form, ...named.value } } };
}
