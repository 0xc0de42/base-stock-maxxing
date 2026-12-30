import {
  addressSchema,
  err,
  hashSchema,
  none,
  ok,
  some,
  timestampSchema,
  type Option,
  type Result,
} from "@fusion/catalog-contracts";
import { Interface } from "ethers";
import { z } from "zod";
import { INDEX_FACTORY_ABI, INDEX_VAULT_ABI } from "../../../packages/fusion-read/src/indexAbi";
import { tryDecode } from "../decode";
import { classifyTransaction, matchesSeed, type Settlement, type Volume } from "./tradeAccounting";
export type { Volume } from "./tradeAccounting";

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
interface Trade extends Settlement {
  log: TradeLog;
}
export interface Ledger {
  platform: bigint;
  baskets: Map<string, Volume>;
  launches: Map<string, { factory: string; block: number; isolated: boolean; supply: bigint }>;
}
const invalid = err({ code: "INVALID_TRADE_HISTORY" as const });
const sameTransaction = (a: TradeLog, b: TradeLog) =>
  a.blockHash === b.blockHash && a.transactionHash === b.transactionHash;

interface Creation {
  holder: string;
  vault: string;
  token: string;
  shares: bigint;
  spent: bigint;
}

/** Addresses are lower case. None unless the log is a well-formed `PortfolioCreated`. */
function decodeCreation(log: TradeLog): Option<Creation> {
  return tryDecode(() => {
    const event = events.parseLog(log);
    if (event?.name !== "PortfolioCreated") return none();
    const { creator, vault, token, shares, spent } = event.args;
    return some({
      holder: creator.toLowerCase(),
      vault: vault.toLowerCase(),
      token: token.toLowerCase(),
      shares,
      spent,
    });
  });
}

/** The holder is lower case. None unless the log is a well-formed deposit, redemption or reinvestment. */
function decodeSettlement(log: TradeLog): Option<Pick<Trade, "action" | "holder" | "shares" | "amount">> {
  return tryDecode(() => {
    const event = events.parseLog(log);
    if (!event || !(event.name === "Deposited" || event.name === "Redeemed" || event.name === "CashReinvested"))
      return none();
    const [holder, shares, amount] = event.args;
    return some({ action: event.name, holder: holder.toLowerCase(), shares, amount });
  });
}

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
  const unique: TradeLog[] = [];
  for (const log of logs) {
    const key = [log.blockHash, log.transactionHash, log.address, log.index].join(":").toLowerCase();
    const prior = seen.get(key);
    if (prior && prior !== JSON.stringify(log)) return invalid;
    if (!prior) unique.push(log);
    seen.set(key, JSON.stringify(log));
  }
  unique.sort((a, b) => a.blockNumber - b.blockNumber || a.index - b.index);
  const seeds = new Map<string, Creation & { log: TradeLog }>();
  for (const log of unique) {
    const factory = log.address.toLowerCase();
    if (!factories.has(factory)) continue;
    const creation = decodeCreation(log);
    if (creation.kind === "none") return invalid;
    const { vault, token, shares, spent } = creation.value;
    if (vault !== token || launches.has(vault) || shares <= 0n || spent <= 0n) return invalid;
    launches.set(vault, { factory, block: log.blockNumber, isolated: true, supply: shares });
    seeds.set(vault, { log, ...creation.value });
    baskets.set(vault, { direct: 0n, nested: 0n, internal: 0n });
  }
  for (const log of unique) {
    const emitter = log.address.toLowerCase(),
      launch = launches.get(emitter);
    if (!launch) continue;
    const settlement = decodeSettlement(log);
    if (settlement.kind === "none") return invalid;
    const trade = { ...settlement.value, log, emitter };
    const seed = seeds.get(emitter);
    if (seed) {
      if (!sameTransaction(seed.log, log) || seed.log.index <= log.index || !matchesSeed(seed, trade)) return invalid;
      seeds.delete(emitter);
    } else if (log.blockNumber === launch.block) launch.isolated = false;
    trades.push(trade);
  }
  if (seeds.size) return invalid;

  for (let i = trades.length; i > 0;) {
    const end = i;
    const { log } = trades[--i];
    while (i > 0 && sameTransaction(trades[i - 1].log, log)) i--;
    const time = times.get(log.blockNumber);
    if (time === undefined) return invalid;
    if (time > endMs) return err({ code: "CLOCK_REGRESSION" });
    if (time <= endMs - 86400000) continue;
    const classified = classifyTransaction(trades.slice(i, end), launches);
    if (classified.kind === "error") return classified;
    for (const { trade, category } of classified.value) {
      const volume = baskets.get(trade.emitter);
      if (!volume) return invalid;
      volume[category] += trade.amount;
      if (category === "direct") platform += trade.amount;
    }
  }
  return ok({ platform, baskets, launches });
}
