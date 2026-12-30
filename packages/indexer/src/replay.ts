import { err, ok, type Result } from "@fusion/catalog-contracts";
import { isAddressEqual } from "viem";
import type { VerifiedSeed } from "./bindings.js";
import { type RawLog } from "./creation.js";
import { decodeLocalLog, escrowTopics, vaultTopics, type LocalEvent } from "./events.js";

export type Fact = { log: RawLog; decoded: LocalEvent };

// This receipt can also contain earlier fills on existing children and later
// trades on the new vault. Only recover the new emitters before registration.
export function seedFacts(seed: VerifiedSeed): Result<Fact[], { code: "INVALID_SEED" | "INVALID_EVENT_LOG" }> {
  const invalid = err({ code: "INVALID_SEED" } as const);
  const { policy, creator, spent } = seed;
  const facts: Fact[] = [];
  for (const log of seed.receiptLogs) {
    if (log.logIndex >= seed.creation.logIndex) break;
    const vault = isAddressEqual(log.address, seed.vault) && vaultTopics.has(log.topics[0]);
    const escrow =
      policy.version === 5 && isAddressEqual(log.address, policy.escrow) && escrowTopics.has(log.topics[0]);
    if (!vault && !escrow) continue;
    const decoded = decodeLocalLog(log);
    if (decoded.kind === "error") return decoded;
    facts.push({ log, decoded: decoded.value });
  }
  if (facts[0]?.decoded.eventName !== "Transfer" || facts.at(-1)?.decoded.eventName !== "Deposited") return invalid;
  if (policy.version === 2) return facts.length === 2 ? ok(facts) : invalid;
  const fee = facts.at(-2)?.decoded;
  if (
    fee?.eventName !== "FeeCharged" ||
    !fee.args.isDeposit ||
    fee.args.holder !== creator ||
    fee.args.gross !== spent ||
    seed.shares !== (spent - fee.args.totalFee) * 1_000_000_000_000n
  )
    return invalid;
  const credits = [
    { recipient: policy.protocolRecipient, amount: fee.args.protocolFee },
    { recipient: creator, amount: fee.args.creatorFee },
  ].filter(({ amount }) => amount !== 0n);
  if (facts.length !== credits.length + 3) return invalid;
  for (const [i, credit] of credits.entries()) {
    const event = facts[i + 1].decoded;
    if (
      event.eventName !== "Credited" ||
      event.args.amount !== credit.amount ||
      event.args.recipient !== credit.recipient
    )
      return invalid;
  }
  return ok(facts);
}
