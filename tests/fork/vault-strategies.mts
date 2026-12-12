/** Disposable fork only. Read-only by default. Every confirmed step is replayed against historical state. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { id, formatUnits, type JsonRpcProvider, type TransactionReceipt } from "ethers";
import { z } from "zod";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { connectStrategyFork, strategyPin } from "../../scripts/contracts/strategy-fork.cts";
import { instanceId, json, readJournal, runStep, save, type Step } from "../../scripts/contracts/strategy-journal.mts";
import { configuration, contract, deployment, type Context } from "../../scripts/contracts/strategy-manifest.mts";
import { acceptance } from "./strategy-acceptance.mts";

async function* demonstration(ctx: Context): AsyncGenerator<Step, void, TransactionReceipt> {
  const m = ctx.manifest;
  for (const name of ["ClankerVaultExecution", "FusionStrategyFactory"] as const) {
    const receipt = yield await deployment(ctx, name);
    const expected = name === "ClankerVaultExecution" ? m.executor : m.factory;
    assert.equal(receipt.contractAddress, expected);
    const size = ((await ctx.provider.getCode(expected, ctx.blockTag)).length - 2) / 2;
    assert(size > 0 && size <= 24576);
    ctx.evidence[name] = { address: expected, runtimeBytes: size };
  }
  const factory = contract("FusionStrategyFactory", m.factory, ctx.provider);
  const at = { blockTag: ctx.blockTag };
  assert.equal(await factory.executionVersion(at), 6n);
  assert.equal(await factory.executor(at), m.executor);
  assert.equal(await factory.settlementToken(at), m.tokens.usdc);
  assert.equal(await factory.protocolRecipient(at), m.protocol);
  assert.equal(await factory.MAX_LAUNCH_USDC(at), BigInt(m.cap));
  yield* acceptance(ctx);
}

async function run(provider: JsonRpcProvider, mode: "review" | "execute" | "inspect"): Promise<Result<string, string>> {
  const instance = await instanceId(provider);
  if (instance.kind === "none") return err("INVALID_FORK_INSTANCE");
  const directory = "test-results/vault-strategies/" + instance.value;
  // The fixture funds two signers in two separate blocks before this runner may sign.
  const firstBlock = strategyPin.blockNumber + 2;
  const parsed = await configuration(provider, instance.value, firstBlock, strategyPin);
  if (!parsed.success) return err("INVALID_CONFIGURATION");
  const manifest = parsed.data;
  const path = directory + "/journal.json";
  const saved = readJournal(path, { version: 6, instance: instance.value, configuration: id(json(manifest)), firstBlock, entries: [] });
  if (saved.kind === "error") return saved;
  if (saved.value.firstBlock !== firstBlock) return err("WRONG_START_BLOCK");
  if (mode === "execute") {
    mkdirSync(directory, { recursive: true });
    save(directory + "/manifest.json", manifest);
  }
  console.log(json(manifest));
  const ctx: Context = { provider, manifest, blockTag: firstBlock, evidence: {} };
  const steps = demonstration(ctx);
  const receipts: { step: string; block: number; hash: string; gas: bigint; [key: string]: unknown }[] = [];
  const revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const environment = "Disposable Base fork. Fixture receivers only. No remote mint or LP position observed.";
  const qualification = "Organizer acceptance of fork receipts is unconfirmed.";
  function report(status: string) {
    if (mode !== "execute") return;
    save(directory + "/report.json", {
      status, environment, qualification, revision, manifest, receipts, checks: ctx.evidence,
    });
  }
  let current = await steps.next();
  while (!current.done) {
    const step = current.value;
    const result = await runStep(provider, saved.value, path, receipts.length, ctx.blockTag, step, mode);
    if (result.kind === "error") {
      if (result.error === "UNSUBMITTED") return ok("Next unsubmitted operation is " + step.name);
      report(step.name + " " + result.error);
      return err(step.name + " " + result.error);
    }
    const receipt = result.value;
    ctx.blockTag = receipt.blockNumber;
    receipts.push({
      step: step.name, from: receipt.from, to: receipt.to, review: step.review, status: receipt.status,
      block: receipt.blockNumber, blockHash: receipt.blockHash, hash: receipt.hash, gas: receipt.gasUsed,
      logs: receipt.logs.map(log => ({ index: log.index, emitter: log.address, topic: log.topics[0] })),
    });
    console.log(step.name, receipt.hash);
    report("validating " + step.name);
    current = await steps.next(receipt);
  }
  if (receipts.length !== saved.value.entries.length) return err("UNEXPECTED_JOURNAL_ENTRIES");
  report("verified");
  const usdc = (n: bigint) => formatUnits(n, 6) + " USDC";
  const amount = z.object({ amount: z.bigint() });
  const seed = z.object({ gross: z.bigint(), refund: z.bigint(), vault: z.string() }).parse(ctx.evidence["strategy-launch"]);
  const av = z.object({ after: z.object({ realizedCost: z.bigint(), realizedProceeds: z.bigint() }) })
    .parse(ctx.evidence["final-unwind"]).after;
  const text = [
    "# Fusion v6 fork receipts", "", environment, qualification, "",
    "Base block " + strategyPin.blockNumber + " · " + strategyPin.blockHash, "Revision " + revision,
    "Factory " + manifest.factory, "", "Strategy vault " + seed.vault, "",
    "The USDC-only basket spent " + usdc(seed.gross) + " and refunded " + usdc(seed.refund) + ".",
    "The control portfolio remained funded and unchanged after the strategy portfolio closed.", "",
    "| Route | Verified on the private fork |", "|---|---|",
    "| Avantis | Deposited " + usdc(av.realizedCost) + ", redeemed " + usdc(av.realizedProceeds) +
      ", net change " + usdc(av.realizedProceeds - av.realizedCost) + " |",
    "| Lighter LLP | Burned " + usdc(amount.parse(ctx.evidence.LLP).amount) + " toward Ethereum |",
    "| Hyperliquid HLP | Burned " + usdc(amount.parse(ctx.evidence.HLP).amount) + " toward HyperEVM |",
    "", "Raw amounts, signed deltas and message evidence are in report.json.", "",
    "| Operation | Block | Gas | Transaction |", "|---|---:|---:|---|",
    ...receipts.map(r => "| " + [r.step, r.block, r.gas, r.hash].join(" | ") + " |"),
    "",
  ].join("\n");
  if (mode === "execute") writeFileSync(directory + "/report.md", text);
  return ok("Verified " + receipts.length + " transactions in " + directory);
}

async function main() {
  const mode = process.argv[2] ?? "review";
  if (!["review", "inspect", "execute"].includes(mode) || process.argv.length > 3) return err("INVALID_MODE");
  const connection = await connectStrategyFork();
  if (connection.kind === "error") return connection;
  try {
    return await run(connection.value, mode === "inspect" || mode === "execute" ? mode : "review");
  } finally {
    connection.value.destroy();
  }
}

main().then(result => {
  if (result.kind === "ok") console.log(result.value);
  else { console.error(result.error); process.exitCode = 1; }
}).catch((cause: unknown) => {
  if (cause instanceof assert.AssertionError) console.error(cause);
  else console.error("VERIFICATION_BLOCKED", cause instanceof Error ? cause.name : "unexpected failure");
  process.exitCode = 1;
});
