/** The manual Anvil restart's request, evidence output and transaction guards, shared by the restart path
 * (staging-anvil.mts) and the re-attachment of `recover` (staging-anvil-recover.mts). */
import type { AnvilEnv } from "./staging-anvil-env.mjs";
import { restartDirectory, type RestartContext } from "./staging-anvil-policy.mjs";
import { ACTIVE, DEPLOY_SOURCES } from "./staging-host.mjs";
import { shellQuote as q, type StagingOrigins } from "./staging-policy.mjs";

/** Committed files uploaded into the restart directory; the Caddyfile is bind-mounted relative to it. */
export const SOURCE_FILES = DEPLOY_SOURCES;
export interface RestartRequest {
  context: RestartContext;
  origins: StagingOrigins;
  env: AnvilEnv;
  upstreamDisplay: string;
  sources: Record<(typeof SOURCE_FILES)[number], string>;
}

/** One JSON line of run evidence on stdout; the workflow uploads it. Callers pass only sanitized values. */
export const report = (step: string, status: string, extra: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ check: "staging-anvil-restart", step, status, ...extra }));
export const ownerGuard = (context: RestartContext) => `test "$(cat ${q(ACTIVE)})" = ${q(context.transaction)}\n`;
export const setPhase = (context: RestartContext, phase: string) => `printf '%s\\n' ${q(phase)} > ${q(restartDirectory(context) + "/phase")}\n`;
