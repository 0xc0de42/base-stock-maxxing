import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { parseEnv } from "node:util";
import { loadFrontendEnv, type FrontendEnvSource } from "../../frontend/src/config/env.ts";
import { credentialText, stageRelease } from "./service-credential.mts";

const example = (file: string) => parseEnv(readFileSync(new URL("../../" + file, import.meta.url), "utf8"));

// Fixture for the standalone file-based frontend. The root demo now uses
// the authenticated dev role, whose settings are tested separately.
export const localEnvironment: Record<string, string | undefined> = {
  RPC_URL: "http://127.0.0.1:8545",
  RPC_REQUEST_TIMEOUT_MS: "25000",
  FUSION_BASE_FORK_FILE: "/app/contracts/config/demo-pin.json",
  FUSION_DEPLOYMENT_FILE: "/demo/deployment.json",
  DEMO_INDEXED_PRESET: "0",
  DEMO_STATE_DIR: "/demo",
  APP_HOST: "0.0.0.0",
  PORT: "3000",
  FUSION_IDENTITY_ORIGIN: "http://127.0.0.1:3000",
  FUSION_IDENTITY_DIRECTORY: "/app/frontend/.fusion-metadata",
  PUBLIC_APP_ORIGIN: "http://127.0.0.1:3000",
  CATALOG_BACKEND_URL: "http://127.0.0.1:3001",
  RPC_MAX_IN_FLIGHT: "12",
  CLANKER_BATCH_MAX_COUNT: "25",
  CLANKER_PREPARE_TIMEOUT_MS: "45000",
  METADATA_PUBLISHING: "0",
};
/** The raw settings of the split dev deployment, with a service token. */
export const splitEnvironment: Record<string, string | undefined> = {
  ...example("deploy/env/dev/frontend.env.example"),
  BACKEND_SERVICE_TOKEN: "x".repeat(32),
};
/** The raw settings of the split stage deployment, with a credential file of this process. */
export const stageEnvironment: Record<string, string | undefined> = {
  ...example("deploy/env/stage/frontend.env.example"),
  FUSION_RELEASE: stageRelease,
  SERVICE_CREDENTIAL_FILE: join(tmpdir(), `fusion-stage-credential-${process.pid}`),
};
/** Provides the credential that the host mounts for the active release, and returns its token. */
export function stageCredential(t: TestContext): string {
  const token = "e".repeat(64), file = String(stageEnvironment.SERVICE_CREDENTIAL_FILE);
  writeFileSync(file, credentialText({ token }), { mode: 0o600 });
  t.after(() => rmSync(file, { force: true }));
  return token;
}

/** Settings for code under test, checked by the real loader on every read. */
export const settingsFrom = (env: unknown): FrontendEnvSource => () => loadFrontendEnv(env);
export const localSettings = settingsFrom(localEnvironment);
