import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { Contract } from "ethers";
import { z } from "zod";
import { FEE_VAULT_ABI } from "../../packages/fusion-read/src/indexAbi.js";
import { addressValue, arrayValue, bigintValue, stringValue } from "./assert-values.cts";
import type { PresetFork } from "./preset-fork.mts";
import { readJson } from "./preset-inputs.mts";
import { receiptOf } from "./preset-journal.mts";

// Only recover a failed review before the first sell submission. Never replay
// the approval, launch or buy, even when a provider lost its response.
export async function pendingExit(fork: PresetFork, claim: string, token: string) {
  const { directory } = z.object({
    directory: z.string().regex(/^test-results\/preset-browser\/[a-z0-9]+-trade-[a-z0-9]+$/i),
  }).parse(readJson(claim));
  z.object({ status: z.literal("failed"), stage: z.enum(["sell-review", "sell-sign"]) })
    .parse(readJson(directory + "/result.json"));
  assert(!existsSync(directory + "/sell-intent.json"), "RECONCILE_SELL_FIRST");
  const { identity, factory, rpc } = fork;
  const { creator, buyer, manifest } = identity;
  const { receipt: created } = await receiptOf(fork, directory, "control", true);
  const { receipt: bought } = await receiptOf(fork, directory, "buy", true);
  assert.equal(created.from, creator);
  assert.equal(created.to, manifest.contracts.factory);
  assert.equal(bought.from, buyer);
  const address = addressValue(bought.to);
  assert.equal(await factory.isVault(address), true);
  const vault = new Contract(address, FEE_VAULT_ABI, rpc);
  assert.deepEqual(arrayValue(await vault.constituents()).map(addressValue), [token]);
  assert.equal(await vault.creator(), creator);
  const seed = bigintValue(await vault.totalSupply({ blockTag: created.blockNumber }));
  assert(seed > 0n);
  assert.equal(await vault.balanceOf(creator), seed);
  assert.equal(await vault.balanceOf(buyer, { blockTag: bought.blockNumber - 1 }), 0n);
  const amount = bigintValue(await vault.balanceOf(buyer, { blockTag: bought.blockNumber }));
  assert(amount > 0n);
  assert.equal(await vault.balanceOf(buyer), amount);
  assert.equal(await vault.totalSupply(), seed + amount);
  return { address, amount, seed, symbol: stringValue(await vault.symbol()) };
}
