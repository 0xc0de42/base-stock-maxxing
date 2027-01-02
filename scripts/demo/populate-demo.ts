// Run through npm run demo:populate (the frontend package supplies the TS bundler).
import { readFileSync } from "node:fs";
import { integer as setting } from "./settings.cts";
import { populateIndexDemo } from "./populate-index-demo";
import { demoIndexDeployment } from "../../frontend/src/fusion/live/demoConfiguration";
import { demoPortfolio } from "./portfolio";
import { hashValue } from "../../frontend/src/fusion/live/units";
import { describeAppConfigError, networkCause, readAppConfig, waitingForIndex } from "./batch/app-config";
import { failureExit, reportBlockFailure } from "./batch/interruption";
import { populateRequest } from "./populate-request";

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function readRecord(file: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!record(value)) throw new Error("Invalid journal file " + file);
    return value;
  } catch (error) {
    if (record(error) && error.code === "ENOENT") return undefined;
    throw error;
  }
}
async function main() {
  const request = populateRequest(process.argv.slice(2), process.env);
  if (request.kind === "error") throw new Error(request.error.detail);
  if (request.value.kind === "help") {
    console.log(
      "Preview: npm run demo:populate [-- --history 96]\n" +
        "Run: add --run --state ABSOLUTE_DIR\n" +
        "--live-count N stops after N total live launches (0 for history only). Default: continuous.\n" +
        "--images PATH adds the downloaded 96-image catalog to deposit-index metadata.\n" +
        "Set FRONTEND_URL and RPC_URL to your disposable demo instance.",
    );
    return;
  }
  if (request.value.kind === "preview") {
    const { history } = request.value;
    for (let i = 0; i <= history; i++) {
      const { phase, form, buyUsdcRaw } = demoPortfolio(i, history);
      console.log(
        form.symbol,
        form.name,
        JSON.stringify(phase),
        JSON.stringify(form.picks),
        String(buyUsdcRaw) + " raw USDC",
      );
    }
    return;
  }
  const { workflow, state: dir, history, live, images, origin, rpcUrl, remoteWallet, batch } = request.value;
  const read = await readAppConfig(origin);
  if (read.kind === "error") throw Object.assign(new Error(describeAppConfigError(origin, read.error)), { code: read.error.code });
  const response = read.value;
  if (batch && waitingForIndex(response))
    throw Object.assign(new Error("Index deployment not ready for population."), { code: "APP_CONFIG_INDEX_PENDING" });
  const config = response.body;
  if (
    response.ok &&
    record(config) &&
    config.configured === true &&
    demoIndexDeployment(config)
  ) {
    if (remoteWallet !== undefined) {
      const file = process.env.FUSION_DEPLOYMENT_FILE;
      if (!file || config.localWalletRpc !== remoteWallet)
        throw new Error("Unexpected split wallet configuration.");
      const { parseIndexDeployment } = await import("../../packages/fusion-read/src/indexDeployment.js");
      const local = parseIndexDeployment(readRecord(file));
      const remote = parseIndexDeployment(demoIndexDeployment(config));
      if (hashValue(local) !== hashValue(remote)) throw new Error("Split deployment mismatch.");
    }
    const result = await populateIndexDemo(config, origin, rpcUrl, {
      workflow,
      readConcurrency: setting(process.env.DEMO_RPC_READ_CONCURRENCY, "DEMO_RPC_READ_CONCURRENCY", 1, 16),
      batchStallMs: setting(process.env.RPC_BATCH_STALL_MS, "RPC_BATCH_STALL_MS", 0, 120000),
      state: dir,
      history,
      live,
      images,
      batch,
    });
    if (result.kind === "error") process.exitCode = reportBlockFailure(result.error);
    return;
  }
  throw new Error("Demo population requires a configured index deployment.");
}
main().catch((error: unknown) => {
  // A bare "fetch failed" hides its cause; add a stable label without the request URL.
  console.error(error instanceof Error ? `${error.message} (${networkCause(error)})` : error);
  process.exitCode = failureExit(error);
});
