import { readFile } from "node:fs/promises";
import { err, none, ok, some, type Option, type Result } from "@fusion/catalog-contracts";
import { z } from "zod";
import { invalidIndexField } from "../../../packages/catalog-contracts/src/index-connections.js";
import { decodeRuntime, type PublicRuntime } from "../../../packages/fusion-read/src/publicRuntime.js";
import { fileSetting } from "../../../packages/fusion-read/src/serviceSettings.js";
import { loadFusionHttpSettings, previewSettings, type FusionHttpSettings } from "../config/fusion.js";
import { parseJson } from "../decode.js";
import { hash } from "./model.js";
import { parseConsumerSettings, type ConsumerSettings } from "./settings.js";

export interface ExpectedDeployment {
  readonly profile: FusionHttpSettings["APP_ENV"];
  readonly runtime: PublicRuntime;
  readonly instanceId: string;
  readonly deploymentHash: string;
  readonly manifestHash: string;
}

export interface ApplicationSettings {
  readonly http: FusionHttpSettings;
  readonly expected: ExpectedDeployment;
  readonly consumer: ConsumerSettings;
  reloadPreview(): Promise<Result<void, SettingsError>>;
}

export type SettingsError = { code: "INVALID_SETTING"; field: string };
const invalid = (field: string) => err({ code: "INVALID_SETTING" as const, field });
const digest = hash.refine((value) => !/^0x0+$/.test(value));
const binding = z.object({
  EXPECTED_CHAIN_ID: z.literal("31337"),
  FUSION_INSTANCE_ID: digest,
  FUSION_DEPLOYMENT_HASH: digest,
  FUSION_MANIFEST_HASH: digest,
  FUSION_RUNTIME: z.string().max(1_048_576),
});

async function readPreview(path: string): Promise<Result<string[], SettingsError>> {
  const failed = invalid("STAGE_DEPLOYMENT_IDS_FILE");
  try {
    const value = await readFile(path, { encoding: "utf8", signal: AbortSignal.timeout(3000) });
    const parsed = previewSettings.shape.STAGE_DEPLOYMENT_IDS.safeParse(value.replace(/\r?\n$/, ""));
    return parsed.success ? ok(parsed.data) : failed;
  } catch (cause) {
    if (cause instanceof Error && ("code" in cause || cause.name === "AbortError")) return failed;
    throw cause;
  }
}

// Keep the old list in service until a complete replacement has been validated.
// A later signal wins even if an earlier read completes out of order.
function previewReload(config: FusionHttpSettings, file: Option<string>): ApplicationSettings["reloadPreview"] {
  let revision = 0;
  return async () => {
    if (config.APP_ENV !== "stage" || file.kind === "none") return invalid("STAGE_DEPLOYMENT_IDS_FILE");
    const pending = ++revision;
    const next = await readPreview(file.value);
    if (next.kind === "error") return next;
    if (pending === revision) config.STAGE_DEPLOYMENT_IDS = next.value;
    return ok(undefined);
  };
}

/** Split only the known index fields. The HTTP schema strictly rejects any other environment variable. */
export async function loadApplicationSettings(input: unknown): Promise<Result<ApplicationSettings, SettingsError>> {
  const environment = z.record(z.string(), z.string()).safeParse(input);
  if (!environment.success) return invalid(invalidIndexField(environment.error));
  const {
    PATH,
    HOME,
    HOSTNAME,
    NODE_ENV,
    NODE_VERSION,
    YARN_VERSION,
    DATABASE_URL,
    CHAIN_SCOPE_ID,
    INDEX_GENERATION_ID,
    PONDER_SQL_URL,
    EXPECTED_CHAIN_ID,
    FUSION_INSTANCE_ID,
    FUSION_DEPLOYMENT_HASH,
    FUSION_MANIFEST_HASH,
    FUSION_RUNTIME,
    STAGE_DEPLOYMENT_IDS_FILE,
    ...http
  } = environment.data;
  const connection = parseConsumerSettings({
    PATH,
    HOME,
    HOSTNAME,
    NODE_ENV,
    NODE_VERSION,
    YARN_VERSION,
    DATABASE_URL,
    CHAIN_SCOPE_ID,
    INDEX_GENERATION_ID,
    PONDER_SQL_URL,
  });
  if (connection.kind === "error") return invalid(connection.error.field);
  const expected = binding.safeParse({
    EXPECTED_CHAIN_ID,
    FUSION_INSTANCE_ID,
    FUSION_DEPLOYMENT_HASH,
    FUSION_MANIFEST_HASH,
    FUSION_RUNTIME,
  });
  if (!expected.success) return invalid(invalidIndexField(expected.error));
  const raw = parseJson(expected.data.FUSION_RUNTIME);
  if (raw.kind === "none") return invalid("FUSION_RUNTIME");
  const decoded = decodeRuntime(raw.value);
  if (decoded.kind === "error") return invalid("FUSION_RUNTIME");
  const runtime = decoded.value;
  const { manifest } = runtime;
  if (
    manifest.chainId !== 31337 ||
    manifest.executionVersion !== 5 ||
    manifest.routePolicyVersion === undefined ||
    new Set([...Object.values(manifest.contracts), manifest.settlementToken, manifest.preview]).size !== 5
  )
    return invalid("FUSION_RUNTIME");

  let file: Option<string> = none();
  if (http.APP_ENV === "stage") {
    const path = fileSetting.safeParse(STAGE_DEPLOYMENT_IDS_FILE);
    if (!path.success || "STAGE_DEPLOYMENT_IDS" in http) return invalid("STAGE_DEPLOYMENT_IDS_FILE");
    const ids = await readPreview(path.data);
    if (ids.kind === "error") return ids;
    file = some(path.data);
    http.STAGE_DEPLOYMENT_IDS = ids.value.join(",");
  } else if (STAGE_DEPLOYMENT_IDS_FILE !== undefined) return invalid("STAGE_DEPLOYMENT_IDS_FILE");

  const config = loadFusionHttpSettings(http);
  if (config.kind === "error") return invalid(config.error.field);
  return ok({
    consumer: connection.value,
    http: config.value,
    expected: {
      profile: config.value.APP_ENV,
      runtime,
      instanceId: expected.data.FUSION_INSTANCE_ID,
      deploymentHash: expected.data.FUSION_DEPLOYMENT_HASH,
      manifestHash: expected.data.FUSION_MANIFEST_HASH,
    },
    reloadPreview: previewReload(config.value, file),
  });
}
