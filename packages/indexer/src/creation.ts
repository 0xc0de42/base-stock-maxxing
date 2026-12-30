import { err, ok, type Result } from "@fusion/catalog-contracts";
import {
  decodeEventLog,
  encodeAbiParameters,
  keccak256,
  parseAbi,
  parseAbiParameters,
  toEventSelector,
  zeroAddress,
  zeroHash,
  type Address,
  type Hash,
  type Hex,
} from "viem";
import { z } from "zod";

export const factoryEvents = parseAbi([
  "event PortfolioCreated(address indexed creator, address indexed vault, address indexed token, uint256 shares, uint256 spent)",
]);
const vaultEvents = parseAbi([
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "event Deposited(address indexed holder, uint256 shares, uint256 spentQuote, uint256[] amounts)",
]);
const transfer = toEventSelector(vaultEvents[0]);
const deposited = toEventSelector(vaultEvents[1]);

const address = z
  .string()
  .toLowerCase()
  .pipe(z.custom<Address>((value) => typeof value === "string" && /^0x[0-9a-f]{40}$/.test(value)));
const word = z.custom<Hash>((value) => typeof value === "string" && /^0x[0-9a-f]{64}$/.test(value));
const hash = word.refine((value) => value !== zeroHash);
const index = z.int().min(0).max(2_147_483_647);
const log = z.object({
  address,
  logIndex: index,
  removed: z.literal(false),
  data: z.custom<Hex>((value) => typeof value === "string" && /^0x(?:[0-9a-f]{2})*$/.test(value)),
  topics: z.array(word).max(4),
});
const position = z.object({
  blockHash: hash,
  blockNumber: z.bigint().nonnegative(),
  transactionHash: hash,
  transactionIndex: index,
});
const transaction = position.extend({ from: address, to: address.nullable() });
const receipt = transaction.extend({
  status: z.literal("success"),
  logs: z.array(log.extend(position.shape)).min(3),
});
const callback = transaction.extend({ log, blockTimestamp: z.bigint().nonnegative() });
const quantity = z.string().regex(/^0x(?:0|[1-9a-f][0-9a-f]*)$/);
const batch = z.array(
  log.extend({
    blockHash: hash,
    transactionHash: hash,
    blockNumber: quantity,
    transactionIndex: quantity,
    logIndex: quantity,
  }),
);

export type RawLog = z.output<typeof log>;
export type Creation = {
  creator: Address;
  vault: Address;
  shares: bigint;
  spent: bigint;
};
export type Seed = Creation & {
  amounts: bigint[];
  deposit: RawLog;
  creation: RawLog;
};
type EvidenceError = {
  code: "INVALID_FACTORY_LOG" | "INVALID_RECEIPT" | "INVALID_SEED";
};

// The generation is a storage boundary. Rebuilding the same canonical history
// in a new generation must reproduce the original event identity.
export function eventId(scope: string, block: Hash, transaction: Hash, entry: RawLog): Hash {
  return keccak256(
    encodeAbiParameters(parseAbiParameters("string, bytes32, bytes32, address, uint256"), [
      scope,
      block,
      transaction,
      entry.address,
      BigInt(entry.logIndex),
    ]),
  );
}

function creationFrom(
  entry: Pick<RawLog, "address" | "topics" | "data">,
  factory: Address,
): Result<Creation, EvidenceError> {
  const [signature, ...indexed] = entry.topics;
  if (
    entry.address !== factory ||
    indexed.length !== 3 ||
    indexed.some((topic) => !topic.startsWith("0x" + "0".repeat(24))) ||
    entry.data.length !== 130
  )
    return err({ code: "INVALID_FACTORY_LOG" });
  try {
    const { args } = decodeEventLog({ abi: factoryEvents, topics: [signature, ...indexed], data: entry.data });
    const { creator, vault, token, shares, spent } = args;
    if (creator === zeroAddress || vault === zeroAddress || token !== vault || shares === 0n || spent === 0n) {
      return err({ code: "INVALID_FACTORY_LOG" });
    }
    return ok({ creator, vault, shares, spent });
  } catch {
    return err({ code: "INVALID_FACTORY_LOG" });
  }
}

// Ponder 0.18 skips undecodable logs. Check the one configured filter before
// handing a batch to Ponder so a decode failure cannot look like an empty block.
export function validateFactoryBatch(input: unknown, factory: Address): Result<void, EvidenceError> {
  const parsed = batch.safeParse(input);
  if (!parsed.success) return err({ code: "INVALID_FACTORY_LOG" });
  for (const entry of parsed.data) {
    const created = creationFrom(entry, factory);
    if (created.kind === "error") return created;
  }
  return ok(undefined);
}

export function inspectCreation(factory: Address, input: unknown, fullReceipt: unknown): Result<Seed, EvidenceError> {
  const event = callback.safeParse(input);
  const parsed = receipt.safeParse(fullReceipt);
  if (!event.success || !parsed.success) return err({ code: "INVALID_RECEIPT" });

  const { log: creation, blockHash, blockNumber, transactionHash, transactionIndex } = event.data;
  const sameTransaction = (row: z.output<typeof position>) =>
    row.blockHash === blockHash &&
    row.blockNumber === blockNumber &&
    row.transactionHash === transactionHash &&
    row.transactionIndex === transactionIndex;
  const { logs } = parsed.data;
  const emitted = logs.find((entry) => entry.logIndex === creation.logIndex);
  if (
    !sameTransaction(parsed.data) ||
    parsed.data.from !== event.data.from ||
    parsed.data.to !== event.data.to ||
    logs.some((entry, i) => !sameTransaction(entry) || entry.logIndex !== logs[0].logIndex + i) ||
    !emitted ||
    emitted.address !== creation.address ||
    emitted.data !== creation.data ||
    emitted.topics.join() !== creation.topics.join()
  )
    return err({ code: "INVALID_RECEIPT" });

  const created = creationFrom(creation, factory);
  if (created.kind === "error") return created;
  const { vault, creator, shares, spent } = created.value;
  const earlier = logs.filter((entry) => entry.logIndex < creation.logIndex && entry.address === vault.toLowerCase());
  const mints = earlier.filter((entry) => entry.topics[0] === transfer);
  const deposits = earlier.filter((entry) => entry.topics[0] === deposited);
  const [mint] = mints;
  const [deposit] = deposits;
  if (
    mints.length !== 1 ||
    deposits.length !== 1 ||
    mint.logIndex >= deposit.logIndex ||
    mint.topics.length !== 3 ||
    mint.topics[1] !== zeroHash ||
    mint.topics[2] !== creation.topics[1] ||
    mint.data !== encodeAbiParameters(parseAbiParameters("uint256"), [shares]) ||
    deposit.topics.length !== 2 ||
    deposit.topics[1] !== creation.topics[1]
  )
    return err({ code: "INVALID_SEED" });

  try {
    const { args } = decodeEventLog({
      abi: [vaultEvents[1]],
      topics: [deposited, deposit.topics[1]],
      data: deposit.data,
    });
    const amounts = [...args.amounts];
    if (
      args.holder !== creator ||
      args.shares !== shares ||
      args.spentQuote !== spent ||
      amounts.length < 1 ||
      amounts.length > 10 ||
      amounts.some((amount) => amount === 0n) ||
      deposit.data !== encodeAbiParameters(parseAbiParameters("uint256, uint256, uint256[]"), [shares, spent, amounts])
    )
      return err({ code: "INVALID_SEED" });
    return ok({ ...created.value, amounts, creation, deposit });
  } catch {
    return err({ code: "INVALID_SEED" });
  }
}
