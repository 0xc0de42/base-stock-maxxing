import { err, ok, type Result } from "@fusion/catalog-contracts";
import { z } from "zod";
import { invalidIndexField } from "../../../packages/catalog-contracts/src/index-connections.js";
import { decodeRuntime, type PublicRuntime } from "../../../packages/fusion-read/src/publicRuntime.js";
import { readServiceToken } from "../../../packages/fusion-read/src/serviceCredential.js";
import { loadFusionHttpSettings, type FusionHttpSettings } from "../config/fusion.js";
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

  const config = loadFusionHttpSettings(http);
  if (config.kind === "error") return invalid(config.error.field);
  // A staging API that could not authenticate anyone must not start.
  if (config.value.APP_ENV === "stage" && (await readServiceToken(config.value)).kind === "error")
    return invalid("SERVICE_CREDENTIAL_FILE");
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
  });
}
