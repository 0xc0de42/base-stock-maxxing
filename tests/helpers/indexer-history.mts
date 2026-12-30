import assert from "node:assert/strict";
import { none } from "@fusion/catalog-contracts";
import { Interface, toBeHex } from "ethers";
import type { Client } from "pg";
import { address as logAddressSchema, hash, type EventLog, type Page } from "../../backend/src/indexing/model.js";
import { INDEX_FACTORY_ABI, INDEX_VAULT_ABI } from "../../packages/fusion-read/src/indexAbi.js";
import { eventId, log } from "../../packages/indexer/src/creation.js";

const abi = new Interface([
  ...INDEX_FACTORY_ABI,
  ...INDEX_VAULT_ABI,
  "event CashReinvested(address indexed operator,uint256 proportionalShares,uint256 spentQuote,uint256[] amounts)",
  "event PortfolioLaunched(address indexed creator,address indexed vault,address indexed token,bytes32 poolId,uint256 outstandingSupply,uint256 creatorShares,bytes32 venue)",
]);
const scope = { scopeId: "dev:history", generationId: "g4", streamId: "local" } as const;
const key = [scope.scopeId, scope.generationId];
const [active, previous, v2, native, child, parent, legacy, buyer, separate, token, older] = Array.from(
  { length: 11 },
  (_, i) => toBeHex(i + 1, 20),
);
const digest = (n: number) => hash.parse(toBeHex(n, 32));
const supply = 100n * 10n ** 18n;
const start = 1_800_000_000;
const day = 86400;
const factoryOf = (vault: string) =>
  vault === legacy ? v2 : vault === older ? previous : vault === separate ? native : active;
type Trade = [
  kind: "Deposited" | "Redeemed" | "CashReinvested" | "PortfolioCreated" | "PortfolioLaunched",
  vault: string,
  holder: string,
  amount: number,
];
const launch = (vault: string, amount: number): Trade[] => [
  ["Deposited", vault, buyer, amount],
  ["PortfolioCreated", vault, buyer, amount],
];

async function populate(ponder: Client, height: number, at: number, txs: Trade[][], salt = 0): Promise<Page> {
  const blockHash = digest(height + salt);
  const common = [...key, height, blockHash, at];
  const sourceCounts: Record<string, number> = { [active]: 0, [previous]: 0, [v2]: 0, [native]: 0 };
  const logs: EventLog[] = [];
  for (const [transactionIndex, tx] of txs.entries()) {
    const transactionHash = digest((height + salt) * 100 + transactionIndex);
    for (const [kind, vault, holder, amount] of tx) {
      const fragment = abi.getEvent(kind);
      assert(fragment);
      const sourceId = factoryOf(vault);
      sourceCounts[sourceId]++;
      const args =
        kind === "PortfolioCreated"
          ? [holder, vault, vault, supply, amount]
          : kind === "PortfolioLaunched"
            ? [holder, vault, token, digest(12), 100, 2, digest(13)]
            : [holder, supply, amount, [1]];
      const entry = log.parse({
        ...abi.encodeEventLog(fragment, args),
        removed: false,
        logIndex: logs.length,
        address: kind === "PortfolioCreated" || kind === "PortfolioLaunched" ? sourceId : vault,
      });
      const id = eventId(scope.scopeId, blockHash, transactionHash, entry);
      const event: EventLog = {
        ...scope,
        kind,
        eventId: id,
        sourceId: logAddressSchema.parse(sourceId),
        blockNumber: BigInt(height),
        blockTimestamp: BigInt(at),
        blockHash,
        transactionIndex,
        transactionHash,
        logIndex: entry.logIndex,
        topics: entry.topics,
        data: entry.data,
        emitter: entry.address,
      };
      await ponder.query(
        "INSERT INTO ponder_g4.event_log VALUES ($1,$2,'local',$6,$7,$3,$4,$5,$8,$9,$10,$11,$12,$13,$14)",
        [
          ...common,
          id,
          sourceId,
          transactionHash,
          transactionIndex,
          entry.logIndex,
          entry.address,
          kind,
          entry.topics,
          entry.data,
        ],
      );
      if (kind === "PortfolioCreated") {
        const seed = logs.find((l) => l.emitter === vault && l.kind === "Deposited");
        assert(seed);
        const isolated = txs.flat().filter(([, emitter]) => emitter === vault).length === 2;
        await ponder.query(
          "INSERT INTO ponder_g4.portfolio VALUES ($1,$2,'local',$3,$4,$4,$5,$3,$6,$7,$8,$9,NULL,NULL,$10,$11)",
          [...key, vault, sourceId, holder, id, seed.eventId, supply, amount, height, isolated],
        );
      } else if (kind === "PortfolioLaunched") {
        await ponder.query(
          "INSERT INTO ponder_g4.native_registration VALUES ($1,$2,'local',$3,$4,$5,$6,$7,$8,100,2,$9)",
          [...key, id, native, holder, vault, token, digest(12), digest(13)],
        );
      } else {
        await ponder.query("INSERT INTO ponder_g4.settlement VALUES ($1,$2,'local',$3,$4,$5,$6,$7,$8,ARRAY[1])", [
          ...key,
          id,
          vault,
          kind,
          holder,
          supply,
          amount,
        ]);
      }
      logs.push(event);
    }
  }
  const previousHash =
    height === 1
      ? null
      : hash.parse(
          (await ponder.query("SELECT through_hash FROM ponder_g4.checkpoint WHERE through_block=$1", [height - 1]))
            .rows[0].through_hash,
        );
  await ponder.query("INSERT INTO ponder_g4.checkpoint VALUES ($1,$2,'local',$3,$3,$4,$5,$6,$7,$8)", [
    ...common,
    previousHash,
    logs.length,
    sourceCounts,
  ]);
  await ponder.query(
    `INSERT INTO ponder_g4.stream_head VALUES ($1,$2,'local',1,$3,$4,$3)
    ON CONFLICT (scope_id,generation_id,stream_id) DO UPDATE SET through_block=$3,through_hash=$4,revision=$3`,
    [...key, height, blockHash],
  );
  return {
    logs,
    partial: none(),
    target: {
      ...scope,
      fromBlock: BigInt(height),
      throughBlock: BigInt(height),
      throughHash: blockHash,
      throughTimestamp: BigInt(at),
      previousHash,
      logCount: logs.length,
      sourceCounts,
    },
  };
}

export {
  scope,
  key,
  active,
  previous,
  v2,
  native,
  child,
  parent,
  legacy,
  buyer,
  separate,
  token,
  older,
  digest,
  supply,
  start,
  day,
  launch,
  populate,
  factoryOf,
  type Trade,
};
