import assert from "node:assert/strict";
import { test } from "node:test";
import { AbiCoder, toBeHex } from "ethers";
import { none, some } from "@fusion/catalog-contracts";
import { tryDecode } from "../../../backend/src/decode.ts";

const coder = AbiCoder.defaultAbiCoder();

test("bytes that don't decode are absence, also when ethers reports them only as the value is read", () => {
  const readAddress = (data: string) => tryDecode(() => some(String(coder.decode(["address"], data)[0])));
  assert.deepEqual(readAddress(toBeHex(1, 32)), some(toBeHex(1, 20)));
  assert.deepEqual(readAddress("0x"), none());
  const overlong = "0x" + "ff".repeat(32);
  assert.doesNotThrow(() => coder.decode(["address"], overlong), "ethers defers this error to the read");
  assert.deepEqual(readAddress(overlong), none());
});
