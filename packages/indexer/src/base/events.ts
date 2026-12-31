import {
  BASE_CLANKER_DEPLOYMENTS,
  err,
  none,
  ok,
  some,
  type ClankerVersion,
  type Option,
  type PairType,
  type Result,
} from "@fusion/catalog-contracts";
import {
  concatHex,
  decodeAbiParameters,
  encodeAbiParameters,
  isHex,
  parseAbiItem,
  toEventSelector,
  zeroAddress,
  type AbiEvent,
  type AbiParameter,
  type Address,
  type Hash,
  type Hex,
} from "viem";
import { batch } from "../creation.js";
import { label } from "../initialization.js";
import { blockHash, contractAddress } from "../sources.js";

// The v3 presale contract reserves names. Only TokenCreated, never PreSaleCreated,
// can establish a launch. V4.1 shares the v4 factory and signature.
export const events = {
  v0: parseAbiItem(
    "event TokenCreated(address token,uint256 positionId,address,string name,string symbol,uint256,uint256,address)",
  ),
  v1: parseAbiItem(
    "event TokenCreated(address token,uint256 positionId,address,uint256,string name,string symbol,uint256,address,string)",
  ),
  v3: parseAbiItem(
    "event TokenCreated(address token,uint256 positionId,address,uint256,string name,string symbol,uint256,string)",
  ),
  v31: parseAbiItem(
    "event TokenCreated(address indexed token,address indexed,address indexed,address,address,uint256 positionId,string name,string symbol,int24,string,uint256,uint256,uint8,address)",
  ),
  v4: parseAbiItem(
    "event TokenCreated(address,address indexed token,address indexed,string,string name,string symbol,string,string,int24,address,bytes32 poolId,address paired,address,address,uint256,address[])",
  ),
  v5: parseAbiItem(
    "event Launched(address indexed token,bytes32 indexed poolId,address indexed,address paired,uint256,int24)",
  ),
};
const sources = {
  v0: [19_598_626, events.v0],
  v1: [22_963_092, events.v1],
  v2: [23_586_651, events.v1],
  v3: [25_086_724, events.v3],
  "v3 presale": [25_086_724, events.v3],
  "v3.1": [27_733_337, events.v31],
  v4: [31_526_699, events.v4],
  v5: [53_331_374, events.v5],
} as const satisfies Record<ClankerVersion, readonly [number, AbiEvent]>;

export const deployments = BASE_CLANKER_DEPLOYMENTS.map(({ version, factory, tokenCreatedTopic }) => {
  const [firstBlock, event] = sources[version];
  if (toEventSelector(event) !== tokenCreatedTopic) throw new Error("INCONSISTENT_LAUNCH_ABI");
  return { version, factory: contractAddress.parse(factory), tokenCreatedTopic, firstBlock, event };
});
export const earliestDeploymentBlock = Math.min(...deployments.map((d) => d.firstBlock));
export type LaunchLog = ReturnType<typeof batch.parse>[number];
export type Launch = {
  version: ClankerVersion;
  factory: Address;
  token: Address;
  name: Option<string>;
  symbol: Option<string>;
  positionId: Option<bigint>;
  paired: Option<Address>;
  poolId: Option<Hash>;
};

export function pairTypeOf(currency: Address): PairType {
  if (currency === zeroAddress) return "ETH";
  if (currency === "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913") return "USDC";
  return currency === "0x4200000000000000000000000000000000000006" ? "WETH" : "OTHER";
}

export function launchLabel(value: unknown, limit: number): Option<string> {
  if (!isHex(value)) return none();
  const text = label(value);
  if (text.kind === "none") return none();
  const trimmed = text.value.trim();
  return trimmed.length && trimmed.length <= limit ? some(trimmed) : none();
}

// Read Solidity strings as bytes before fatal UTF-8 validation. Ponder's
// convenience arguments can be positional and can replace malformed bytes.
function decodeFields(event: AbiEvent, topics: Hash[], data: Hex): Option<Map<string, unknown>> {
  const values = new Map<string, unknown>();
  const fields = event.inputs.filter((field) => field.indexed);
  if (fields.length !== topics.length) return none();
  try {
    for (const [group, raw] of [
      [fields, concatHex(topics)],
      [event.inputs.filter((field) => !field.indexed), data],
    ] as const) {
      if (!group.length) continue;
      const types: AbiParameter[] = group.map((field) => (field.type === "string" ? { type: "bytes" } : field));
      const decoded = decodeAbiParameters(types, raw);
      if (encodeAbiParameters(types, decoded) !== raw) return none();
      for (const [index, field] of group.entries()) if (field.name) values.set(field.name, decoded[index]);
    }
    return some(values);
  } catch {
    return none();
  }
}

type DecodeError = { code: "MALFORMED_EVENT" | "UNKNOWN_FACTORY" | "WRONG_TOPIC" };
export function decodeClankerLaunch(input: unknown): Result<Launch, DecodeError> {
  const parsed = batch.element.safeParse(input);
  const malformed = err({ code: "MALFORMED_EVENT" } as const);
  if (!parsed.success) return malformed;
  const { address, topics, data, blockNumber } = parsed.data;
  const deployment = deployments.find((d) => d.factory === address);
  if (!deployment) return err({ code: "UNKNOWN_FACTORY" });
  if (topics[0] !== deployment.tokenCreatedTopic) return err({ code: "WRONG_TOPIC" });
  if (Number(blockNumber) < deployment.firstBlock) return malformed;
  const fields = decodeFields(deployment.event, topics.slice(1), data);
  if (fields.kind === "none") return malformed;
  const token = contractAddress.safeParse(fields.value.get("token"));
  const position = fields.value.get("positionId");
  const paired = batch.element.shape.address.safeParse(fields.value.get("paired"));
  const poolId = blockHash.safeParse(fields.value.get("poolId"));
  if (!token.success || (fields.value.has("poolId") && !poolId.success)) return malformed;
  return ok({
    version: deployment.version,
    factory: deployment.factory,
    token: token.data,
    name: launchLabel(fields.value.get("name"), 256),
    symbol: launchLabel(fields.value.get("symbol"), 64),
    positionId: typeof position === "bigint" ? some(position) : none(),
    paired: paired.success ? some(paired.data) : none(),
    poolId: poolId.success ? some(poolId.data) : none(),
  });
}
