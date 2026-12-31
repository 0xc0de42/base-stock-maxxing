#!/usr/bin/env node
/** Staging deployment transport.
 * Run open immediately before SSH/SCP, then close in an always() workflow step.
 * All cloud requests use the runner's short-lived, master-only OIDC identity.
 */
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { isIPv4 } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify, parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { err, ok, type Result } from "@fusion/catalog-contracts";

type Failure = { code: string; operation?: string };
type JsonObject = Record<string, unknown>;
export type Options = { instance: string; region: string; stateDir: string; owner: string };
type Lease = Options & { cidr: string; baseline: string[]; state: "opening" | "opened" | "preexisting" | "closed" };
type Access = { host: string; user: string; key: string; certificate: string; knownHosts: string; expiresAt: number };
export type Api = (operation: string, parameters: JsonObject) => Promise<Result<JsonObject, Failure>>;
export type CertificateInspector = (filename: string) => Promise<Result<string, Failure>>;
const exec = promisify(execFile);
const alias = "fusion-staging";
const object = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
const certificatePattern = /^(?:ssh-rsa|ssh-ed25519|ecdsa-sha2-nistp(?:256|384|521))-cert-v01@openssh\.com [A-Za-z0-9+/=]+(?: .*)?\s*$/;
const minimumAccessLifetime = 30_000;
/** The names Terraform accepts for a host (infra/aws/lightsail/variables.tf). */
export const instanceName = (value: string | undefined): value is string =>
  value !== undefined && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{1,253}[a-zA-Z0-9]$/.test(value);

/** AWS CLI emits its signed response only into this process, never into job logs. */
export function awsApi(region: string): Api {
  return async (operation, parameters) => {
    try {
      const { stdout } = await exec("aws", ["lightsail", operation, "--region", region,
        "--cli-input-json", JSON.stringify(parameters), "--output", "json", "--no-cli-pager"], {
        encoding: "utf8", maxBuffer: 1024 * 1024, timeout: 30_000,
        env: { ...process.env, AWS_PAGER: "", AWS_CLI_AUTO_PROMPT: "off" },
      });
      const response: unknown = JSON.parse(stdout);
      return object(response) ? ok(response) : err({ code: "AWS_INVALID_RESPONSE", operation });
    } catch {
      // Do not stringify exceptions: subprocess errors can retain response bytes.
      return err({ code: "AWS_API_FAILED", operation });
    }
  };
}

/** OpenSSH prints local wall time; the inspector always runs with TZ=UTC. */
function certificateTimestamp(value: string): number {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(value)) return NaN;
  const timestamp = Date.parse(value + "Z");
  // Date.parse normalizes some impossible dates, so require an exact round trip.
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 19) === value ? timestamp : NaN;
}

function apiTimestamp(value: unknown): number {
  if (typeof value === "number") {
    const timestamp = value * 1000;
    return Number.isFinite(timestamp) && Number.isFinite(new Date(timestamp).getTime()) ? timestamp : NaN;
  }
  if (typeof value !== "string") return NaN;
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match) return NaN;
  const calendar = certificateTimestamp(match[1]);
  if (!Number.isFinite(calendar)) return NaN;
  const zone = match[3];
  const hours = zone === "Z" ? 0 : Number(zone.slice(1, 3));
  const minutes = zone === "Z" ? 0 : Number(zone.slice(4, 6));
  if (hours > 23 || minutes > 59) return NaN;
  const offset = (hours * 60 + minutes) * 60_000 * (zone.startsWith("-") ? -1 : 1);
  const timestamp = calendar + Number("0." + (match[2] ?? "0")) * 1000 - offset;
  return Number.isFinite(new Date(timestamp).getTime()) ? timestamp : NaN;
}

/** Derive a finite deadline from captured OpenSSH output; no lifetime is assumed. */
export function certificateExpiry(output: string, apiExpiresAt: unknown, now = Date.now()): Result<number, Failure> {
  const lines = output.split(/\r?\n/).map(line => line.trim()).filter(line => line.startsWith("Valid:"));
  if (lines.length !== 1 || !Number.isFinite(now)) return err({ code: "INVALID_SSH_CERTIFICATE_VALIDITY" });
  const range = /^Valid: from (\S+) to (\S+)$/.exec(lines[0]);
  const before = /^Valid: before (\S+)$/.exec(lines[0]);
  if (!range && !before) return err({ code: "INVALID_SSH_CERTIFICATE_VALIDITY" });
  const start = range ? certificateTimestamp(range[1]) : 0;
  const end = range ? certificateTimestamp(range[2]) : before ? certificateTimestamp(before[1]) : NaN;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start)
    return err({ code: "INVALID_SSH_CERTIFICATE_VALIDITY" });
  if (start > now) return err({ code: "SSH_CERTIFICATE_NOT_YET_VALID" });
  let expiry = end;
  if (apiExpiresAt !== undefined) {
    const apiExpiry = apiTimestamp(apiExpiresAt);
    if (!Number.isFinite(apiExpiry)) return err({ code: "INVALID_SSH_ACCESS_EXPIRY" });
    expiry = Math.min(expiry, apiExpiry);
  }
  return expiry - now >= minimumAccessLifetime ? ok(expiry) : err({ code: "SSH_ACCESS_EXPIRED" });
}

