/** Settings kept in browser storage. Anything can be there: an older version, an extension or a person wrote it. */
import { none, some, type Option } from "@fusion/catalog-contracts";
import { logger } from "../../config/logger";

export type SavedFields = Readonly<Record<string, unknown>>;

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // expected: the text is damaged. The caller logs that without this error, because its message quotes the text.
    return undefined;
  }
}

/** The fields saved under `key`. Text that isn't a JSON object is logged, and counts as nothing saved. */
export function savedFields(key: string, text: Option<string>): Option<SavedFields> {
  if (text.kind === "none") return none();
  const value = parsed(text.value);
  if (typeof value === "object" && value !== null && !Array.isArray(value)) return some({ ...value });
  logger.warn("settings.invalid", { key });
  return none();
}

/** The defaults with every saved field that `fits`. A field that doesn't is logged by its name and keeps its default. */
export function restoreSettings<T extends object>(
  key: string,
  saved: SavedFields,
  defaults: T,
  fits: <K extends keyof T>(field: K, value: unknown) => value is T[K],
): T {
  const restored = { ...defaults };
  for (const field of Object.keys(defaults) as Array<keyof T & string>) {
    const value = saved[field];
    if (value === undefined) continue;
    if (fits(field, value)) restored[field] = value;
    else logger.warn("settings.invalid", { key, field });
  }
  return restored;
}
