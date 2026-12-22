import { splitGateway } from "../../../packages/fusion-read/src/splitConfig";
import { gatewayListener } from "./listener";

const parsed = splitGateway(process.env);
if (parsed.kind === "error") {
  console.error("gateway.config", parsed.error);
  process.exitCode = 1;
} else {
  const host = parsed.value.APP_ENV === "dev" ? "0.0.0.0" : "127.0.0.1";
  gatewayListener(parsed.value, "service").listen(8080, host);
  gatewayListener(parsed.value, "wallet").listen(8546, host);
}
