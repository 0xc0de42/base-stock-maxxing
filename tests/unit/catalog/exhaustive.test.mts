import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

test("compiler rejects a missing observation variant at the exhaustive boundary", () => {
  const directory = mkdtempSync(path.resolve("test-results/catalog-types-"));
  try {
    const filename = path.join(directory, "consumer.mts");
    const source = (inapplicable: string) => `
      import { assertNever, type CatalogRow } from "@fusion/catalog-contracts";
      export function describe(row: CatalogRow): string {
        const observation = row.price;
        switch (observation.status) {
          case "available": case "stale": return String(observation.value.amount);
          case "unavailable": return observation.reason;
          ${inapplicable}
          default: return assertNever(observation);
        }
      }
    `;
    const diagnostics = (text: string) => {
      writeFileSync(filename, text);
      return ts.getPreEmitDiagnostics(ts.createProgram([filename], {
        strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
      }));
    };
    assert.deepEqual(diagnostics(source('case "inapplicable": return observation.reason;')), []);
    const errors = diagnostics(source(""));
    assert.equal(errors.length, 1);
    assert.equal(errors[0].code, 2345);
    assert.match(ts.flattenDiagnosticMessageText(errors[0].messageText, "\n"), /inapplicable.*not assignable.*never/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
