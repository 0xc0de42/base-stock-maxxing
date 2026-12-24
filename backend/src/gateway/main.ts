import { GATEWAY_SERVICE_PORT, GATEWAY_WALLET_PORT } from "../config/constants";
import { loadGatewayEnv } from "../config/env";
import { createLogger, processWriter } from "../config/logger";
import { gatewayListener } from "./listener";

const write = processWriter();
const parsed = loadGatewayEnv(process.env);
if (parsed.kind === "error") {
  const { code, field } = parsed.error;
  createLogger({ write }).error("config.invalid", { code, field });
  process.exitCode = 1;
} else {
  const host = parsed.value.APP_ENV === "dev" ? "0.0.0.0" : "127.0.0.1";
  const logger = createLogger({ level: parsed.value.LOG_LEVEL, write });
  gatewayListener(parsed.value, "service", logger).listen(GATEWAY_SERVICE_PORT, host);
  gatewayListener(parsed.value, "wallet", logger).listen(GATEWAY_WALLET_PORT, host);
}
