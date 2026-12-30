import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { z } from "zod";
import { verifyAnchor } from "../anchor.js";

const rpc = z.object({
  id: z.number(),
  method: z.enum(["eth_chainId", "eth_getBlockByNumber"]),
  params: z.array(z.unknown()).optional(),
});

await test("the startup check accepts only the expected local deployment without requesting historical state", async (t) => {
  const hash = "0x123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0";
  let chain = "0x7a69";
  let number = "0x11";
  const requests: z.output<typeof rpc>[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8").on("data", (chunk: string) => {
      body += chunk;
    });
    request.on("end", () => {
      const query = rpc.parse(JSON.parse(body));
      requests.push(query);
      const result = query.method === "eth_chainId" ? chain : { number, hash, transactions: [] };
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: query.id, result }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const settings = { rpcUrl: "http://127.0.0.1:" + address.port, startBlock: 17, anchorHash: hash } as const;
  assert.deepEqual(await verifyAnchor(settings), { kind: "ok", value: undefined });
  assert.deepEqual(
    requests.map((req) => req.method),
    ["eth_chainId", "eth_getBlockByNumber"],
  );
  assert.deepEqual(requests[1].params, ["0x11", false]);
  assert.deepEqual(
    await verifyAnchor({
      ...settings,
      anchorHash: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    }),
    { kind: "error", error: { code: "FACTORY_ANCHOR_MISMATCH" } },
  );
  number = "0x10";
  assert.deepEqual(await verifyAnchor(settings), { kind: "error", error: { code: "FACTORY_ANCHOR_MISMATCH" } });
  chain = "0x2105";
  requests.length = 0;
  assert.deepEqual(await verifyAnchor(settings), { kind: "error", error: { code: "FACTORY_CHAIN_MISMATCH" } });
  assert.deepEqual(
    requests.map((req) => req.method),
    ["eth_chainId"],
  );
  server.close();
  await once(server, "close");
  assert.deepEqual(await verifyAnchor(settings), { kind: "error", error: { code: "FACTORY_ANCHOR_UNAVAILABLE" } });
});
