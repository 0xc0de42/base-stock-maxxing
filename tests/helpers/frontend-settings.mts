import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { loadFrontendEnv, type FrontendEnvSource } from "../../frontend/src/config/env.ts";

const example = (file: string) => parseEnv(readFileSync(new URL("../../" + file, import.meta.url), "utf8"));

// The archive address belongs to the fork's process, and the frontend refuses it.
const { BASE_FORK_UPSTREAM_RPC_URL: _archive, ...local } = example(".env.example");
/** The raw settings of the local app, as `.env.example` documents them. */
export const localEnvironment: Record<string, string | undefined> = local;
/** The raw settings of the split dev deployment, with a service token. */
export const splitEnvironment: Record<string, string | undefined> = {
  ...example("deploy/env/dev/frontend.env.example"),
  BACKEND_SERVICE_TOKEN: "x".repeat(32),
};
/** The raw settings of the split stage deployment. */
export const stageEnvironment: Record<string, string | undefined> = example("deploy/env/stage/frontend.env.example");

/** Settings for code under test, checked by the real loader on every read. */
export const settingsFrom = (env: unknown): FrontendEnvSource => () => loadFrontendEnv(env);
export const localSettings = settingsFrom(localEnvironment);
