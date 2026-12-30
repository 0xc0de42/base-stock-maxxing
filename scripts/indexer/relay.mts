import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request, type ServerResponse } from "node:http";
import { host } from "./local.mjs";

// Forward real Ponder traffic, with deterministic faults at the HTTP boundary.
// Delaying the upstream live request changes its baseline without manufacturing
// a payload. Duplicate only complete, unmodified SSE messages.
export async function sqlRelay(sqlUrl: string) {
  const streams = new Set<ServerResponse>();
  const pendingLive = new Set<() => void>();
  const pendingDb = new Set<() => void>();
  const faults = { holdLive: false, holdDb: false, duplicate: false, notReady: false };
  const counts = { live: 0, db: 0, notReady: 0, duplicates: 0 };
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", sqlUrl);
    const live = url.pathname === "/sql/live";
    const ready = url.pathname === "/ready";
    if (url.origin !== new URL(sqlUrl).origin || (!live && !ready && url.pathname !== "/sql/db")) {
      res.writeHead(403).end();
      return;
    }
    if (ready && faults.notReady) {
      counts.notReady++;
      res.writeHead(503).end("Historical indexing is not complete.");
      return;
    }
    const pending = live ? pendingLive : pendingDb;
    function forward() {
      pending.delete(forward);
      if (res.destroyed) return;
      if (live) {
        counts.live++;
        streams.add(res);
      } else counts.db++;
      const upstream = request(url, (response) => {
        res.writeHead(response.statusCode ?? 502, response.headers);
        if (!live || !faults.duplicate || response.statusCode !== 200) {
          response.pipe(res);
          return;
        }
        let buffer = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          buffer += chunk;
          const frames = buffer.split("\n\n");
          buffer = frames.pop() ?? "";
          for (const frame of frames) {
            res.write(frame + "\n\n");
            res.write(frame + "\n\n");
            counts.duplicates++;
          }
        });
        response.on("end", () => res.end(buffer));
      });
      upstream.on("error", () => res.destroy());
      res.on("close", () => {
        upstream.destroy();
        streams.delete(res);
      });
      upstream.end();
    }
    res.on("close", () => pending.delete(forward));
    if (live ? faults.holdLive : faults.holdDb) pending.add(forward);
    else forward();
  }).listen(0, host);
  await once(server, "listening");
  const socket = server.address();
  assert.ok(socket && typeof socket === "object");
  function release() {
    faults.holdLive = false;
    faults.holdDb = false;
    for (const forward of [...pendingLive, ...pendingDb]) forward();
  }
  function disconnect() {
    for (const stream of streams) stream.destroy();
  }
  async function stop() {
    server.close();
    server.closeAllConnections();
    await once(server, "close");
  }
  return {
    sqlUrl: `http://${host}:${socket.port}/sql`,
    counts,
    streams,
    pendingLive,
    pendingDb,
    faults,
    release,
    disconnect,
    stop,
  };
}

// Pause the first real historical log fetch until the live middleware has
// been checked. This removes the race with a fast local backfill.
export async function backfillRpc(rpcUrl: string) {
  const pause = Promise.withResolvers<void>();
  let paused = false;
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      function forward() {
        if (res.destroyed) return;
        const upstream = request(
          rpcUrl,
          { method: "POST", headers: { "Content-Type": "application/json" } },
          (response) => {
            res.writeHead(response.statusCode ?? 502, response.headers);
            response.pipe(res);
          },
        );
        upstream.on("error", () => res.destroy());
        upstream.end(body);
      }
      if (body.includes('"eth_getLogs"')) {
        paused = true;
        void pause.promise.then(forward);
      } else forward();
    });
  }).listen(0, host);
  await once(server, "listening");
  const socket = server.address();
  assert.ok(socket && typeof socket === "object");
  return {
    url: `http://${host}:${socket.port}`,
    paused: () => paused,
    release: pause.resolve,
    async stop() {
      pause.resolve();
      server.close();
      server.closeAllConnections();
      await once(server, "close");
    },
  };
}
