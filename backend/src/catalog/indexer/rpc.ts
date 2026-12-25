import { AbiCoder } from "ethers";
import { z } from "zod";
import { addressSchema, err, hashSchema, none, ok, some, type Option, type PairType } from "@fusion/catalog-contracts";
import type { BasePin } from "../../../../packages/fusion-read/src/baseFork";
import type { RpcRequestSettings } from "../../config/env";
import { tryDecode } from "../../decode";
import type { BlockRange, ClankerIndex, ClankerLaunch, IndexError, IndexResult, ReceiptBatch } from "./contract";
import { decodeClankerLaunch, deployments, label, quantity } from "./events";
import { positionCall, positionPairType } from "./pair";

const hex = (n: number) => "0x" + n.toString(16);
const block = z.object({ number: quantity, hash: hashSchema.toLowerCase(), transactions: z.array(hashSchema) });
const receipt = z.object({
  transactionHash: hashSchema.toLowerCase(),
  transactionIndex: quantity,
  blockHash: hashSchema.toLowerCase(),
  blockNumber: quantity,
  status: z.enum(["0x0", "0x1"]),
  logs: z.array(z.unknown()),
});
const envelope = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.number().int(),
  result: z.unknown().optional(),
  error: z.object({ code: z.number(), message: z.string() }).optional(),
});
const emitter = z.object({ address: addressSchema.toLowerCase(), topics: z.array(hashSchema.toLowerCase()) });
const factories = new Set(deployments.map((d) => d.factory.toLowerCase()));
const topics = new Set<string>(deployments.map((d) => d.tokenCreatedTopic));

function rpcError(code: number, message: string): IndexError {
  if ([429, -32011].includes(code) || /throttl|rate limit|too many requests/i.test(message))
    return { code: "THROTTLED" };
  const cap = /(?:limited to a |ranges over |maximum block range (?:of |is )?)(\d+)/i.exec(message);
  if (
    cap ||
    [-32615, -32005].includes(code) ||
    /block range|too many results|response size|limit exceeded/i.test(message)
  ) {
    const limit = Number(cap?.[1]);
    return { code: "RANGE_LIMIT", limit: Number.isSafeInteger(limit) && limit > 0 ? some(limit) : none() };
  }
  return { code: /timeout|timed out/i.test(message) ? "TIMEOUT" : "RPC_FAILURE" };
}
type Call = { method: string; params: unknown[] };
const failure = err<IndexError>({ code: "INVALID_RESPONSE" });
const coder = AbiCoder.defaultAbiCoder();
function decodeLabel(value: unknown, max: number) {
  if (typeof value !== "string") return none<string>();
  return tryDecode(() => label(coder.decode(["bytes"], value)[0], max));
}

/** The launch index's client of the local fork, which holds Base's history through the pin. It keeps no state,
 * so every reader can share one. */
