import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { text } from "node:stream/consumers";
import type { TestContext } from "node:test";
import { ZeroAddress, ZeroHash, type JsonRpcProvider } from "ethers";
import { z } from "zod";

const rpcRequest = z.object({ id: z.number(), method: z.string(), params: z.array(z.unknown()) });
const rpcCall = z.object({ to: z.string(), data: z.string() });

/** Serves a fixture's provider over HTTP, for code that opens its own RPC client. `refuse` throws to fail a request. */
export async function serveFork(t: TestContext, provider: JsonRpcProvider,
  refuse: (method: string, data: string) => void = () => {}): Promise<string> {
  async function answer({ method, params }: z.infer<typeof rpcRequest>): Promise<unknown> {
    const call = method === "eth_call" ? rpcCall.parse(params[0]) : undefined;
    refuse(method, call?.data ?? "");
    if (call) return provider.call({ ...call, blockTag: Number(params[1]) });
    if (method === "eth_chainId") return "0x7a69";
    if (method === "eth_getCode") return provider.getCode(String(params[0]), Number(params[1]));
    if (method === "eth_getLogs") return provider.getLogs(z.object({ address: z.string().optional() }).parse(params[0]));
    if (method !== "eth_getBlockByNumber") return provider.send(method, params);
    const found = await provider.getBlock(params[0] === "latest" ? "latest" : Number(params[0]));
    assert.ok(found);
    return { ...found, parentHash: ZeroHash, nonce: "0x0000000000000000", difficulty: "0x0", gasLimit: "0x0", gasUsed: "0x0",
      miner: ZeroAddress, extraData: "0x", baseFeePerGas: null, transactions: [] };
  }
  const server = createServer(async (request, response) => {
    const body: unknown = JSON.parse(await text(request));
    const calls = z.array(rpcRequest).parse([body].flat());
    const replies = await Promise.all(calls.map(call => answer(call).then(
      result => ({ jsonrpc: "2.0", id: call.id, result }),
      (error: Error) => ({ jsonrpc: "2.0", id: call.id, error: { code: -32603, message: error.message } }))));
    response.setHeader("content-type", "application/json").end(JSON.stringify(Array.isArray(body) ? replies : replies[0]));
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}
