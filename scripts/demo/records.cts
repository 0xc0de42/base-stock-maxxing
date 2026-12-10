import assert from "node:assert/strict";
import type { DemoAccount, DemoAsset } from "./accounts.cts";
export interface SavedReceipt {
  hash: string;
  blockNumber: number;
  blockHash: string;
}
export interface FundedAccount extends DemoAccount {
  balances: Record<string, string>;
}
export interface FundingReport {
  version: 1;
  assets: Record<string, DemoAsset>;
  initial: FundedAccount[];
  receipts: SavedReceipt[];
}
export function record(
  value: unknown,
): asserts value is Record<string, unknown> {
  assert(
    value !== null && typeof value === "object" && !Array.isArray(value),
    "Expected a JSON object",
  );
}
export function parseFundingReport(value: unknown): FundingReport {
  if (!value || typeof value !== "object")
    throw new Error(
      "Funding report missing or unsupported; create a fresh demo.",
    );
  record(value);
  assert.equal(
    value.version,
    1,
    "Funding report missing or unsupported; create a fresh demo.",
  );
  record(value.assets);
  for (const asset of Object.values(value.assets)) {
    record(asset);
    assert.equal(typeof asset.amount, "string");
    assert(
      typeof asset.decimals === "number" &&
        Number.isSafeInteger(asset.decimals) &&
        asset.decimals >= 0,
    );
    assert(asset.address === undefined || typeof asset.address === "string");
  }
  assert(Array.isArray(value.initial));
  for (const wallet of value.initial) {
    record(wallet);
    assert(
      typeof wallet.index === "number" && Number.isSafeInteger(wallet.index),
    );
    assert(
      ["deployer", "creator", "trader", "interactive wallet"].includes(
        String(wallet.role),
      ),
    );
    for (const key of ["path", "address", "privateKey"])
      assert.equal(typeof wallet[key], "string");
    record(wallet.balances);
    for (const amount of Object.values(wallet.balances))
      assert(
        typeof amount === "string" && /^\d+(?:\.\d+)?$/.test(amount),
        "Expected a decimal balance string",
      );
  }
  assert(Array.isArray(value.receipts));
  for (const receipt of value.receipts) {
    record(receipt);
    assert(
      typeof receipt.hash === "string" && /^0x[\da-f]{64}$/i.test(receipt.hash),
    );
    assert(
      typeof receipt.blockHash === "string" &&
        /^0x[\da-f]{64}$/i.test(receipt.blockHash),
    );
    assert(
      typeof receipt.blockNumber === "number" &&
        Number.isSafeInteger(receipt.blockNumber) &&
        receipt.blockNumber >= 0,
    );
  }
  // The complete externally supplied structure has been checked above; business
  // invariants (exact accounts/assets/amounts and receipts) remain in verifyFunding.
  return value as unknown as FundingReport;
}
