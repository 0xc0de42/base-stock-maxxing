/** Pure decisions for the first installation on an empty staging host (staging-initialize.mts): what counts
 * as empty, the role settings it creates and the record it leaves behind. */
import { createHash } from "node:crypto";
import { err, ok, type Result } from "../../packages/catalog-contracts/src/result.js";
import type { BasePin } from "../../packages/fusion-read/src/baseFork.js";
import { anvilHash } from "../demo/base-anvil.cts";
import { parseUpstream, renderAnvilEnv, type UpstreamUrl } from "./staging-anvil-env.mjs";
import { ACTIVE, ROOT_ENV } from "./staging-host.mjs";
import { COMPOSE_PROJECT, HOST_ROOT, envLines, shellQuote as q, type DeployError, type StagingOrigins } from "./staging-policy.mjs";

/** The Base block of the original staging fork (docs/architecture/MANUAL-STAGING.md). Every fresh installation reuses it. */
export const STAGING_PIN: BasePin = { chainId: 8453, blockNumber: 73277761,
  blockHash: "0xee366d4121534ee690796c7b3e4cb3a0606b98621d8f2f1b51dd6f786b50350a" };

const ANVIL_BINARY = `${HOST_ROOT}/bin/anvil`;
/** Anything an earlier installation, finished or not, would have left. */
const LEFTOVERS = ["containers", "volumes", "settings", "records"] as const;
const FACTS = ["setup", "lease", "release", ...LEFTOVERS, "binary"];

/**
 * A shell function that prints one line per fact. It only reads. An unanswered question ends it early, so a
 * failing Docker command can never look like an empty host.
 */
export const hostFacts = `present() { for item in "$@"; do if test -e "$item" || test -L "$item"; then echo yes; return; fi; done; echo no; }
count() { printf '%s' "$1" | grep -c . || true; }
facts() {
if ! test -f ${q(HOST_ROOT + "/host-setup.json")}; then echo setup=no; return; fi
containers=$(docker container ls --all --quiet --filter ${q("label=com.docker.compose.project=" + COMPOSE_PROJECT)}) || exit 1
volumes=$(docker volume ls --quiet) || exit 1
settings=$(find ${q(ROOT_ENV)} -mindepth 1) || exit 1
records=$(find ${q(HOST_ROOT + "/state")} -mindepth 1) || exit 1
binary=absent
if test -x ${q(ANVIL_BINARY)}; then binary=$(sha256sum ${q(ANVIL_BINARY)}) || exit 1; fi
echo setup=yes
echo "lease=$(present ${q(ACTIVE)})"
echo "release=$(present ${q(HOST_ROOT + "/current")} ${q(HOST_ROOT + "/previous")})"
echo "containers=$(count "$containers")"
echo "volumes=$(count "$(printf '%s' "$volumes" | grep ${q("^" + COMPOSE_PROJECT + "_")} || true)")"
echo "settings=$(count "$settings")"
echo "records=$(count "$records")"
echo "binary=\${binary%% *}"
}
`;
const EMPTY_HOST = ["setup=yes", "lease=no", "release=no", ...LEFTOVERS.map(name => name + "=0"), "binary=" + anvilHash].join("\n");
/** The same facts again, for the command that takes the lease. */
export const emptyHostGuard = hostFacts + `test "$(facts)" = ${q(EMPTY_HOST)}\n`;

/** Only a prepared host without any trace of an installation qualifies. Leftovers are never cleaned or completed here. */
export function emptyHost(output: string): Result<void, DeployError> {
  const parsed = envLines(output, FACTS);
  if (parsed.kind === "error") return err({ code: "HOST_FACTS_INVALID" });
  const facts = parsed.value;
  if (facts.setup !== "yes") return err({ code: "HOST_SETUP_REQUIRED" });
  if (facts.lease !== "no") return err({ code: "DEPLOYMENT_ACTIVE" });
  const found = LEFTOVERS.filter(name => facts[name] !== "0");
  if (facts.release !== "no") return err({ code: "STAGING_ALREADY_INSTALLED" });
  if (found.length) return err({ code: "PARTIAL_INSTALLATION_FOUND", operation: found.join(",") });
  if (facts.binary !== anvilHash) return err({ code: "UNREVIEWED_ANVIL_BINARY" });
  return output.trim() === EMPTY_HOST ? ok(undefined) : err({ code: "HOST_FACTS_INVALID" });
}

const ROLE_FILES = ["postgres", "db-bootstrap", "migrate", "publish", "ponder", "reader", "backend", "frontend", "compose"] as const;
export const TEMPLATES = [...ROLE_FILES, "anvil"] as const;
export type Templates = Record<(typeof TEMPLATES)[number], string>;
export type RoleFile = { name: string; secretContents: string };

const LOGINS = ["admin", "ponder", "fusion", "migrator", "reader"] as const;
export type DatabasePasswords = Record<(typeof LOGINS)[number], string>;

export interface SettingsInput {
  templates: Templates;
  origins: StagingOrigins;
  passwords: DatabasePasswords;
  /** Anvil's archive URL. */
  upstream: UpstreamUrl;
  /** Ponder's own read-only archive URL, so indexing never spends Anvil's quota. */
  indexUpstream: Pick<UpstreamUrl, "reveal">;
}

