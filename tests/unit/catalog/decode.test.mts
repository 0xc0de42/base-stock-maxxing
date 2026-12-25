import assert from "node:assert/strict";
import { test } from "node:test";
import { AbiCoder, Transaction, Wallet, toBeHex } from "ethers";
import { err, none, some } from "@fusion/catalog-contracts";
import { tryDecode } from "../../../backend/src/decode.ts";
import { gatewayCall } from "../../../backend/src/gateway/rpc.ts";

const coder = AbiCoder.defaultAbiCoder();

test("bytes that don't decode are absence, also when ethers reports them only as the value is read", () => {
  const readAddress = (data: string) => tryDecode(() => some(String(coder.decode(["address"], data)[0])));
  assert.deepEqual(readAddress(toBeHex(1, 32)), some(toBeHex(1, 20)));
  assert.deepEqual(readAddress("0x"), none());
  const overlong = "0x" + "ff".repeat(32);
  assert.doesNotThrow(() => coder.decode(["address"], overlong), "ethers defers this error to the read");
  assert.deepEqual(readAddress(overlong), none());
});

test("the gateway forwards only a signed transaction for the local chain", async () => {
  const wallet = new Wallet(toBeHex(1, 32));
  const fields = { to: wallet.address, gasLimit: 21_000, gasPrice: 1, nonce: 0 };
  const call = (raw: string) => ({ jsonrpc: "2.0", id: 1, method: "eth_sendRawTransaction", params: [raw] });
  const signed = call(await wallet.signTransaction({ ...fields, chainId: 31337 }));
  assert.deepEqual(gatewayCall(signed, true), {
    kind: "ok",
    value: { body: JSON.stringify(signed), ids: new Set([1]), batch: false },
  });
  assert.equal(gatewayCall(signed, false).kind, "error", "only the wallet endpoint takes writes");
  for (const raw of [
    "0x00",
    await wallet.signTransaction({ ...fields, chainId: 8453 }),
    Transaction.from({ ...fields, chainId: 31337 }).unsignedSerialized,
  ])
    assert.deepEqual(gatewayCall(call(raw), true), err("INVALID_REQUEST"));
});
