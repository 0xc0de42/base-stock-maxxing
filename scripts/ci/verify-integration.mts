import { readFile } from "node:fs/promises";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { integrationEvidence } from "./integration-evidence.mjs";
import { parseSteps, parseSuites, type ReportError } from "./report-model.mjs";

async function verify(): Promise<Result<void, ReportError>> {
  let raw: unknown;
  try { raw = JSON.parse(process.env.STEPS ?? ""); }
  catch { return err({ code: "INTEGRATION_STEPS_INVALID" }); }
  const steps = parseSteps(raw);
  if (steps.kind === "error") return steps;
  let text = "";
  if (steps.value.suites === "passed") {
    try { text = await readFile(process.env.FUSION_SUITE_REPORT ?? "", "utf8"); }
    catch { return err({ code: "INTEGRATION_REPORT_UNREADABLE" }); }
  }
  const suites = parseSuites(text);
  if (suites.kind === "error") return suites;
  const result = integrationEvidence(process.env.GROUPS_JSON ?? "", steps.value, suites.value);
  if (result.kind === "error") return result;
  return result.value.passed ? ok(undefined) : err({ code: "INTEGRATION_EVIDENCE_INCOMPLETE" });
}

void verify().then(result => {
  if (result.kind === "error") {
    console.error(result.error.code);
    process.exitCode = 1;
  }
}).catch(() => {
  console.error("INTEGRATION_VERIFICATION_UNEXPECTED_FAILURE");
  process.exitCode = 1;
});
