import { configErrorLine, loadGatewayEnv } from "../config/env";
import { gatewayListener } from "./listener";

const parsed = loadGatewayEnv(process.env);
if (parsed.kind === "error") {
  console.error(configErrorLine(parsed.error));
  process.exitCode = 1;
} else {
  const host = parsed.value.APP_ENV === "dev" ? "0.0.0.0" : "127.0.0.1";
  gatewayListener(parsed.value, "service").listen(8080, host);
  gatewayListener(parsed.value, "wallet").listen(8546, host);
}
