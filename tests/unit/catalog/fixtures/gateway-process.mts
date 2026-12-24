// A child process for bootstrap.test: the real gateway on free ports, with its upstream held until the test
// sends "respond".
import { once } from "node:events";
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
const upstream: typeof fetch = async (_url, init) => {
  if (init?.method !== "POST") return Response.json({});
  process.send?.("held");
  await once(process, "message");
  return Response.json({ jsonrpc: "2.0", id: 1, result: "0x7a69" });
};

bootstrap("gateway", loadGatewayEnv(settings), async (config, logger) => {
  const service = gatewayService(config, logger, upstream);
  return ok({
    ...service,
    listen() {
      const [, wallet] = service.servers;
      for (const server of service.servers) server.listen(0, "127.0.0.1");
      wallet.once("listening", () => process.send?.(wallet.address()));
    },
  });
});
