import { addressSchema, err, hashSchema, ok, timestampSchema, type Result } from "@fusion/catalog-contracts";
import { Interface } from "ethers";
import { z } from "zod";
import { INDEX_FACTORY_ABI, INDEX_VAULT_ABI } from "../../../packages/fusion-read/src/indexAbi";

const events = new Interface([
  ...INDEX_FACTORY_ABI,
  ...INDEX_VAULT_ABI,
  "event CashReinvested(address indexed operator,uint256 proportionalShares,uint256 spentQuote,uint256[] amounts)",
]);
export const tradeTopics: string[] = [];
events.forEachEvent((event) => tradeTopics.push(event.topicHash));
export const tradeLog = z.object({
  address: addressSchema,
  topics: z.array(hashSchema).max(4).min(1),
  data: z.string().regex(/^0x(?:[0-9a-fA-F]{2})*$/),
  blockNumber: timestampSchema,
  blockHash: hashSchema,
  transactionHash: hashSchema,
  index: timestampSchema,
  removed: z.literal(false),
});
export type TradeLog = z.infer<typeof tradeLog>;
export interface Volume {
  direct: bigint;
  nested: bigint;
  internal: bigint;
}
interface Trade {
  log: TradeLog;
  emitter: string;
  holder: string;
  shares: bigint;
  amount: bigint;
  action: "Deposited" | "Redeemed" | "CashReinvested";
}
interface Ledger {
  platform: bigint;
  baskets: Map<string, Volume>;
  launches: Map<string, { factory: string; block: number; isolated: boolean; supply: bigint }>;
}
const invalid = err({ code: "INVALID_TRADE_HISTORY" as const });
const sameTransaction = (a: TradeLog, b: TradeLog) =>
  a.blockHash === b.blockHash && a.transactionHash === b.transactionHash;

/** Input is the canonical eth_getLogs stream, scoped to one deployment instance.
 * Registered vaults emit the child fill before the calling parent emits its settlement. */
export function accountTrades(
  logs: TradeLog[],
  factories: ReadonlySet<string>,
  times: ReadonlyMap<number, number>,
  endMs: number,
): Result<Ledger, { code: "INVALID_TRADE_HISTORY" | "CLOCK_REGRESSION" }> {
  const launches: Ledger["launches"] = new Map(),
    baskets = new Map<string, Volume>();
  const trades: Trade[] = [];
  const seen = new Map<string, string>();
  let platform = 0n;
  try {
    const unique: TradeLog[] = [];
    for (const log of logs) {
      const key = [log.blockHash, log.transactionHash, log.address, log.index].join(":").toLowerCase();
      const prior = seen.get(key);
      if (prior && prior !== JSON.stringify(log)) return invalid;
      if (!prior) unique.push(log);
      seen.set(key, JSON.stringify(log));
    }
    unique.sort((a, b) => a.blockNumber - b.blockNumber || a.index - b.index);
    const seeds = new Map<string, { log: TradeLog; holder: string; spent: bigint }>();
    for (const log of unique) {
      const factory = log.address.toLowerCase();
      if (!factories.has(factory)) continue;
      const event = events.parseLog(log);
      if (event?.name !== "PortfolioCreated") return invalid;
      const { creator, vault, token, shares, spent } = event.args;
      const id = vault.toLowerCase();
      if (vault !== token || launches.has(id) || shares <= 0n || spent <= 0n) return invalid;
      launches.set(id, { factory, block: log.blockNumber, isolated: true, supply: shares });
      seeds.set(id, { log, holder: creator.toLowerCase(), spent });
      baskets.set(id, { direct: 0n, nested: 0n, internal: 0n });
    }
    for (const log of unique) {
      const emitter = log.address.toLowerCase(),
        launch = launches.get(emitter);
      if (!launch) continue;
      const event = events.parseLog(log);
      if (!event || !(event.name === "Deposited" || event.name === "Redeemed" || event.name === "CashReinvested"))
        return invalid;
      const [account, shares, amount] = event.args;
      const holder = account.toLowerCase();
      const seed = seeds.get(emitter);
      if (seed) {
        if (
          event.name !== "Deposited" ||
          !sameTransaction(seed.log, log) ||
          seed.log.index <= log.index ||
          seed.holder !== holder ||
          amount !== seed.spent ||
          shares !== launch.supply
        )
          return invalid;
        seeds.delete(emitter);
      } else if (log.blockNumber === launch.block) launch.isolated = false;
      trades.push({ log, emitter, holder, shares, amount, action: event.name });
    }
    if (seeds.size) return invalid;
  } catch {
    return invalid;
  }

  const settlements = new Map<string, Trade>();
  for (const trade of trades.reverse()) {
    const { action, holder, emitter, amount, log } = trade;
    const time = times.get(log.blockNumber),
      volume = baskets.get(emitter);
    if (!volume || time === undefined) return invalid;
    if (time > endMs) return err({ code: "CLOCK_REGRESSION" });
    if (time <= endMs - 86400000) continue;
    settlements.set(emitter, trade);
    if (action === "CashReinvested") volume.internal += amount;
    else if (launches.has(holder)) {
      const parent = settlements.get(holder);
      if (
        !parent ||
        !sameTransaction(log, parent.log) ||
        launches.get(holder)?.factory !== launches.get(emitter)?.factory ||
        !(parent.action === action || (parent.action === "CashReinvested" && action === "Deposited"))
      )
        return invalid;
      if (parent.action === "CashReinvested") volume.internal += amount;
      else volume.nested += amount;
    } else {
      volume.direct += amount;
      platform += amount;
    }
  }
  return ok({ platform, baskets, launches });
}