export function baseRpc(config: RpcRequestSettings, pin: BasePin, fetcher: typeof fetch = fetch) {
  const lastBlock = pin.blockNumber;
  async function send(calls: Call[]): Promise<IndexResult<unknown[]>> {
    const requests = calls.map(({ method, params }, i) => ({ jsonrpc: "2.0", id: i + 1, method, params }));
    try {
      const response = await fetcher(config.RPC_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(requests.length === 1 ? requests[0] : requests),
        redirect: "error",
        signal: AbortSignal.timeout(config.RPC_REQUEST_TIMEOUT_MS),
      });
      if (response.status === 429) return err({ code: "THROTTLED" });
      if (response.status === 413 && !response.headers.get("content-type")?.includes("json"))
        return err({ code: "RANGE_LIMIT", limit: none() });
      if (response.status >= 500) return err({ code: "RPC_FAILURE" });
      const json: unknown = await response.json();
      const parsed = z.array(envelope).safeParse(Array.isArray(json) ? json : [json]);
      if (!parsed.success || parsed.data.length !== calls.length) return failure;
      const results: unknown[] = [];
      for (const entry of parsed.data.sort((a, b) => a.id - b.id)) {
        if (entry.id !== results.length + 1) return failure;
        if (entry.error) return err(rpcError(entry.error.code, entry.error.message));
        results.push(entry.result);
      }
      return ok(results);
    } catch (cause) {
      return err({ code: cause instanceof Error && cause.name === "TimeoutError" ? "TIMEOUT" : "RPC_FAILURE" });
    }
  }
  async function one(method: string, params: unknown[]): Promise<IndexResult<unknown>> {
    const result = await send([{ method, params }]);
    return result.kind === "ok" ? ok(result.value[0]) : result;
  }
  async function readBlock(height: number | "latest"): Promise<IndexResult<z.infer<typeof block>>> {
    const raw = await one("eth_getBlockByNumber", [height === "latest" ? height : hex(height), false]);
    if (raw.kind === "error") return raw;
    const parsed = block.safeParse(raw.value);
    if (!parsed.success || (height !== "latest" && parsed.data.number !== height)) return failure;
    return ok(parsed.data);
  }
  function receiptEvents(
    value: unknown,
    txHash: string,
  ): IndexResult<{ blockNumber: number; launches: ClankerLaunch[] }> {
    const item = receipt.safeParse(value);
    if (!item.success || item.data.blockNumber > lastBlock || item.data.transactionHash !== txHash) return failure;
    const launches: ClankerLaunch[] = [];
    for (const raw of item.data.logs) {
      const source = emitter.safeParse(raw);
      if (!source.success) return failure;
      if (!factories.has(source.data.address) || !topics.has(source.data.topics[0])) continue;
      const decoded = decodeClankerLaunch(raw);
      if (decoded.kind === "error") return decoded;
      const launch = decoded.value;
      if (
        item.data.status !== "0x1" ||
        launch.blockNumber !== item.data.blockNumber ||
        launch.blockHash !== item.data.blockHash ||
        launch.transactionHash !== txHash ||
        launch.transactionIndex !== item.data.transactionIndex
      )
        return failure;
      launches.push(launch);
    }
    return ok({ blockNumber: item.data.blockNumber, launches });
  }
  /** One entry per launch, none when its evidence names no pair. Launches with an LP position
   * read it at their launch block. The others read their launch event again. */
  async function pairTypes(launches: readonly ClankerLaunch[]): Promise<IndexResult<Option<PairType>[]>> {
    const evidence = await send(
      launches.map(({ positionId, blockNumber, transactionHash }) =>
        positionId.kind === "some"
          ? { method: "eth_call", params: [positionCall(positionId.value), hex(blockNumber)] }
          : { method: "eth_getTransactionReceipt", params: [transactionHash] },
      ),
    );
    if (evidence.kind === "error") return evidence;
    const pairs: Option<PairType>[] = [];
    for (const [i, launch] of launches.entries()) {
      if (launch.positionId.kind === "some") {
        pairs.push(positionPairType(launch.token, evidence.value[i]));
        continue;
      }
      const decoded = receiptEvents(evidence.value[i], launch.transactionHash);
      if (decoded.kind === "error") return decoded;
      pairs.push(
        decoded.value.launches.find((l) => l.logIndex === launch.logIndex && l.token === launch.token)?.pairType ??
          none(),
      );
    }
    return ok(pairs);
  }
  return {
    /** The pin's block: nothing after it is source-chain evidence. */
    lastBlock,
    readBlock,
    pairTypes,
    async checkChain(): Promise<IndexResult<void>> {
      const value = await one("eth_chainId", []);
      if (value.kind === "error") return value;
      return value.value === "0x7a69" ? ok(undefined) : err({ code: "WRONG_CHAIN" });
    },
    /** Receipts without a launch the index accepts are excluded before their block headers
     * are requested. A missing receipt (not on the fork) fails the batch. */
    async receiptBatch(hashes: string[], accepts: ClankerIndex["accepts"]): Promise<IndexResult<ReceiptBatch>> {
      const txs = await send(hashes.map((hash) => ({ method: "eth_getTransactionReceipt", params: [hash] })));
      if (txs.kind === "error") return txs;
      const batch: ReceiptBatch = { launches: [], excluded: [] };
      for (const [i, tx] of txs.value.entries()) {
        const decoded = receiptEvents(tx, hashes[i]);
        if (decoded.kind === "error") return decoded;
        const { blockNumber } = decoded.value;
        const launches = decoded.value.launches.filter((launch) => accepts(launch));
        if (launches.length) batch.launches.push(...launches);
        else
          batch.excluded.push({
            transactionHash: hashes[i],
            blockNumber,
            reason: decoded.value.launches.length ? "BELOW_START" : "NO_LAUNCH",
          });
      }
      const { launches } = batch;
      if (!launches.length) return ok(batch);
      const heights = [...new Set(launches.map((l) => l.blockNumber))];
      const headers = await send(heights.map((n) => ({ method: "eth_getBlockByNumber", params: [hex(n), false] })));
      if (headers.kind === "error") return headers;
      for (const [i, header] of headers.value.entries()) {
        const parsed = block.safeParse(header);
        if (!parsed.success || parsed.data.number !== heights[i]) return failure;
        for (const launch of launches.filter((l) => l.blockNumber === heights[i])) {
          if (
            parsed.data.hash !== launch.blockHash ||
            parsed.data.transactions[launch.transactionIndex]?.toLowerCase() !== launch.transactionHash
          )
            return err({ code: "REORG" });
        }
      }
      return ok(batch);
    },
    async logs(range: BlockRange): Promise<IndexResult<ClankerLaunch[]>> {
      if (range.to > lastBlock) return failure;
      const active = deployments.filter((d) => d.firstBlock <= range.to);
      const raw = await one("eth_getLogs", [
        {
          fromBlock: hex(range.from),
          toBlock: hex(range.to),
          address: active.map((d) => d.factory),
          topics: [[...new Set(active.map((d) => d.tokenCreatedTopic))]],
        },
      ]);
      if (raw.kind === "error") return raw;
      if (!Array.isArray(raw.value)) return failure;
      const count = raw.value.length;
      // Split round result counts as well as explicit errors: some providers truncate silently.
      if (count >= 1000 || (count >= 10 && count % 10 === 0)) return err({ code: "RANGE_LIMIT", limit: none() });
      const launches: ClankerLaunch[] = [];
      for (const item of raw.value) {
        const launch = decodeClankerLaunch(item);
        if (launch.kind === "error") return launch;
        if (launch.value.blockNumber < range.from || launch.value.blockNumber > range.to) return failure;
        launches.push(launch.value);
      }
      return ok(launches);
    },
    async reconcile(header: z.infer<typeof block>): Promise<IndexResult<ClankerLaunch[]>> {
      const raw = await one("eth_getBlockReceipts", [hex(header.number)]);
      if (raw.kind === "error") return raw;
      if (!Array.isArray(raw.value) || raw.value.length !== header.transactions.length)
        return err({ code: "INCOMPLETE_RECEIPTS" });
      const launches: ClankerLaunch[] = [];
      for (const [i, value] of raw.value.entries()) {
        const tx = receipt.safeParse(value);
        if (
          !tx.success ||
          tx.data.blockHash !== header.hash ||
          tx.data.transactionIndex !== i ||
          tx.data.blockNumber !== header.number
        )
          return err({ code: "INCOMPLETE_RECEIPTS" });
        const decoded = receiptEvents(value, header.transactions[i].toLowerCase());
        if (decoded.kind === "error") return decoded;
        launches.push(...decoded.value.launches);
      }
      return ok(launches);
    },
    async enrich(launches: ClankerLaunch[]): Promise<void> {
      const missing = launches.filter((l) => l.version === "v5");
      for (let i = 0; i < missing.length; i += 4) {
        const group = missing.slice(i, i + 4);
        const labels = await send(
          group.flatMap((l) =>
            ["0x06fdde03", "0x95d89b41"].map((data) => ({
              method: "eth_call",
              params: [{ to: l.token, data }, hex(l.blockNumber)],
            })),
          ),
        );
        // Name and ticker are optional and never establish provenance.
        if (labels.kind === "error") continue;
        group.forEach((launch, j) => {
          launch.name = decodeLabel(labels.value[j * 2], 256);
          launch.symbol = decodeLabel(labels.value[j * 2 + 1], 64);
        });
      }
      const unpaired = launches.filter((l) => l.pairType.kind === "none");
      for (let i = 0; i < unpaired.length; i += 4) {
        const group = unpaired.slice(i, i + 4);
        const pairs = await pairTypes(group);
        // The pair backfill retries what is missing here.
        if (pairs.kind === "ok")
          group.forEach((launch, j) => {
            launch.pairType = pairs.value[j];
          });
      }
    },
  };
}
export type BaseRpc = ReturnType<typeof baseRpc>;
