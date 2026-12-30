import { err, ok, type Result } from "@fusion/catalog-contracts";
import {
  decodeAbiParameters,
  decodeEventLog,
  encodeAbiParameters,
  parseAbi,
  toEventSelector,
  zeroAddress,
  zeroHash,
  type AbiEvent,
  type Hex,
} from "viem";

export const factoryEvents = parseAbi([
  "event PortfolioCreated(address indexed creator, address indexed vault, address indexed token, uint256 shares, uint256 spent)",
]);
export const vaultEvents = parseAbi([
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "event Deposited(address indexed holder, uint256 shares, uint256 spentQuote, uint256[] amounts)",
  "event Redeemed(address indexed holder, uint256 shares, uint256 receivedQuote, uint256[] amounts)",
  "event Closed()",
  "event CashReinvested(address indexed operator, uint256 proportionalShares, uint256 spentQuote, uint256[] amounts)",
  "event FeeCharged(address indexed holder, bool indexed isDeposit, uint256 gross, uint256 totalFee, uint256 protocolFee, uint256 creatorFee, uint256 accumulationFee)",
]);
export const escrowEvents = parseAbi([
  "event Credited(address indexed recipient, address indexed currency, uint256 amount)",
  "event Claimed(address indexed recipient, address indexed currency, address indexed destination, uint256 amount)",
  "event CreatorRecipientUpdated(address indexed previousRecipient, address indexed nextRecipient)",
]);
export const nativeEvents = parseAbi([
  "event PortfolioLaunched(address indexed creator, address indexed vault, address indexed token, bytes32 poolId, uint256 outstandingSupply, uint256 creatorShares, bytes32 venue)",
]);

export const executorEvents = parseAbi([
  "event RouteRegistered(address indexed asset, address indexed issuer, bytes32 indexed digest, uint256 positionId)",
  "event ClankerMarketRegistered(address indexed asset, bytes32 indexed poolId, int24 tickSpacing)",
]);

const events = [...factoryEvents, ...nativeEvents, ...vaultEvents, ...escrowEvents, ...executorEvents] as const;
export const selectors = (abi: readonly AbiEvent[]): ReadonlySet<Hex> =>
  new Set(abi.map((item) => toEventSelector(item)));
export const vaultTopics = selectors(vaultEvents);
export const escrowTopics = selectors(escrowEvents);
export const executorTopics = selectors(executorEvents);
export const creationTopic = toEventSelector(factoryEvents[0]);
export const launchTopic = toEventSelector(nativeEvents[0]);
const byTopic = new Map(events.map((item) => [toEventSelector(item), item]));
export type LocalEvent = ReturnType<typeof decode>;
export type DecodeFailure = { code: "INVALID_EVENT_LOG" };

function decode(topics: Hex[], data: Hex) {
  return decodeEventLog({ abi: events, topics: [topics[0], ...topics.slice(1)], data });
}

// viem can accept trailing bytes, address padding and noncanonical dynamic
// offsets. Require the exact ABI encoding before dispatching to a handler.
export function decodeLocalLog(entry: { topics: Hex[]; data: Hex }): Result<LocalEvent, DecodeFailure> {
  const invalid = err({ code: "INVALID_EVENT_LOG" } as const);
  const { topics, data } = entry;
  const definition: AbiEvent | undefined = byTopic.get(topics[0]);
  if (!definition) return invalid;
  try {
    const indexed = definition.inputs.filter((item) => item.indexed);
    if (topics.length !== indexed.length + 1) return invalid;
    for (const [i, item] of indexed.entries()) {
      const topic = topics[i + 1];
      if (encodeAbiParameters([item], decodeAbiParameters([item], topic)) !== topic) return invalid;
    }
    const body = definition.inputs.filter((item) => !item.indexed);
    if (encodeAbiParameters(body, decodeAbiParameters(body, data)) !== data) return invalid;
    const event = decode(topics, data);
    switch (event.eventName) {
      case "RouteRegistered":
        if (event.args.digest === zeroHash) return invalid;
        break;
      case "ClankerMarketRegistered":
        if (event.args.poolId === zeroHash || event.args.tickSpacing < 1 || event.args.tickSpacing > 32767)
          return invalid;
        break;
      case "PortfolioCreated":
        if (event.args.token !== event.args.vault || !event.args.shares || !event.args.spent) return invalid;
        break;
      case "PortfolioLaunched":
        if (
          !event.args.outstandingSupply ||
          !event.args.creatorShares ||
          event.args.creatorShares > event.args.outstandingSupply
        )
          return invalid;
        break;
      case "Deposited":
      case "Redeemed":
      case "CashReinvested":
        if (
          !event.args.amounts.length ||
          event.args.amounts.length > 10 ||
          // V5 redemption can realize only retained cash after collateral rounds down.
          (event.eventName !== "Redeemed" && !event.args.amounts.every((amount) => amount > 0n)) ||
          !(event.eventName === "CashReinvested" ? event.args.proportionalShares : event.args.shares)
        )
          return invalid;
        break;
      case "FeeCharged": {
        const fee = event.args;
        if (fee.totalFee !== fee.protocolFee + fee.creatorFee + fee.accumulationFee || fee.gross < fee.totalFee)
          return invalid;
        break;
      }
      case "Credited":
      case "Claimed":
        if (!event.args.amount) return invalid;
        break;
      case "CreatorRecipientUpdated":
      case "Closed":
        break;
      case "Transfer":
        return event.args.from === zeroAddress && event.args.to === zeroAddress ? invalid : ok(event);
    }
    if (event.args && Object.values(event.args).includes(zeroAddress)) return invalid;
    return ok(event);
  } catch {
    return invalid;
  }
}
