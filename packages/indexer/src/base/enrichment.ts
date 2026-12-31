import { none, some, type Option } from "@fusion/catalog-contracts";
import {
  decodeAbiParameters,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionData,
  encodeFunctionResult,
  isHex,
  multicall3Abi,
  parseAbiItem,
  parseAbiParameters,
  toHex,
  type Address,
  type Hash,
  type Hex,
} from "viem";
import { contractAddress } from "../sources.js";
import type { Request } from "./archive.js";
import { launchLabel, type Launch } from "./events.js";

const multicall = "0xca11bde05977b3631167028862be2a173976ca11";
const manager = "0x03a520b32c04bf3beef7beb72e919cf822ed34f1";
const position = parseAbiItem(
  "function positions(uint256) view returns (uint96,address,address,address,uint24,int24,int24,uint128,uint256,uint256,uint128,uint128)",
);
const aggregate = { abi: multicall3Abi, functionName: "aggregate3" } as const;
const bytes = parseAbiParameters("bytes");
type Position = { token0: Address; token1: Address; fee: number };
type Call = { target: Address; callData: Hex; accept: (value: Hex) => boolean };

export function parsePosition(token: Address, data: Hex): Option<Position> {
  try {
    const values = decodeAbiParameters(position.outputs, data);
    if (encodeAbiParameters(position.outputs, values) !== data) return none();
    const a = contractAddress.safeParse(values[2]);
    const b = contractAddress.safeParse(values[3]);
    if (!a.success || !b.success || a.data >= b.data || (token !== a.data && token !== b.data)) return none();
    return some({ token0: a.data, token1: b.data, fee: values[4] });
  } catch {
    return none();
  }
}

export function parseLabel(data: Hex, limit: number) {
  try {
    const decoded = decodeAbiParameters(bytes, data);
    if (encodeAbiParameters(bytes, decoded) !== data) return none<string>();
    return launchLabel(decoded[0], limit);
  } catch {
    return none<string>();
  }
}

// Untrusted labels run separately from position reads. Leave failed subcalls
// absent after a bounded retry so they cannot hold up launch coverage.
async function collect(request: Request, hash: Hash, calls: Call[]) {
  let pending = calls;
  for (let attempt = 0; attempt < 2 && pending.length; attempt++) {
    const retry: Call[] = [];
    for (let offset = 0; offset < pending.length; offset += 16) {
      const batch = pending.slice(offset, offset + 16);
      const data = encodeFunctionData({
        ...aggregate,
        args: [
          [
            { target: multicall, callData: "0x3408e470", allowFailure: false },
            ...batch.map(({ target, callData }) => ({ target, callData, allowFailure: true })),
          ],
        ],
      });
      const result = await request("eth_call", [
        { to: multicall, gas: toHex(2_000_000), data },
        { blockHash: hash, requireCanonical: true },
      ]);
      if (result.kind === "error" || !isHex(result.value) || result.value.length > 64_000) {
        retry.push(...batch);
        continue;
      }
      try {
        const rows = decodeFunctionResult({ ...aggregate, data: result.value });
        if (
          rows.length !== batch.length + 1 ||
          !rows[0].success ||
          rows[0].returnData !== toHex(8453, { size: 32 }) ||
          encodeFunctionResult({ ...aggregate, result: rows }) !== result.value
        ) {
          retry.push(...batch);
          continue;
        }
        for (const [index, call] of batch.entries()) {
          const row = rows[index + 1];
          if (!row.success || !call.accept(row.returnData)) retry.push(call);
        }
      } catch {
        retry.push(...batch);
      }
    }
    pending = retry;
  }
}

export async function enrich(request: Request, hash: Hash, launches: Launch[]) {
  const positions: Call[] = [];
  const labels: Call[] = [];
  const results = launches.map((launch) => ({ ...launch, position: none<Position>() }));
  for (const item of results) {
    if (item.positionId.kind === "some") {
      positions.push({
        target: manager,
        callData: encodeFunctionData({ abi: [position], functionName: "positions", args: [item.positionId.value] }),
        accept(data) {
          const parsed = parsePosition(item.token, data);
          if (parsed.kind === "none") return false;
          item.position = parsed;
          const { token0, token1 } = parsed.value;
          item.paired = some(token0 === item.token ? token1 : token0);
          return true;
        },
      });
    }
    if (item.version === "v5") {
      for (const [field, selector, limit] of [
        ["name", "0x06fdde03", 256],
        ["symbol", "0x95d89b41", 64],
      ] as const) {
        labels.push({
          target: item.token,
          callData: selector,
          accept(data) {
            item[field] = parseLabel(data, limit);
            return item[field].kind === "some";
          },
        });
      }
    }
  }
  await Promise.all([collect(request, hash, positions), collect(request, hash, labels)]);
  return results;
}
