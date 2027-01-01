import { isDeepStrictEqual } from "node:util";
import { err, none, ok, some, type Option, type Result } from "@fusion/catalog-contracts";
import type { Event } from "ponder:registry";
import { feeEscrow, portfolio, vaultState } from "ponder:schema";
import { getAddress, type Address } from "viem";
import type { BindingClient } from "./deployment.js";
import { creationTopic, decodeLocalLog, escrowTopics, executorTopics, launchTopic, vaultTopics } from "./events.js";
import { verifyFills, type FillError, type VaultActivity } from "./fills.js";
import { rawEvent, type Db, type RawEvent, type Stream } from "./project.js";
import { blockReceipts, type ReceiptFailure } from "./receipts.js";
import { applyRegistration, type MarketEvidence, type RegistrationError } from "./registration.js";
import { activeExecutor, type LocalSource } from "./sources.js";

type Block = Event<"Local:block">["block"];
type Failure = ReceiptFailure | { code: "INVALID_EVENT_LOG" | "INCOMPLETE_BLOCK" };

export async function verifyBlock(
  client: BindingClient,
  db: Db,
  stream: Stream,
  sources: LocalSource[],
  block: Block,
  rows: RawEvent[],
): Promise<Result<void, Failure | FillError | RegistrationError>> {
  const result = await blockReceipts(client, block);
  if (result.kind === "error") return result;
  let next = 0;
  const launches = new Map<string, (typeof portfolio.$inferSelect)["vault"]>();
  const fills = new Map<string, number>();
  const activity = new Map<Address, VaultActivity>();
  const executor = activeExecutor(sources);
  for (const receipt of result.value) {
    let market: Option<MarketEvidence> = none();
    const transaction = { hash: receipt.transactionHash, transactionIndex: receipt.transactionIndex };
    for (const entry of receipt.logs) {
      const [topic] = entry.topics;
      let sourceId: string | undefined;
      let vault: Address | undefined;
      let escrow: typeof feeEscrow.$inferSelect | null = null;
      if (topic === creationTopic || topic === launchTopic) {
        const factory = sources.find((item) => item.contracts.factory === entry.address);
        if (
          factory &&
          (BigInt(factory.deploymentBlock) > block.number ||
            (factory.issuanceModel === "native") !== (topic === launchTopic))
        )
          return err({ code: "INVALID_EVENT_LOG" });
        sourceId = factory?.contracts.factory;
      } else if (executor && entry.address === executor.executor && executorTopics.has(topic)) {
        if (BigInt(executor.deploymentBlock) > block.number) return err({ code: "INVALID_EVENT_LOG" });
        sourceId = executor.executor;
      } else if (vaultTopics.has(topic)) {
        sourceId = (await db.find(portfolio, { ...stream, vault: entry.address }))?.sourceId;
        vault = entry.address;
      } else if (escrowTopics.has(topic)) {
        escrow = await db.find(feeEscrow, { ...stream, escrow: entry.address });
        sourceId = escrow?.sourceId;
        vault = escrow?.vault;
      }
      if (!sourceId) continue;
      const parsed = decodeLocalLog(entry);
      if (parsed.kind === "error") return parsed;
      const decoded = parsed.value;
      const raw = rawEvent(stream, sourceId, { block, transaction }, entry, decoded.eventName);
      if (!isDeepStrictEqual(rows[next++], raw)) return err({ code: "INCOMPLETE_BLOCK" });
      if (vault) {
        const key = getAddress(vault);
        const group: VaultActivity = activity.get(key) ?? { escrow: null, records: [] };
        group.escrow ??= escrow;
        group.records.push({ transactionIndex: transaction.transactionIndex, event: decoded });
        activity.set(key, group);
      }
      if (decoded.eventName === "ClankerMarketRegistered") {
        if (market.kind === "some") return err({ code: "INVALID_ROUTE_PROOF" });
        market = some({ ...decoded.args, logIndex: raw.logIndex, eventId: raw.eventId });
      } else if (decoded.eventName === "RouteRegistered") {
        if (!executor) return err({ code: "INVALID_EVENT_LOG" });
        const proof = await applyRegistration(client, db, stream, executor, receipt, raw, decoded.args, market);
        if (proof.kind === "error") return proof;
        market = none();
      } else if (decoded.eventName === "PortfolioCreated") {
        launches.set(decoded.args.vault.toLowerCase(), decoded.args.vault);
      } else if (
        decoded.eventName === "Deposited" ||
        decoded.eventName === "Redeemed" ||
        decoded.eventName === "CashReinvested"
      ) {
        fills.set(entry.address, (fills.get(entry.address) ?? 0) + 1);
      }
    }
    if (market.kind === "some") return err({ code: "INVALID_ROUTE_PROOF" });
  }
  if (next !== rows.length) return err({ code: "INCOMPLETE_BLOCK" });
  for (const [vault, group] of activity) {
    const state = await db.find(vaultState, { ...stream, vault });
    if (!state) return err({ code: "INCOMPLETE_BLOCK" });
    const proof = verifyFills(state, group);
    if (proof.kind === "error") return proof;
  }
  for (const [address, vault] of launches) {
    if (!fills.has(address)) return err({ code: "INCOMPLETE_BLOCK" });
    await db.update(portfolio, { ...stream, vault }).set({ isolated: fills.get(address) === 1 });
  }
  return ok(undefined);
}
