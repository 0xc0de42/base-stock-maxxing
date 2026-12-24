import { AbiCoder, EventFragment, ZeroAddress, toUtf8String } from "ethers";
import { addressSchema, err, hashSchema, none, ok, some, type Option } from "@fusion/catalog-contracts";
import { z } from "zod";
import {
  BASE_CLANKER_DEPLOYMENTS,
  type ClankerVersion,
} from "../../../../packages/catalog-domain/src/clanker-deployments";
import type { ClankerLaunch, IndexResult } from "./contract";
import { pairTypeOf } from "./pair";
import { BASE_CHAIN_ID } from "../../config/constants";

const v1 =
  "TokenCreated(address token,uint256 positionId,address,uint256,string name,string symbol,uint256,address,string)";
const v3 = "TokenCreated(address token,uint256 positionId,address,uint256,string name,string symbol,uint256,string)";
// First blocks are deployment receipts on Base, using Sourcify's verified contract ABIs.
// V3 presale reserves a name via PreSaleCreated. Finalization calls the ordinary V3
// factory, which emits TokenCreated. Never synthesize a launch from a reservation.
const events = {
  v0: [
    19_598_626,
    "TokenCreated(address token,uint256 positionId,address,string name,string symbol,uint256,uint256,address)",
  ],
  v1: [22_963_092, v1],
  v2: [23_586_651, v1],
  v3: [25_086_724, v3],
  "v3 presale": [25_086_724, v3],
  "v3.1": [
    27_733_337,
    "TokenCreated(address indexed token,address indexed,address indexed,address,address,uint256 positionId,string name,string symbol,int24,string,uint256,uint256,uint8,address)",
  ],
  v4: [
    31_526_699,
    "TokenCreated(address,address indexed token,address indexed,string,string name,string symbol,string,string,int24,address,bytes32,address paired,address,address,uint256,address[])",
  ],
  v5: [53_331_374, "Launched(address indexed token,bytes32 indexed,address indexed,address paired,uint256,int24)"],
} as const satisfies Record<ClankerVersion, readonly [number, string]>;

export const deployments = BASE_CLANKER_DEPLOYMENTS.map((deployment) => {
  const [firstBlock, abi] = events[deployment.version];
  const event = EventFragment.from(abi);
  if (event.topicHash !== deployment.tokenCreatedTopic)
    throw new Error("Inconsistent Clanker ABI for " + deployment.version);
  return { ...deployment, firstBlock, event };
});
/** The first block any Clanker factory can emit a launch in: the default index start block. */
export const earliestDeploymentBlock = Math.min(...deployments.map((d) => d.firstBlock));

export const quantity = z
  .string()
  .regex(/^0x(0|[1-9a-fA-F][0-9a-fA-F]*)$/)
  .transform(Number)
  .pipe(z.number().int().nonnegative());
export const rpcLog = z.object({
  address: addressSchema.toLowerCase(),
  data: z
    .string()
    .regex(/^0x(?:[0-9a-fA-F]{2})*$/)
    .toLowerCase(),
  topics: z.array(hashSchema.toLowerCase()).min(1).max(4),
  blockNumber: quantity,
  blockHash: hashSchema.toLowerCase(),
  transactionHash: hashSchema.toLowerCase(),
  transactionIndex: quantity,
  logIndex: quantity,
  removed: z.literal(false).optional(),
});
const coder = AbiCoder.defaultAbiCoder();
export function label(bytes: unknown, limit: number): Option<string> {
  if (typeof bytes !== "string") return none();
  try {
    const text = toUtf8String(bytes).trim();
    return text.length && text.length <= limit && !text.includes("\0") ? some(text) : none();
  } catch {
    return none();
  } // ERC-20 strings may contain arbitrary bytes.
}

export function decodeClankerLaunch(input: unknown): IndexResult<ClankerLaunch> {
  const parsed = rpcLog.safeParse(input);
  if (!parsed.success) return err({ code: "MALFORMED_EVENT" });
  const { address, topics, data, blockNumber, blockHash, transactionHash, transactionIndex, logIndex } = parsed.data;
  const deployment = deployments.find((d) => d.factory.toLowerCase() === address);
  if (!deployment) return err({ code: "UNKNOWN_FACTORY" });
  if (topics[0] !== deployment.tokenCreatedTopic) return err({ code: "WRONG_TOPIC" });
  const fields = deployment.event.inputs;
  const indexed = fields.filter((f) => f.indexed);
  if (blockNumber < deployment.firstBlock || indexed.length + 1 !== topics.length)
    return err({ code: "MALFORMED_EVENT" });
  try {
    // Decode string fields as bytes to keep a verified identity when labels are invalid UTF-8.
    const values = new Map<string, unknown>();
    for (const group of [indexed, fields.filter((f) => !f.indexed)]) {
      const raw =
        group === indexed
          ? "0x" +
            topics
              .slice(1)
              .map((topic) => topic.slice(2))
              .join("")
          : data;
      const types = group.map((field) => (field.type === "string" ? "bytes" : field.type));
      const decoded = coder.decode(types, raw);
      if (coder.encode(types, decoded) !== raw) return err({ code: "MALFORMED_EVENT" });
      group.forEach((field, i) => values.set(field.name, decoded[i]));
    }
    const token = values.get("token"),
      position = values.get("positionId"),
      paired = values.get("paired");
    if (typeof token !== "string" || token === ZeroAddress) return err({ code: "MALFORMED_EVENT" });
    return ok({
      chainId: BASE_CHAIN_ID,
      version: deployment.version,
      factory: deployment.factory,
      token: token.toLowerCase(),
      blockNumber,
      blockHash,
      transactionHash,
      transactionIndex,
      logIndex,
      name: label(values.get("name"), 256),
      symbol: label(values.get("symbol"), 64),
      positionId: typeof position === "bigint" ? some(position.toString()) : none(),
      pairType: typeof paired === "string" ? some(pairTypeOf(paired)) : none(),
    });
  } catch {
    return err({ code: "MALFORMED_EVENT" });
  }
}
