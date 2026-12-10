// Compiled by typecheck:tools, never executed by the runtime test runner.
import { scenario } from "../../scripts/demo/settings.cts";
import type { DemoAsset } from "../../scripts/demo/accounts.cts";
import type {
  FundingReport,
  SavedReceipt,
} from "../../scripts/demo/records.cts";
import { parseFundingReport } from "../../scripts/demo/records.cts";
scenario({ DEMO_HISTORY: "96" });
// @ts-expect-error Environment values must be strings, not numeric coercions.
scenario({ DEMO_HISTORY: 96 });
const asset: DemoAsset = { amount: "1000000", decimals: 6 };
// @ts-expect-error Allocations preserve raw decimal strings.
const invalidAsset: DemoAsset = { amount: 1000000, decimals: 6 };
const receipt: SavedReceipt = {
  hash: "0x01",
  blockHash: "0x02",
  blockNumber: 1,
};
// @ts-expect-error Persisted receipt height is a JSON number, not bigint.
const invalidReceipt: SavedReceipt = { ...receipt, blockNumber: 1n };
declare const externalInput: unknown;
// @ts-expect-error Untrusted JSON cannot become a funding report without validation.
const unvalidated: FundingReport = externalInput;
const parsed: FundingReport = parseFundingReport(externalInput);
void [asset, invalidAsset, receipt, invalidReceipt, unvalidated, parsed];