/** Only Ponder may use staging's existing read-only PublicNode endpoint. Keep Anvil on its reviewed archive. */
export function parseIndexUpstream(value: unknown): Result<SettingsInput["indexUpstream"], DeployError> {
  const endpoint = "https://base-rpc.publicnode.com";
  if (value === endpoint || value === endpoint + "/") return ok({ reveal: () => endpoint });
  return parseUpstream(value);
}

type Fill = string | ((template: string) => string);
const login = (password: string): Fill => template => template.replace(":@", `:${password}@`);
const settingLine = /^([A-Z][A-Z0-9_]*)=([A-Za-z0-9_./:,@+-]*)$/;

/** Fills a committed template. Every named key must exist, and nothing the template leaves open may stay open. */
function fill(name: string, template: string, values: Record<string, Fill>): Result<RoleFile, DeployError> {
  const invalid = err({ code: "INVALID_ROLE_TEMPLATE", operation: name });
  const pending = new Set(Object.keys(values)), lines: string[] = [];
  for (const line of template.split("\n")) {
    if (line === "" || line.startsWith("#")) continue;
    const [, key, current] = settingLine.exec(line) ?? [];
    if (key === undefined || current === undefined) return invalid;
    const value = values[key];
    if (value === undefined && (current === "" || current.includes(":@") || current.includes("example.com"))) return invalid;
    const next = `${key}=${value === undefined ? current : typeof value === "string" ? value : value(current)}`;
    if (!settingLine.test(next)) return invalid;
    pending.delete(key);
    lines.push(next + "\n");
  }
  return pending.size ? invalid : ok({ name: name + ".env", secretContents: lines.join("") });
}

/** Every role file of a new installation. Each database login gets its own password, and a role sees only its own. */
export function roleSettings({ templates, origins, passwords, upstream, indexUpstream }: SettingsInput): Result<RoleFile[], DeployError> {
  const secrets = LOGINS.map(name => passwords[name]);
  if (new Set(secrets).size !== LOGINS.length || secrets.some(value => !/^[a-f0-9]{64}$/.test(value))) return err({ code: "INVALID_DATABASE_PASSWORDS" });
  if (upstream.reveal() === indexUpstream.reveal()) return err({ code: "SEPARATE_INDEX_UPSTREAM_REQUIRED" });
  const values: Record<(typeof ROLE_FILES)[number], Record<string, Fill>> = {
    postgres: { POSTGRES_PASSWORD: passwords.admin },
    "db-bootstrap": { POSTGRES_URL: login(passwords.admin), PONDER_PASSWORD: passwords.ponder, FUSION_PASSWORD: passwords.fusion,
      MIGRATOR_PASSWORD: passwords.migrator, READER_PASSWORD: passwords.reader },
    migrate: { MIGRATOR_DATABASE_URL: login(passwords.migrator) },
    publish: { MIGRATOR_DATABASE_URL: login(passwords.migrator), PONDER_DATABASE_URL: login(passwords.ponder) },
    ponder: { DATABASE_URL: login(passwords.ponder), PONDER_BASE_RPC_URL: indexUpstream.reveal() },
    reader: { DATABASE_URL: login(passwords.reader) },
    backend: { DATABASE_URL: login(passwords.fusion), PUBLIC_APP_ORIGIN: origins.app },
    frontend: { WALLET_RPC_URL: origins.wallet, PUBLIC_APP_ORIGIN: origins.app },
    // Every deployment command names its own image, so a stale one can never be picked up from the file.
    compose: { SPLIT_IMAGE: "", STAGING_APP_HOST: new URL(origins.app).hostname, STAGING_RPC_HOST: new URL(origins.wallet).hostname },
  };
  const files: RoleFile[] = [];
  for (const name of ROLE_FILES) {
    const file = fill(name, templates[name], values[name]);
    if (file.kind === "error") return file;
    files.push(file.value);
  }
  const anvil = renderAnvilEnv(templates.anvil, upstream);
  return anvil.kind === "error" ? anvil : ok([...files, { name: "anvil.env", secretContents: anvil.value.secretContents }]);
}

/** The non-secret inputs that decide what a fresh fork contains. Equal inputs give an equal identity on every host. */
export interface SeedInputs { pin: BasePin; anvilSha256: string; sourceSha: string; history: number }
export function seedInputs(sourceSha: string, composeTemplate: string): Result<SeedInputs, DeployError> {
  const history = Number(/^DEMO_HISTORY=(\d+)$/m.exec(composeTemplate)?.[1]);
  return Number.isSafeInteger(history) && history > 0 ? ok({ pin: STAGING_PIN, anvilSha256: anvilHash, sourceSha, history })
    : err({ code: "INVALID_ROLE_TEMPLATE", operation: "compose" });
}
export const seedIdentity = ({ pin, anvilSha256, sourceSha, history }: SeedInputs) =>
  createHash("sha256").update(JSON.stringify([COMPOSE_PROJECT, pin.chainId, pin.blockNumber, pin.blockHash, anvilSha256, sourceSha, history])).digest("hex");
