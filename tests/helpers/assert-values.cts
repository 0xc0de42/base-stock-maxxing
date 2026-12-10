import assert from "node:assert/strict";
/** Narrow externally decoded fixture/evidence values before inspecting them. */
export function recordValue(value: unknown): Record<string, unknown> {
  assert(
    value !== null && typeof value === "object",
    "Expected an object in fixture evidence",
  );
  return value as Record<string, unknown>;
}
export function arrayValue(value: unknown): unknown[] {
  assert(Array.isArray(value), "Expected an array in fixture evidence");
  return value;
}
export function stringValue(value: unknown): string {
  assert.equal(typeof value, "string", "Expected a string in fixture evidence");
  return value as string;
}
export function bigintValue(value: unknown): bigint {
  assert(
    typeof value === "bigint",
    "Expected raw bigint units in fixture evidence",
  );
  return value;
}
import { getAddress } from "ethers";
export function addressValue(value: unknown): `0x${string}` {
  return getAddress(stringValue(value));
}
