/** The visitor's settings and drafts in browser storage. A browser can block it, and it can be full. Neither may fail the
 * caller: what can't be read counts as not saved, and what can't be saved lasts for this visit. */
import { none, some, type Option } from "@fusion/catalog-contracts";

function withStorage<T>(access: (storage: Storage) => T): Option<T> {
  try {
    // Where storage is blocked, reading this property already throws.
    return some(access(window.localStorage));
    // expected: storage is optional, and the caller learns that it wasn't used.
  } catch {
    return none();
  }
}

/** The text saved under `key`. Empty text counts as nothing saved. */
export function readSaved(key: string): Option<string> {
  const text = withStorage((storage) => storage.getItem(key));
  return text.kind === "some" && text.value ? some(text.value) : none();
}

/** Whether the text is saved now. If not, storage keeps what it had. */
export function saveText(key: string, text: string): boolean {
  return withStorage((storage) => storage.setItem(key, text)).kind === "some";
}

/** Like `saveText`. A value that JSON can't hold, such as a bigint, isn't saved either. */
export function saveJson(key: string, value: unknown): boolean {
  return withStorage((storage) => storage.setItem(key, JSON.stringify(value))).kind === "some";
}

export function removeSaved(key: string): void {
  withStorage((storage) => storage.removeItem(key));
}
