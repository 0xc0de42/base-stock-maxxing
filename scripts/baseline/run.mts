import { readFile } from "node:fs/promises";
import { err, ok } from "@fusion/catalog-contracts";
import { budgets } from "./budgets.mts";
import { compare, latency, parseReport, type Capture, type Report } from "./evidence.mts";

async function read(path: string | URL): Promise<Capture<Report>> {
  try {
    const raw: unknown = JSON.parse(await readFile(path, "utf8"));
    return parseReport(raw);
  } catch {
    return err({ code: "READ_FAILED" });
  }
}

async function main([command, path, ...extra]: string[]): Promise<Capture<void>> {
  if (extra.length || (command !== "verify" && (path || (command !== "capture" && command !== "budgets"))))
    return err({ code: "USAGE" });
  const referencePath = new URL("../../tests/unit/baseline/reference.json", import.meta.url);
  if (command === "budgets") {
    const reference = await read(referencePath);
    if (reference.kind === "error") return reference;
    console.log(JSON.stringify(budgets(reference.value), null, 2));
    return ok(undefined);
  }
  const current = path ? await read(path) : await (await import("./capture.mts")).capture();
  if (current.kind === "error") return current;
  if (command === "capture") {
    console.log(JSON.stringify(current.value, null, 2));
    return ok(undefined);
  }
  const reference = await read(referencePath);
  if (reference.kind === "error") return reference;
  const checked = compare(reference.value, current.value);
  if (checked.kind === "error") return checked;
  const measured = latency(current.value);
  console.log(
    JSON.stringify({
      parity: "offline-fixture",
      stockLoad: measured,
      referenceStockLoad: latency(reference.value),
      providerCalls: current.value.metrics.providerCalls,
    }),
  );
  return ok(undefined);
}

try {
  const done = await main(process.argv.slice(2));
  if (done.kind === "error") {
    console.error(done.error.code);
    process.exitCode = 1;
  }
} catch {
  console.error("UNEXPECTED_BASELINE_FAILURE");
  process.exitCode = 1;
}
