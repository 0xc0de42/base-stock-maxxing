import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Contract, JsonRpcProvider, JsonRpcSigner, parseEther, parseUnits, toQuantity } from "ethers";
import { z } from "zod";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { parseBasePin } from "../../packages/fusion-read/src/baseFork.js";
import { strategyAddresses, strategyPin, verifyStrategyFork } from "../contracts/strategy-fork.cts";
import { hash, instanceId, save } from "../contracts/strategy-journal.mts";
import { additionalWalletsFor, assets } from "./accounts.cts";

export const directory = resolve("test-results/v6-browser");
export const rpc = "http://127.0.0.1:18546";
export const origin = "http://127.0.0.1:3100";
export const pinFile = resolve(directory, "base-pin.json");
const donor = "0x4e65fE4DbA92790696d040ac24Aa414708F5c0AB";

export function checkEnvironment(env: NodeJS.ProcessEnv): Result<true, "WRONG_BROWSER_FIXTURE"> {
  return env.DISPOSABLE_VAULT_FORK === "1" && env.RPC_URL === rpc &&
    env.FRONTEND_URL === origin && resolve(env.FUSION_BASE_FORK_FILE ?? "") === pinFile
    ? ok(true) : err("WRONG_BROWSER_FIXTURE");
}

/** A verified closeout is historical evidence. Do not destroy and restore the funded demo again on replay. */
export function restoredBlock(report: unknown, journal: unknown, instance: string) {
  const stored = z.object({ instance: z.literal(instance), configuration: hash }).safeParse(journal);
  if (!stored.success) return err("INVALID_OPERATOR_JOURNAL");
  const result = z.object({
    status: z.literal("verified"), configuration: z.literal(stored.data.configuration),
    settings: z.object({ instance: z.literal(instance) }),
    checks: z.object({ restored: z.object({
      block: z.number().int().positive(), blockHash: hash, balancesVerified: z.literal(true),
    }) }),
  }).safeParse(report);
  return result.success ? ok(result.data.checks.restored) : err("INVALID_CLOSEOUT_EVIDENCE");
}

export async function checkedInstance(provider: JsonRpcProvider) {
  const pin = parseBasePin(JSON.parse(readFileSync(pinFile, "utf8")));
  if (pin.kind === "error" || pin.value.blockNumber !== strategyPin.blockNumber ||
      pin.value.blockHash !== strategyPin.blockHash) return err("WRONG_PIN");
  const instance = await instanceId(provider);
  if (instance.kind === "none") return err("MISSING_INSTANCE");
  const check = await verifyStrategyFork(provider);
  return check.kind === "error" ? check : ok(instance.value);
}

/** For a new dedicated fork only. Do not top up accounts on resume or mint USDC. */
export async function fundFreshFork(provider: JsonRpcProvider, mode: "start" | "accept" | "check") {
  const check = await checkedInstance(provider);
  if (check.kind === "error") return check;
  if (await provider.getBlockNumber() !== strategyPin.blockNumber) return err("FRESH_FORK_REQUIRED");
  // Time-dependent pool prices must stay comparable across the reviewed quote,
  // approval and execution. Never change the clock on a resumed or interactive fork.
  if (mode === "accept") await provider.send("anvil_setBlockTimestampInterval", [0]);
  const signer = new JsonRpcSigner(provider, donor);
  const token = new Contract(strategyAddresses.usdc, [
    "function balanceOf(address) view returns(uint256)", "function transfer(address,uint256) returns(bool)",
  ], signer);
  const accounts = await provider.listAccounts();
  if (accounts.length < 20) return err("MISSING_DEMO_ACCOUNTS");
  const recipients = [
    ...[accounts[0], accounts[1], accounts[15]].map(({ address }) => ({ address, usdc: assets.USDC.amount })),
    ...additionalWalletsFor(),
  ].map(({ address, usdc }) => ({ address, amount: parseUnits(usdc, assets.USDC.decimals) }));
  const required = recipients.reduce((total, row) => total + row.amount, 0n);
  if (await token.balanceOf(donor) < required) return err("FUNDING_BALANCE_LOW");
  const donorGas = await provider.getBalance(donor);
  const receipts = [];
  await provider.send("anvil_impersonateAccount", [donor]);
  try {
    if (donorGas < parseEther("1")) await provider.send("anvil_setBalance", [donor, toQuantity(parseEther("1"))]);
    for (const { address, amount } of recipients) {
      const before = await token.balanceOf(address);
      if (await provider.getBalance(address) < parseEther("1"))
        await provider.send("anvil_setBalance", [address, toQuantity(parseEther("100"))]);
      if (await token.transfer.staticCall(address, amount) !== true) return err("FUNDING_SIMULATION_FAILED");
      const receipt = await (await token.transfer(address, amount)).wait(1, 60_000);
      if (receipt?.status !== 1 || await token.balanceOf(address) !== before + amount)
        return err("FUNDING_MISMATCH");
      receipts.push({ address, amount: amount.toString(), hash: receipt.hash, block: receipt.blockNumber });
    }
  } finally {
    await provider.send("anvil_stopImpersonatingAccount", [donor]);
    await provider.send("anvil_setBalance", [donor, toQuantity(donorGas)]);
  }
  save(resolve(directory, "funding.json"), { instance: check.value, pin: strategyPin, receipts });
  return ok(check.value);
}