export function accessDetails(value: unknown, instance: string, certificateOutput: string, now = Date.now()): Result<Access, Failure> {
  if (!object(value) || value.instanceName !== instance || value.protocol !== "ssh" ||
    typeof value.ipAddress !== "string" || !isIPv4(value.ipAddress) ||
    typeof value.username !== "string" || !/^[a-z_][a-z0-9_-]*$/.test(value.username) ||
    typeof value.privateKey !== "string" || !value.privateKey.includes("PRIVATE KEY-----") ||
    typeof value.certKey !== "string" || !certificatePattern.test(value.certKey) ||
    !Array.isArray(value.hostKeys)) return err({ code: "INVALID_SSH_ACCESS" });
  const expiry = certificateExpiry(certificateOutput, value.expiresAt, now);
  if (expiry.kind === "error") return expiry;
  const entries: string[] = [];
  for (const host of value.hostKeys) {
    if (!object(host) || typeof host.algorithm !== "string" || typeof host.publicKey !== "string" ||
      !/^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521))$/.test(host.algorithm)) continue;
    const fields = host.publicKey.trim().split(/\s+/);
    const encoded = fields.length === 1 ? fields[0] : fields[0] === host.algorithm ? fields[1] : undefined;
    if (!encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length > 16_384) return err({ code: "INVALID_HOST_KEY" });
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.toString("base64").replace(/=+$/, "") !== encoded.replace(/=+$/, "")) return err({ code: "INVALID_HOST_KEY" });
    const actual = "SHA256:" + createHash("sha256").update(bytes).digest("base64").replace(/=+$/, "");
    if (typeof host.fingerprintSHA256 === "string" && host.fingerprintSHA256.replace(/=+$/, "") !== actual) {
      return err({ code: "HOST_KEY_FINGERPRINT_MISMATCH" });
    }
    entries.push(`${alias} ${host.algorithm} ${encoded}`);
  }
  if (entries.length === 0) return err({ code: "NO_TRUSTED_HOST_KEYS" });
  return ok({ host: value.ipAddress, user: value.username, key: value.privateKey,
    certificate: value.certKey.trim() + "\n", knownHosts: entries.join("\n") + "\n", expiresAt: expiry.value });
}

const inspectCertificate: CertificateInspector = async filename => {
  try {
    const { stdout } = await exec("ssh-keygen", ["-L", "-f", filename], {
      encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024,
      env: { ...process.env, TZ: "UTC", LC_ALL: "C" },
    });
    return ok(stdout);
  } catch {
    // OpenSSH output and subprocess exceptions must never enter logs or artifacts.
    return err({ code: "SSH_CERTIFICATE_INSPECTION_FAILED" });
  }
};

/** Inspect the certificate privately, then remove its scratch file on every outcome. */
export async function inspectAccessDetails(
  value: unknown, instance: string, stateDir: string,
  inspect: CertificateInspector = inspectCertificate, now?: number,
): Promise<Result<Access, Failure>> {
  if (!object(value) || typeof value.certKey !== "string" || value.certKey.length > 64 * 1024 ||
    !certificatePattern.test(value.certKey)) return err({ code: "INVALID_SSH_ACCESS" });
  let directory: string | undefined;
  let result: Result<Access, Failure> = err({ code: "SSH_CERTIFICATE_INSPECTION_FAILED" });
  try {
    // mkdtemp creates an owned mode-0700 directory inside the private lease directory.
    directory = await mkdtemp(path.join(stateDir, "certificate-check-"));
    const filename = path.join(directory, "identity-cert.pub");
    await writeFile(filename, value.certKey.trim() + "\n", { mode: 0o600, flag: "wx" });
    const inspected = await inspect(filename);
    result = inspected.kind === "error" ? inspected : accessDetails(value, instance, inspected.value, now);
  } catch {
    result = err({ code: "SSH_CERTIFICATE_INSPECTION_FAILED" });
  } finally {
    if (directory !== undefined) {
      try { await rm(directory, { recursive: true, force: true }); }
      catch { result = err({ code: "SSH_CERTIFICATE_CLEANUP_FAILED" }); }
    }
  }
  return result;
}

