import assert from "node:assert/strict";
import type { Page } from "@playwright/test";
import { validEntry, type Entry } from "../../frontend/src/fusion/live/journal.ts";

/** Inspect the durable operation independently of its presentation activity label. */
export async function browserJournal(page: Page, scope: string): Promise<Entry[]> {
  const rows: unknown[] = await page.evaluate(scope => new Promise<unknown[]>((resolve, reject) => {
    const open = indexedDB.open("fusion.transaction-journal", 1);
    open.onupgradeneeded = () => {
      open.transaction?.abort();
      reject(new Error("The submitted operation has no durable browser journal."));
    };
    open.onerror = () => reject(new Error("The browser journal could not be opened."));
    open.onblocked = () => reject(new Error("The browser journal is blocked."));
    open.onsuccess = () => {
      const database = open.result;
      try {
        const transaction = database.transaction("operations", "readonly");
        const read = transaction.objectStore("operations").index("byScope").getAll(scope);
        read.onsuccess = () => resolve(read.result);
        read.onerror = () => reject(new Error("The browser operation could not be read."));
        transaction.oncomplete = () => database.close();
        transaction.onerror = transaction.onabort = () => {
          database.close();
          reject(new Error("The browser journal read did not complete."));
        };
      } catch (error) {
        database.close();
        reject(error);
      }
    };
  }), scope);
  assert(rows.every(validEntry), "Browser journal contains an invalid operation.");
  assert(rows.every(row => row.scope === scope), "Browser journal returned a different execution scope.");
  return rows;
}
