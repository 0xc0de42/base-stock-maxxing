// A child process for bootstrap.test: the real gateway on free ports, with its upstream held until the test
// sends "respond". On "break" the gateway fails with part of the wallet's response already sent.
import { once } from "node:events";
import type { ServerResponse } from "node:http";
import { ok } from "@fusion/catalog-contracts";
import { bootstrap } from "../../../../backend/src/bootstrap.ts";
import { loadGatewayEnv } from "../../../../backend/src/config/env.ts";
import { gatewayService } from "../../../../backend/src/gateway/service.ts";

const settings = {
  APP_ENV: "dev",
  PUBLIC_APP_ORIGIN: "http://127.0.0.1:34177",
  BACKEND_AUTH_MODE: "token",
  BACKEND_SERVICE_TOKEN: "dev".repeat(12),
};
let latest: ServerResponse | undefined;
const upstream: typeof fetch = async (_url, init) => {
  if (init?.method !== "POST") return Response.json({});
  process.send?.("held");
  const [command] = await once(process, "message");
  if (command === "break") {
    latest?.writeHead(200).write("partial");
    throw new TypeError("broken after the headers");
  }
  return Response.json({ jsonrpc: "2.0", id: 1, result: "0x7a69" });
};

bootstrap("gateway", loadGatewayEnv(settings), async (config, logger) => {
  const service = gatewayService(config, logger, upstream);
  service.servers[1].prependListener("request", (_request, response) => {
    latest = response;
  });
  return ok({
    ...service,
    listen() {
      const [, wallet] = service.servers;
      for (const server of service.servers) server.listen(0, "127.0.0.1");
      wallet.once("listening", () => process.send?.(wallet.address()));
    },
  });
});