/** Normalize permissions, including aliases and IPv6, so a delta cannot hide rule loss. */
export function ruleAtoms(value: unknown): Result<string[], Failure> {
  if (!Array.isArray(value)) return err({ code: "INVALID_FIREWALL_RESPONSE" });
  const atoms: string[] = [];
  for (const rule of value) {
    if (!object(rule) || typeof rule.protocol !== "string" || typeof rule.fromPort !== "number" ||
      typeof rule.toPort !== "number" || rule.state !== "open") return err({ code: "INVALID_FIREWALL_RESPONSE" });
    for (const key of ["cidrs", "ipv6Cidrs", "cidrListAliases"] as const) {
      const sources = rule[key];
      if (sources !== undefined && (!Array.isArray(sources) || sources.some(v => typeof v !== "string"))) return err({ code: "INVALID_FIREWALL_RESPONSE" });
      if (Array.isArray(sources)) for (const source of sources) {
        const normalized = key === "cidrs" && typeof source === "string" && isIPv4(source) ? source + "/32" : source;
        atoms.push(JSON.stringify([rule.protocol, rule.fromPort, rule.toPort, key, normalized]));
      }
    }
  }
  return ok([...new Set(atoms)].sort());
}

const ownAtom = (cidr: string) => JSON.stringify(["tcp", 22, 22, "cidrs", cidr]);
// Omit unrelated source fields, matching the Open/Close request shape verified in CloudTrail.
const portInfo = (cidr: string) => ({ fromPort: 22, toPort: 22, protocol: "tcp", cidrs: [cidr] });
const quoted = (filename: string) => '"' + filename.replaceAll("\\", "\\\\").replaceAll('"', '\\"') + '"';
async function save(lease: Lease): Promise<void> {
  const temporary = path.join(lease.stateDir, "lease.next.json");
  await writeFile(temporary, JSON.stringify(lease), { mode: 0o600 });
  await rename(temporary, path.join(lease.stateDir, "lease.json"));
}
async function states(api: Api, instance: string): Promise<Result<string[], Failure>> {
  const response = await api("get-instance-port-states", { instanceName: instance });
  return response.kind === "error" ? response : ruleAtoms(response.value.portStates);
}
async function waitForRule(api: Api, lease: Lease, present: boolean): Promise<Result<void, Failure>> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const current = await states(api, lease.instance);
    if (current.kind === "error") return current;
    if (!lease.baseline.every(rule => current.value.includes(rule))) return err({ code: "PREEXISTING_FIREWALL_RULE_CHANGED" });
    if (current.value.includes(ownAtom(lease.cidr)) === present) return ok(undefined);
    await delay(1000);
  }
  return err({ code: "FIREWALL_CHANGE_NOT_CONFIRMED" });
}

async function runnerIpv4(): Promise<Result<string, Failure>> {
  try {
    const { stdout } = await exec("curl", ["-4", "--fail", "--silent", "--show-error", "--proto", "=https",
      "--max-time", "10", "https://checkip.amazonaws.com"], { encoding: "utf8", maxBuffer: 256, timeout: 15_000 });
    const ip = stdout.trim();
    return isIPv4(ip) ? ok(ip) : err({ code: "INVALID_RUNNER_IP" });
  } catch { return err({ code: "RUNNER_IP_UNAVAILABLE" }); }
}

async function startMaster(config: string): Promise<Result<void, Failure>> {
  // A background SSH master must not inherit execFile pipes: otherwise its
  // inherited stdout/stderr can keep the awaited subprocess open indefinitely.
  return new Promise(resolve => {
    const child = spawn("ssh", ["-F", config, "-MNf", alias], { stdio: "ignore", timeout: 45_000 });
    child.once("error", () => resolve(err({ code: "SSH_CONNECTION_FAILED" })));
    child.once("close", code => resolve(code === 0 ? ok(undefined) : err({ code: "SSH_CONNECTION_FAILED" })));
  });
}

