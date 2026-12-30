import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { toHex, type Hash } from "viem";
import { z } from "zod";
import { host } from "./local.mjs";
import type { PostgresFixture } from "./postgres.mjs";

// The dump stays inside this disposable PostgreSQL 16 container. Retain the
// original database under another name so a restore cannot reuse any rows.
export function backup(pg: PostgresFixture) {
  assert.match(pg.containerId, /^[0-9a-f]{64}$/);
  function execute(program: string, ...args: string[]) {
    const result = spawnSync(
      "docker",
      ["--host=unix:///var/run/docker.sock", "exec", pg.containerId, program, "-U", "postgres", ...args],
      {
        env: { PATH: process.env.PATH },
        timeout: 30_000,
        encoding: "utf8",
      },
    );
    assert.equal(result.status, 0, program + " failed: " + result.stderr);
  }
  const file = "/tmp/indexer_fixture.dump";
  execute("pg_dump", "-Fc", "-f", file, "indexer_fixture");
  return function restore() {
    execute(
      "psql",
      "-X",
      "-v",
      "ON_ERROR_STOP=1",
      "-d",
      "postgres",
      "-c",
      "ALTER DATABASE indexer_fixture RENAME TO before_restore",
    );
    execute("pg_restore", "--exit-on-error", "--create", "-d", "postgres", file);
  };
}

const request = z.object({
  method: z.string(),
  id: z.union([z.number(), z.string()]),
  params: z.array(z.unknown()).default([]),
});
const historyMethods = new Set([
  "eth_chainId",
  "eth_blockNumber",
  "anvil_metadata",
  "eth_getBlockByNumber",
  "eth_getBlockByHash",
  "eth_getTransactionByHash",
  "eth_getTransactionReceipt",
  "eth_getBlockReceipts",
  "eth_getLogs",
]);

// Ponder's sole RPC URL. Inspect every batch entry. No tracing or other
// state APIs can pass, even if the node could answer from retained history.
export async function auditRpc(rpc: string, head: { number: bigint; hash: Hash }, missing?: Hash) {
  const methods: Record<string, number> = {};
  const denied: string[] = [];
  let withheld = 0;
  const pinned = z.object({ blockHash: z.literal(head.hash), requireCanonical: z.literal(true) });
  async function forward(entry: unknown) {
    const { method, params, id } = request.parse(entry);
    methods[method] = (methods[method] ?? 0) + 1;
    if (method === "eth_getTransactionReceipt" && missing && params[0] === missing) {
      withheld++;
      return { jsonrpc: "2.0", id, result: null };
    }
    const current =
      (method === "eth_call" || method === "eth_getCode") &&
      (params[1] === toHex(head.number) || pinned.safeParse(params[1]).success);
    if (!current && !historyMethods.has(method)) {
      denied.push(method);
      return { jsonrpc: "2.0", id, error: { code: -32601, message: "Forbidden replay request" } };
    }
    const response = await fetch(rpc, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(entry),
      signal: AbortSignal.timeout(5_000),
    });
    assert.ok(response.ok);
    const value: unknown = await response.json();
    return value;
  }
  const server = createServer(async (req, res) => {
    try {
      req.setEncoding("utf8");
      let body = "";
      for await (const chunk of req) body += chunk;
      const data: unknown = JSON.parse(body);
      const response = Array.isArray(data) ? await Promise.all(data.map(forward)) : await forward(data);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(response));
    } catch {
      denied.push("RPC_FORWARD_FAILED");
      res.writeHead(502).end();
    }
  }).listen(0, host);
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    url: `http://${host}:${address.port}`,
    methods,
    async stop() {
      server.close();
      server.closeAllConnections();
      await once(server, "close");
      assert.deepEqual(denied, [], "No historical state, unpinned state, trace or unknown RPC requests");
      if (missing) assert.ok(withheld > 0, "The required receipt was actually requested");
    },
  };
}
