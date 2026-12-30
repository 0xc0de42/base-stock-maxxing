/**
 * Only the combined local launcher reads a root environment. Give each
 * process the same fields it would receive from its own deployment file.
 * In particular, never inherit NODE_OPTIONS, PG* overrides or fork secrets.
 */
const common = [
  "PATH",
  "HOME",
  "NODE_ENV",
  "APP_ENV",
  "EXPECTED_CHAIN_ID",
  "PUBLIC_APP_ORIGIN",
  "BACKEND_AUTH_MODE",
  "BACKEND_SERVICE_TOKEN",
];
const inputs = {
  api: [
    ...common,
    "DATABASE_URL",
    "PONDER_SQL_URL",
    "CHAIN_SCOPE_ID",
    "INDEX_GENERATION_ID",
    "FUSION_RUNTIME",
    "FUSION_INSTANCE_ID",
    "FUSION_DEPLOYMENT_HASH",
    "FUSION_MANIFEST_HASH",
    "FUSION_IDENTITY_DIRECTORY",
    "CATALOG_HOST",
    "CATALOG_PORT",
    "CATALOG_SHUTDOWN_TIMEOUT_MS",
    "LOG_LEVEL",
    "VERCEL_OWNER_ID",
    "VERCEL_PROJECT_ID",
    "STAGE_DEPLOYMENT_IDS_FILE",
  ],
  frontend: [
    ...common,
    "APP_HOST",
    "PORT",
    "BACKEND_URL",
    "WALLET_RPC_URL",
    "METADATA_PUBLISHING",
    "RPC_MAX_IN_FLIGHT",
    "RPC_READS_PER_MINUTE",
    "RPC_REQUEST_TIMEOUT_MS",
    "CLANKER_BATCH_MAX_COUNT",
    "CLANKER_PREPARE_TIMEOUT_MS",
    "NEXT_TELEMETRY_DISABLED",
  ],
};

export function roleEnvironment(role: keyof typeof inputs, source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const field of inputs[role]) {
    const value = source[field];
    if (value !== undefined) result[field] = value;
  }
  return result;
}