export async function openAccess(options: Options, api: Api = awsApi(options.region)): Promise<Result<void, Failure>> {
  try {
    await mkdir(options.stateDir, { mode: 0o700 }); // Existing directory is an error; never overwrite another lease.
    const ip = await runnerIpv4();
    if (ip.kind === "error") return ip;
    const before = await states(api, options.instance);
    if (before.kind === "error") return before;
    const response = await api("get-instance-access-details", { instanceName: options.instance, protocol: "ssh" });
    if (response.kind === "error") return response;
    const parsed = await inspectAccessDetails(response.value.accessDetails, options.instance, options.stateDir);
    if (parsed.kind === "error") return parsed;
    const access = parsed.value;
    const cidr = ip.value + "/32";
    const lease: Lease = { ...options, cidr, baseline: before.value,
      state: before.value.includes(ownAtom(cidr)) ? "preexisting" : "opening" };
    // Save ownership before creating session credential files or changing the firewall.
    await save(lease);
    console.log(`Lightsail SSH lease ${lease.owner}: instance=${lease.instance}, runner=${lease.cidr}, ownership=${lease.state}`);
    await writeFile(path.join(options.stateDir, "identity"), access.key, { mode: 0o600, flag: "wx" });
    await writeFile(path.join(options.stateDir, "identity-cert.pub"), access.certificate, { mode: 0o600, flag: "wx" });
    await writeFile(path.join(options.stateDir, "known_hosts"), access.knownHosts, { mode: 0o600, flag: "wx" });
    const sshConfig = [
      `Host ${alias}`, `  HostName ${access.host}`, `  User ${access.user}`, "  Port 22", "  AddressFamily inet",
      `  IdentityFile ${quoted(path.join(options.stateDir, "identity"))}`,
      `  CertificateFile ${quoted(path.join(options.stateDir, "identity-cert.pub"))}`,
      `  UserKnownHostsFile ${quoted(path.join(options.stateDir, "known_hosts"))}`,
      "  GlobalKnownHostsFile /dev/null", `  HostKeyAlias ${alias}`, "  StrictHostKeyChecking yes", "  CheckHostIP no", "  UpdateHostKeys no",
      "  IdentitiesOnly yes", "  IdentityAgent none", "  BatchMode yes", "  PasswordAuthentication no",
      "  KbdInteractiveAuthentication no", "  ForwardAgent no", "  ClearAllForwardings yes",
      "  ConnectionAttempts 3", "  ConnectTimeout 10", "  ServerAliveInterval 15", "  ServerAliveCountMax 3",
      "  ControlMaster auto", `  ControlPath ${quoted(path.join(options.stateDir, "control"))}`, "  ControlPersist no",
      "  LogLevel ERROR", "",
    ].join("\n");
    await writeFile(path.join(options.stateDir, "ssh_config"), sshConfig, { mode: 0o600, flag: "wx" });
    if (lease.state === "opening") {
      const opened = await api("open-instance-public-ports", { instanceName: options.instance, portInfo: portInfo(cidr) });
      if (opened.kind === "error") return opened;
      const confirmed = await waitForRule(api, lease, true);
      if (confirmed.kind === "error") return confirmed;
      lease.state = "opened";
      await save(lease);
    }
    if (access.expiresAt - Date.now() < minimumAccessLifetime) return err({ code: "SSH_ACCESS_EXPIRED" });
    // Authenticate once now; subsequent SSH/SCP commands reuse this local socket.
    // That prevents a long upload/deploy sequence from needing a fresh certificate.
    const connected = await startMaster(path.join(options.stateDir, "ssh_config"));
    if (connected.kind === "error") return connected;
    console.log("Lightsail SSH connected with API-pinned host keys and runner-only ingress.");
    return ok(undefined);
  } catch { return err({ code: "SSH_ACCESS_SETUP_FAILED" }); }
}

function parseLease(value: unknown, options: Options): Result<Lease, Failure> {
  if (!object(value) || value.instance !== options.instance || value.region !== options.region ||
    value.stateDir !== options.stateDir || value.owner !== options.owner || typeof value.cidr !== "string" ||
    !value.cidr.endsWith("/32") || !isIPv4(value.cidr.slice(0, -3)) || !Array.isArray(value.baseline) ||
    value.baseline.some(v => typeof v !== "string") ||
    !["opening", "opened", "preexisting", "closed"].includes(String(value.state))) return err({ code: "INVALID_ACCESS_LEASE" });
  const baseline = value.baseline.filter((item): item is string => typeof item === "string");
  const state = value.state;
  if (state !== "opening" && state !== "opened" && state !== "preexisting" && state !== "closed") return err({ code: "INVALID_ACCESS_LEASE" });
  return ok({ ...options, cidr: value.cidr, baseline, state });
}

