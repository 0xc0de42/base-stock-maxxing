/** Entry point of the bundle that fusion-runtime.service and fusion-credential.service run through /opt/base-stock/current/host/runtime.mjs.
 * It is always the program itself: a main-module check would compare that symlink with its resolved path. */
import type { Result } from "../../packages/catalog-contracts/src/result.js";
import { boot, renew, shutdown } from "./host-runtime.mjs";
import { cancelOperations, localHost } from "./staging-host.mjs";
import type { DeployError } from "./staging-policy.mjs";

async function main(operation: string | undefined, extra: string[]): Promise<Result<unknown, DeployError>> {
  if (!extra.length && operation === "boot") return await boot(localHost);
  if (!extra.length && operation === "shutdown") return await shutdown(localHost);
  if (!extra.length && operation === "renew") return await renew(localHost);
  return { kind: "error", error: { code: "INVALID_RUNTIME_OPERATION" } };
}

process.on("SIGTERM", cancelOperations);
try {
  const [operation, ...extra] = process.argv.slice(2);
  const result = await main(operation, extra);
  if (result.kind === "error") { console.error(JSON.stringify(result.error)); process.exitCode = 1; }
} catch { console.error(JSON.stringify({ code: "HOST_RUNTIME_UNEXPECTED_FAILURE" })); process.exitCode = 1; }
finally { process.removeListener("SIGTERM", cancelOperations); }
