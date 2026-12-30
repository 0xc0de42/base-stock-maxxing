import { err, ok, type Result } from "@fusion/catalog-contracts";
import { GROUPS, GROUP_STEPS, parseGroups } from "./integration-groups.mjs";
import type { CheckStatus, ReportError } from "./report-model.mjs";

type Outcomes = Record<string, CheckStatus>;

/** The gate and the report must agree on which skips were deliberate. */
export function integrationEvidence(selection: string, steps: Outcomes, suites: Outcomes):
  Result<{ steps: Outcomes; suites: Outcomes; passed: boolean }, ReportError> {
  const parsed = parseGroups(selection);
  if (parsed.kind === "error" || !parsed.value.length) return err({ code: "INVALID_INTEGRATION_GROUPS" });
  const checked = { ...steps };
  const results = { ...suites };
  let passed = true;
  for (const group of GROUPS) {
    const required = parsed.value.includes(group);
    for (const id of GROUP_STEPS[group]) {
      const status = steps[id];
      if (!required) {
        if (status && status !== "skipped") return err({ code: "UNEXPECTED_INTEGRATION_STEP" });
        checked[id] = "skipped";
        if (id === "suites") results["test:index-chain"] = "skipped";
        continue;
      }
      if (status !== "passed") passed = false;
      if (!status || status === "skipped") checked[id] = "not-run";
      if (id === "suites") {
        const journal = suites["test:index-chain"];
        if (journal !== "passed") passed = false;
        results["test:index-chain"] = status === "passed" ? journal ?? "not-run" : checked[id];
      }
    }
  }
  return ok({ steps: checked, suites: results, passed });
}
