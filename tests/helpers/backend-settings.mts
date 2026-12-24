import type { BackendEnv } from "../../backend/src/config/env.ts";

const settings: BackendEnv = {
  RPC_URL: "http://127.0.0.1:8545",
  RPC_REQUEST_TIMEOUT_MS: 15_000,
  RPC_BATCH_MAX_COUNT: 20,
  RPC_BATCH_STALL_MS: 1,
  ROUTE_POLL_INTERVAL_MS: 150,
  FUSION_DEPLOYMENT_FILE: "/nonexistent/deployment.json",
  FUSION_BASE_FORK_FILE: "/nonexistent/fork.json",
  FUSION_HISTORY_FILE: "/nonexistent/history.sqlite",
  FUSION_IDENTITY_ORIGIN: "http://127.0.0.1:3000",
  FUSION_IDENTITY_DIRECTORY: "/nonexistent/identities",
  FUSION_VALUATION_INTERVAL_MS: 60_000,
  FUSION_LOCAL_ROUTE_REGISTRATION: "0",
  DEMO_INDEXED_PRESET: "0",
  CLANKER_INDEX_ENABLED: "0",
  CATALOG_HOST: "127.0.0.1",
  CATALOG_PORT: 3001,
  CATALOG_SHUTDOWN_TIMEOUT_MS: 50_000,
};

/** The backend's typed settings as its loader returns them. No default path exists, so a test names each file it reads. */
export function backendSettings(patch: Partial<BackendEnv> = {}): BackendEnv {
  return { ...settings, ...patch };
}
