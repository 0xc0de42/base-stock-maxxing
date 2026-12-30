import { inspect } from "node:util";
import { z } from "zod";
import { err, ok, type Result } from "../../packages/catalog-contracts/src/result.js";
import { anvilSettings } from "../demo/anvil-settings.cts";
import { HOST_ROOT, shellQuote, type DeployError } from "./staging-policy.mjs";

/** GitHub secret holding the full Alchemy archive URL. Its value is never written to the repository. */
export const UPSTREAM_SECRET = "STAGING_BASE_FORK_UPSTREAM_RPC_URL";
/** Launcher key that receives the secret inside the rendered anvil.env. */
export const UPSTREAM_KEY = "BASE_FORK_UPSTREAM_RPC_URL";
/** The reviewed archive provider. A different provider is a code change that must also decide ANVIL_ORIGIN_ID. */
export const UPSTREAM_HOST = "base-mainnet.g.alchemy.com";
/**
 * Kept from the previous archive provider so the warm fork cache survives the switch to Alchemy.
 * Documented exception in docs/architecture/FORK-RUNTIME.md.
 */
export const ANVIL_ORIGIN_ID = "base-archive";
/** Alchemy Free plan throughput; Anvil's own limiter must not exceed it. */
export const UPSTREAM_COMPUTE_UNITS_PER_SECOND = 300;
export const ANVIL_ENV_PATH = `${HOST_ROOT}/env/stage/anvil.env`;
export const ANVIL_ENV_MODE = 0o600;

const REDACTED_PATH = "/v2/<redacted>";
const API_KEY = /^[A-Za-z0-9_-]{16,128}$/;

/** A validated upstream URL. Every string conversion yields the redacted form; only reveal() returns the key. */
export class UpstreamUrl {
  readonly #href: string;
  readonly display = `https://${UPSTREAM_HOST}${REDACTED_PATH}`;
  private constructor(href: string) { this.#href = href; }
  static of(href: string) { return new UpstreamUrl(href); }
  reveal() { return this.#href; }
  toString() { return this.display; }
  toJSON() { return this.display; }
  [inspect.custom]() { return `UpstreamUrl(${this.display})`; }
}

/** Errors carry a stable code only; the rejected value is never echoed. */
export function parseUpstream(value: unknown): Result<UpstreamUrl, DeployError> {
  if (typeof value !== "string" || value === "") return err({ code: "MISSING_UPSTREAM_RPC_URL" });
  if (value !== value.trim() || value.length > 512) return err({ code: "INVALID_UPSTREAM_RPC_URL" });
  const url = URL.parse(value);
  if (!url) return err({ code: "INVALID_UPSTREAM_RPC_URL" });
  if (url.protocol !== "https:") return err({ code: "INSECURE_UPSTREAM_RPC_URL" });
  if (url.username || url.password) return err({ code: "UPSTREAM_RPC_CREDENTIALS_IN_AUTHORITY" });
  if (url.hostname !== UPSTREAM_HOST) return err({ code: "UNREVIEWED_UPSTREAM_PROVIDER" });
  const [, version, key, ...rest] = url.pathname.split("/");
  if (url.port || url.search || url.hash || value.includes("#") || version !== "v2" || rest.length || !API_KEY.test(key ?? "") ||
    url.href !== value) return err({ code: "INVALID_UPSTREAM_RPC_URL" });
  return ok(UpstreamUrl.of(value));
}

const templateKey = z.string().regex(/^[A-Z][A-Z0-9_]*$/);
/** Values Compose would interpolate, quote-strip or split are rejected rather than escaped. */
const templateValue = z.string().regex(/^[A-Za-z0-9_./:,@+-]*$/);

/** The deployed anvil.env text plus a redacted copy that is safe to log. */
export type AnvilEnv = { secretContents: string; redacted: string };

/**
 * Renders the stage anvil.env from the committed example: every non-secret setting comes from the
 * reviewed template, the upstream key is the only substitution, and the result must pass the launcher schema.
 */
export function renderAnvilEnv(template: string, upstream: UpstreamUrl): Result<AnvilEnv, DeployError> {
  const entries: Array<[string, string]> = [];
  for (const line of template.split("\n")) {
    if (line === "") continue;
    const separator = line.indexOf("=");
    const key = line.slice(0, separator), value = line.slice(separator + 1);
    if (separator < 1 || !templateKey.safeParse(key).success || !templateValue.safeParse(value).success ||
      entries.some(([seen]) => seen === key)) return err({ code: "INVALID_ANVIL_ENV_TEMPLATE" });
    entries.push([key, value]);
  }
  const settings = Object.fromEntries(entries);
  if (settings[UPSTREAM_KEY] !== "") return err({ code: "ANVIL_ENV_TEMPLATE_CONTAINS_UPSTREAM" });
  if (settings.APP_ENV !== "stage") return err({ code: "ANVIL_ENV_TEMPLATE_NOT_STAGE" });
  if (settings.ANVIL_ORIGIN_ID !== ANVIL_ORIGIN_ID) return err({ code: "UNREVIEWED_ANVIL_ORIGIN_ID" });
  const launcher = anvilSettings({ ...settings, [UPSTREAM_KEY]: upstream.reveal() }, "indexed-fork");
  if (launcher.kind === "error") return err({ code: "INVALID_ANVIL_ENV_TEMPLATE", operation: launcher.error });
  if (launcher.value.ANVIL_COMPUTE_UNITS_PER_SECOND > UPSTREAM_COMPUTE_UNITS_PER_SECOND)
    return err({ code: "ANVIL_COMPUTE_UNITS_ABOVE_UPSTREAM_PLAN" });
  const render = (secret: string) => entries.map(([key, value]) => `${key}=${key === UPSTREAM_KEY ? secret : value}\n`).join("");
  return ok({ secretContents: render(upstream.reveal()), redacted: render(upstream.display) });
}

/** The upstream URL and its key inside a rendered anvil.env: values that must never reach logs or evidence. */
export function upstreamSecrets(env: AnvilEnv): string[] {
  const line = env.secretContents.split("\n").find(item => item.startsWith(UPSTREAM_KEY + "="));
  const url = line?.slice(UPSTREAM_KEY.length + 1) ?? "";
  const key = URL.parse(url)?.pathname.split("/")[2] ?? "";
  return [url, key].filter(Boolean);
}

/**
 * Host command that installs anvil.env from stdin: the secret never appears in argv, the file is created
 * 0600 next to its destination and atomically replaces it. Run it only from the manual Anvil restart workflow.
 */
export function anvilEnvInstallCommand(): string {
  const next = shellQuote(ANVIL_ENV_PATH + ".next"), target = shellQuote(ANVIL_ENV_PATH);
  return `set -eu\numask 077\nrm -f ${next}\ncat > ${next}\nchmod ${ANVIL_ENV_MODE.toString(8)} ${next}\nmv -f ${next} ${target}\n`;
}
