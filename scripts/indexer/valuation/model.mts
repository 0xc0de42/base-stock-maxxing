import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { err, executionContextSchema, ok, optionSchema, type Result } from "@fusion/catalog-contracts";
import { z } from "zod";
import { markSchema } from "../../../backend/src/assets/basketPerformance.js";
import { tradeLog, type TradeLog } from "../../../backend/src/assets/basketTrades.js";
import { address, hash } from "../../../backend/src/indexing/model.js";
import { indexId, indexSchema } from "../../../packages/indexer/settings.js";
import { jsonSetting } from "../../../packages/indexer/src/sources.js";

export type Failure = {
  code:
    | "INVALID_ARGUMENTS"
    | "INVALID_HANDOFF"
    | "IO_FAILURE"
    | "SCOPE_MISMATCH"
    | "INVALID_WINDOW"
    | "INVALID_EVENT"
    | "INVALID_BASKET"
    | "INVALID_ARCHIVE"
    | "ACTIVE_SCOPE"
    | "CHECKPOINT_MISMATCH"
    | "EVENT_MISMATCH"
    | "BINDING_MISMATCH"
    | "OBSERVATION_CONFLICT"
    | "READBACK_MISMATCH";
  height?: number;
  vault?: string;
  reason?: string;
};
export type Checked<T> = Result<T, Failure>;

export function ioFailure(cause: unknown): Checked<never> {
  if (!(cause instanceof Error) || cause instanceof TypeError || cause instanceof ReferenceError) throw cause;
  const reason = "code" in cause && typeof cause.code === "string" ? cause.code : "UNAVAILABLE";
  return err({ code: "IO_FAILURE", reason });
}

export const header = z.strictObject({
  number: z.int().nonnegative(),
  hash,
  timestamp: z
    .int()
    .nonnegative()
    .refine((seconds) => Number.isSafeInteger(seconds * 1000)),
});
export type Header = z.output<typeof header>;

// Keep these identities separate. The first was anvil_metadata.instanceId,
// the second bound the active deployment to its creation block and Base pin.
const execution = executionContextSchema.options[1].extend({
  chainId: z.literal(31337),
  sourceChainId: z.literal(8453),
  instanceId: z.string().regex(/^0x[0-9a-f]{40}:0x[0-9a-f]{64}$/),
  forkBlock: z.strictObject({ number: z.string().regex(/^(0|[1-9]\d*)$/), hash }),
});
export const scope = z
  .tuple([hash, execution, z.array(address).min(1).max(8), z.int().positive()])
  .refine(
    ([, fork, factories, start]) =>
      new Set(factories).size === factories.length &&
      fork.instanceId.startsWith(factories[0] + ":") &&
      BigInt(fork.forkBlock.number) < BigInt(start),
  );

const handoff = z
  .strictObject({
    scope,
    head: header,
    scopeId: indexId,
    generationId: indexId.refine((id) => indexSchema.safeParse("ponder_" + id).success),
    // Restoring a sealed checkpoint can change the local Anvil instance.
    restoredInstance: hash.optional(),
  })
  .refine(({ scope, head }) => head.number >= scope[3]);
export type Handoff = z.output<typeof handoff>;

export async function readHandoff(path: string): Promise<Checked<Handoff>> {
  try {
    const parsed = jsonSetting.pipe(handoff).safeParse(await readFile(path, "utf8"));
    return parsed.success ? ok(parsed.data) : err({ code: "INVALID_HANDOFF" });
  } catch (cause) {
    return ioFailure(cause);
  }
}

export const mark = markSchema.strict().extend({
  address,
  factory: address,
  backing: optionSchema(
    z.strictObject({
      n: z.string().regex(/^(0|[1-9]\d*)$/),
      d: z.string().regex(/^[1-9]\d*$/),
    }),
  ),
});
export const window = z.strictObject({
  start: z.int().positive(),
  head: header,
  blocks: z.array(header),
  marks: z.array(mark),
});
export type Window = z.output<typeof window>;
export const legacy = jsonSetting.pipe(window.extend({ logs: z.array(tradeLog.strict()) }));

export function checkWindow(input: Window, config: Handoff, next: number): Checked<void> {
  const { head, start, blocks, marks } = input;
  if (
    start !== next ||
    head.number < start ||
    head.number > config.head.number ||
    (head.number === config.head.number && !isDeepStrictEqual(head, config.head)) ||
    new Set(blocks.map((b) => b.number)).size !== blocks.length ||
    blocks.some(
      (b) => b.number < start || b.number > head.number || (b.number === head.number && !isDeepStrictEqual(b, head)),
    ) ||
    new Set(marks.map((m) => m.address)).size !== marks.length
  )
    return err({ code: "INVALID_WINDOW", height: head.number });
  for (const { address, factory, basket, backing } of marks) {
    if (
      !config.scope[2].includes(factory) ||
      basket.block.number !== String(head.number) ||
      basket.block.hash !== head.hash ||
      (backing.kind === "some" && basket.holdings.some((p) => p.quantity.kind === "none"))
    )
      return err({ code: "INVALID_BASKET", height: head.number, vault: address });
  }
  return ok(undefined);
}

export const checksum = z.string().regex(/^[0-9a-f]{64}$/);
export const manifest = z.strictObject({ version: z.literal(1), scope, head: header });
export const trailer = z.strictObject({ events: z.int().nonnegative(), digest: checksum });

// Hash only the original journal's four event signatures from known emitters.
// Never copy event bodies or registration records into the handoff.
export function eventProof(logs: readonly TradeLog[]) {
  const digest = createHash("sha256");
  for (const l of logs) {
    digest.update(
      JSON.stringify([
        l.blockNumber,
        l.blockHash,
        l.transactionHash,
        l.index,
        l.address.toLowerCase(),
        l.topics,
        l.data,
      ]) + "\n",
    );
  }
  return { events: logs.length, digest: digest.digest("hex") };
}

export async function command(run: () => Promise<Checked<unknown>>) {
  try {
    const result = await run();
    if (result.kind === "ok") console.log(JSON.stringify(result.value));
    else {
      console.error(JSON.stringify({ status: "quarantined", ...result.error }));
      process.exitCode = 1;
    }
  } catch (cause) {
    console.error("Unexpected valuation migration failure", cause instanceof Error ? cause.name : "unknown");
    process.exitCode = 1;
  }
}