async function retireLease(lease: Lease, api: Api): Promise<Result<void, Failure>> {
  try {
    if (lease.state === "opening" || lease.state === "opened") {
      // Never replace the complete ruleset and never close an operator's existing /32.
      if (lease.baseline.includes(ownAtom(lease.cidr))) return err({ code: "INVALID_ACCESS_LEASE_OWNERSHIP" });
      const closed = await api("close-instance-public-ports", { instanceName: lease.instance, portInfo: portInfo(lease.cidr) });
      if (closed.kind === "error") return closed;
      const confirmed = await waitForRule(api, lease, false);
      if (confirmed.kind === "error") return confirmed;
    }
    await save({ ...lease, state: "closed" });
    console.log("Lightsail runner ingress removed; preexisting firewall rules preserved.");
    return ok(undefined);
  } catch { return err({ code: "SSH_ACCESS_CLEANUP_FAILED" }); }
}

async function removeLocalCredentials(options: Options): Promise<Result<void, Failure>> {
  let result: Result<void, Failure> = ok(undefined);
  const socket = path.join(options.stateDir, "control");
  let socketPresent = false;
  try {
    await lstat(socket);
    socketPresent = true;
  } catch (error) {
    // A missing socket means setup never established a master or cleanup already ran.
    if (!object(error) || error.code !== "ENOENT") result = err({ code: "SSH_CONTROL_CLEANUP_FAILED" });
  }
  if (socketPresent) {
    try {
      // -S allows a cleanup retry even after the credential/config files were removed.
      await exec("ssh", ["-S", socket, "-O", "exit", alias], { timeout: 5000, maxBuffer: 4096 });
      await rm(socket, { force: true });
    } catch { result = err({ code: "SSH_CONTROL_CLEANUP_FAILED" }); }
  }
  try {
    await Promise.all(["identity", "identity-cert.pub", "known_hosts", "ssh_config"].map(file =>
      rm(path.join(options.stateDir, file), { force: true })));
  } catch { return err({ code: "SSH_CREDENTIAL_CLEANUP_FAILED" }); }
  return result;
}

export async function closeAccess(options: Options, api: Api = awsApi(options.region)): Promise<Result<void, Failure>> {
  let raw: unknown;
  try { raw = JSON.parse(await readFile(path.join(options.stateDir, "lease.json"), "utf8")); }
  catch (error) {
    if (object(error) && error.code === "ENOENT") return ok(undefined);
    return err({ code: "ACCESS_LEASE_UNREADABLE" });
  }
  const parsed = parseLease(raw, options);
  if (parsed.kind === "error") return parsed;
  const retired = await retireLease(parsed.value, api);
  // Ownership was verified; remove credentials even if the AWS cleanup failed.
  const local = await removeLocalCredentials(options);
  if (retired.kind === "error" && local.kind === "error") console.error(local.error.code);
  return retired.kind === "error" ? retired : local;
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    instance: { type: "string" }, region: { type: "string" }, "state-dir": { type: "string" },
  } });
  const root = process.env.RUNNER_TEMP;
  const requested = values["state-dir"];
  const owner = `${process.env.GITHUB_RUN_ID}/${process.env.GITHUB_RUN_ATTEMPT}`;
  if (!root || !requested || !instanceName(values.instance) ||
    !values.region || !/^[a-z]{2}-[a-z]+-[0-9]+$/.test(values.region) || !/^\d+\/\d+$/.test(owner) ||
    !path.resolve(requested).startsWith(path.resolve(root) + path.sep) || /[\r\n]/.test(requested)) {
    console.error("INVALID_ACCESS_ARGUMENTS"); process.exitCode = 1; return;
  }
  const options: Options = { instance: values.instance, region: values.region, stateDir: path.resolve(requested), owner };
  if (positionals.length !== 1 || (positionals[0] !== "open" && positionals[0] !== "close")) {
    console.error("Expected open or close"); process.exitCode = 1; return;
  }
  const result = positionals[0] === "open" ? await openAccess(options) : await closeAccess(options);
  if (result.kind === "error") {
    console.error(result.error.code, result.error.operation ?? "");
    process.exitCode = 1;
    if (positionals[0] === "open") {
      const cleaned = await closeAccess(options);
      if (cleaned.kind === "error") console.error(cleaned.error.code, cleaned.error.operation ?? "");
    }
  }
}
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  await main().catch(() => { console.error("LIGHTSAIL_ACCESS_UNEXPECTED_FAILURE"); process.exitCode = 1; });
}
