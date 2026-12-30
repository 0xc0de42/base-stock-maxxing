import { randomUUID } from "node:crypto";
import { open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { decodeReadDeployments } from "../../backend/src/assets/deployment.js";
import { parseBasePin } from "../../packages/fusion-read/src/baseFork.js";
import { readDeploymentFiles } from "../../packages/fusion-read/src/deploymentFiles.js";
import { indexedVault } from "../../packages/fusion-read/src/indexDeployment.js";
import { publicRuntime } from "../../packages/fusion-read/src/publicRuntime.js";
import { fileSetting } from "../../packages/fusion-read/src/serviceSettings.js";
import type { Fetcher } from "../../packages/indexer/reader/verification.js";
import { jsonSetting } from "../../packages/indexer/src/sources.js";
import { bindingDirectory, decodeBinding, scope, type Binding, type BindingError } from "./binding.mjs";
import { verifyFork, type ForkError } from "./fork-sources.mjs";

const settings = scope.extend({
  FUSION_BASE_FORK_FILE: fileSetting,
  FUSION_DEPLOYMENT_FILE: fileSetting,
  FUSION_INDEX_DEPLOYMENT_FILE: fileSetting.optional(),
});
export type ProvisionError =
  | ForkError
  | BindingError
  | {
      code:
        | "INVALID_PROVISION_SETTINGS"
        | "INVALID_FORK_PIN"
        | "DEPLOYMENT_UNAVAILABLE"
        | "DEPLOYMENT_INVALID"
        | "DEPLOYMENT_CONFLICT";
    };
const invalid = err({ code: "DEPLOYMENT_INVALID" } as const);

// The producer alone can write this dedicated setgid directory. A failed
// verification or interrupted replacement leaves the last complete file intact.
async function publish(directory: string, binding: Binding): Promise<Result<void, ProvisionError>> {
  const temporary = join(directory, `.binding-${randomUUID()}`);
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      try {
        await file.writeFile(JSON.stringify(binding) + "\n");
        await file.chmod(0o640);
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporary, join(directory, "binding.json"));
    } finally {
      await rm(temporary, { force: true });
    }
    return ok(undefined);
  } catch (cause) {
    if (cause instanceof Error && "code" in cause) return err({ code: "BINDING_UNAVAILABLE" });
    throw cause;
  }
}

export async function provision(
  source: NodeJS.ProcessEnv,
  directory = bindingDirectory,
  fetchFn: Fetcher = fetch,
): Promise<Result<void, ProvisionError>> {
  const parsed = settings.safeParse(source);
  if (!parsed.success) return err({ code: "INVALID_PROVISION_SETTINGS" });
  const env = parsed.data;
  let pinJson: string;
  try {
    pinJson = await readFile(env.FUSION_BASE_FORK_FILE, "utf8");
  } catch (cause) {
    if (cause instanceof Error && "code" in cause) return err({ code: "DEPLOYMENT_UNAVAILABLE" });
    throw cause;
  }
  const file = jsonSetting.safeParse(pinJson);
  if (!file.success) return err({ code: "INVALID_FORK_PIN" });
  const pin = parseBasePin(file.data);
  if (pin.kind === "error") return err({ code: "INVALID_FORK_PIN" });
  const files = await readDeploymentFiles(env.FUSION_DEPLOYMENT_FILE, env.FUSION_INDEX_DEPLOYMENT_FILE);
  if (files.kind === "error") return err({ code: files.error.code });
  const raw = "indexDeployment" in files.value ? files.value.indexDeployment : files.value;
  const runtime = publicRuntime(pin.value, raw);
  if (runtime.kind === "error") return invalid;
  const active = indexedVault(runtime.value.manifest);
  const decoded = decodeReadDeployments(files.value, pin.value);
  if (!active || decoded.kind === "error") return invalid;
  // decodeReadDeployments uses depositFactories for active V5, previous V5s
  // and V2. The optional native registration source follows those factories.
  const deployments = [
    ...decoded.value.filter((item) => item.kind === "deposit"),
    ...decoded.value.filter((item) => item.kind === "native"),
  ];
  const verified = await verifyFork(pin.value, active, raw, deployments, fetchFn);
  if (verified.kind === "error") return verified;
  const binding = decodeBinding(
    JSON.stringify({
      version: 1,
      scopeId: env.CHAIN_SCOPE_ID,
      generationId: env.INDEX_GENERATION_ID,
      runtime: runtime.value,
      manifest: { profile: env.APP_ENV, runtimeGeneration: runtime.value.generation, ...verified.value },
    }),
    env,
  );
  if (binding.kind === "error") return binding;
  return publish(directory, binding.value.binding);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const result = await provision(process.env);
    if (result.kind === "error") {
      console.error(result.error.code);
      process.exitCode = 1;
    }
  } catch {
    console.error("UNEXPECTED_PROVISION_FAILURE");
    process.exitCode = 1;
  }
}
