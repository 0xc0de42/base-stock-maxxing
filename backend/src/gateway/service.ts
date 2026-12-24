import type { Service } from "../bootstrap";
import { GATEWAY_SERVICE_PORT, GATEWAY_SHUTDOWN_TIMEOUT_MS, GATEWAY_WALLET_PORT } from "../config/constants";
import type { GatewayEnv } from "../config/env";
import type { Logger } from "../config/logger";
import { gatewayListener } from "./listener";

/** The gateway's two listeners. They hold nothing to release beyond their open requests. */
export function gatewayService(config: GatewayEnv, logger: Logger, transport: typeof fetch = fetch): Service {
  const host = config.APP_ENV === "dev" ? "0.0.0.0" : "127.0.0.1";
  const service = gatewayListener(config, "service", logger, transport);
  const wallet = gatewayListener(config, "wallet", logger, transport);
  return {
    servers: [service, wallet],
    listen() {
      service.listen(GATEWAY_SERVICE_PORT, host);
      wallet.listen(GATEWAY_WALLET_PORT, host);
    },
    stop: async () => {},
    shutdownTimeoutMs: GATEWAY_SHUTDOWN_TIMEOUT_MS,
  };
}
