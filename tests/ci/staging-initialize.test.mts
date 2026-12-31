import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { err, ok } from "../../packages/catalog-contracts/src/result.js";
import { anvilHash } from "../../scripts/demo/base-anvil.cts";
import { parseUpstream } from "../../scripts/deploy/staging-anvil-env.mjs";
import { STAGING_PIN, TEMPLATES, emptyHost, emptyHostGuard, hostFacts, parseIndexUpstream, roleSettings, seedIdentity, seedInputs, type SettingsInput,
  type Templates } from "../../scripts/deploy/staging-initialize-policy.mjs";
import { APP_ORIGIN, HOST_ROOT, envLines, stageBindings, type StagingOrigins } from "../../scripts/deploy/staging-policy.mjs";

const facts = (changes: Record<string, string> = {}) => Object.entries({ setup: "yes", lease: "no", release: "no", containers: "0", volumes: "0",
  settings: "0", records: "0", binary: anvilHash, ...changes }).map(([key, value]) => `${key}=${value}\n`).join("");

test("only a prepared host without any trace of an installation is empty", () => {
  assert.deepEqual(emptyHost(facts()), ok(undefined));
  assert.deepEqual(emptyHost("setup=no\n"), err({ code: "HOST_SETUP_REQUIRED" }));
  assert.deepEqual(emptyHost(facts({ lease: "yes" })), err({ code: "DEPLOYMENT_ACTIVE" }));
  assert.deepEqual(emptyHost(facts({ release: "yes", containers: "7" })), err({ code: "STAGING_ALREADY_INSTALLED" }));
  for (const name of ["containers", "volumes", "settings", "records"])
    assert.deepEqual(emptyHost(facts({ [name]: "1" })), err({ code: "PARTIAL_INSTALLATION_FOUND", operation: name }), name);
  for (const binary of ["absent", "0".repeat(64)]) assert.deepEqual(emptyHost(facts({ binary })), err({ code: "UNREVIEWED_ANVIL_BINARY" }));
  // An answer that is missing or unreadable is not a zero.
  for (const output of ["", "setup=yes\n", facts({ volumes: "" }), facts().replace("volumes=0\n", ""), facts() + "extra=1\n"])
    assert.equal(emptyHost(output).kind, "error", output);
});

/** Runs the rendered Bash against a disposable directory. Only Docker and the binary's digest are simulated. */
function temporaryHost(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), "staging-initialize-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const directory of ["bin", "releases", "env/stage", "state"]) mkdirSync(join(root, directory), { recursive: true });
  writeFileSync(join(root, "host-setup.json"), "{}");
  writeFileSync(join(root, "bin/anvil"), "fixture");
  chmodSync(join(root, "bin/anvil"), 0o755);
  const run = (body: string, docker = "return 0") => spawnSync("bash", ["-c", `set -euo pipefail
docker() { ${docker}; }
sha256sum() { echo "${anvilHash}  $1"; }
${body.replaceAll(HOST_ROOT, root)}`], { cwd: root, env: { PATH: "/usr/bin:/bin" }, encoding: "utf8", timeout: 5000 });
  return { root, inspect: (docker?: string) => run(hostFacts + "facts", docker), guard: (docker?: string) => run(emptyHostGuard, docker) };
}

test("the host check reads real leftovers, and the lease command repeats it", t => {
  const host = temporaryHost(t);
  const clean = host.inspect();
  assert.deepEqual([clean.status, clean.stdout], [0, facts()], clean.stderr);
  assert.equal(host.guard().status, 0);
  // Another project's volume does not matter; this project's does.
  const volumes = (name: string) => `if test "$1" = volume; then echo ${name}; fi`;
  assert.equal(host.guard(volumes("other_chain")).status, 0);
  assert.deepEqual(emptyHost(host.inspect(volumes("fusion-lightsail_chain")).stdout), err({ code: "PARTIAL_INSTALLATION_FOUND", operation: "volumes" }));
  assert.notEqual(host.guard(volumes("fusion-lightsail_chain")).status, 0);
  assert.notEqual(host.guard("if test \"$1\" = container; then echo abc; fi").status, 0);

  writeFileSync(join(host.root, "env/stage/postgres.env"), "");
  assert.deepEqual(emptyHost(host.inspect().stdout), err({ code: "PARTIAL_INSTALLATION_FOUND", operation: "settings" }));
  rmSync(join(host.root, "env/stage/postgres.env"));
  writeFileSync(join(host.root, "state/clean-shutdown.json"), "{}");
  assert.deepEqual(emptyHost(host.inspect().stdout), err({ code: "PARTIAL_INSTALLATION_FOUND", operation: "records" }));
  rmSync(join(host.root, "state/clean-shutdown.json"));
  // A dangling pointer is still an earlier release.
  symlinkSync(join(host.root, "releases/gone"), join(host.root, "current"));
  assert.deepEqual(emptyHost(host.inspect().stdout), err({ code: "STAGING_ALREADY_INSTALLED" }));
  assert.notEqual(host.guard().status, 0);
});

test("a Docker or file error never looks like an empty host", t => {
  const host = temporaryHost(t);
  for (const command of ["container", "volume"]) {
    const failing = `if test "$1" = ${command}; then return 1; fi`;
    assert.notEqual(host.inspect(failing).status, 0, command);
    assert.notEqual(host.guard(failing).status, 0, command);
  }
  rmSync(join(host.root, "state"), { recursive: true });
  assert.notEqual(host.guard().status, 0);
  rmSync(join(host.root, "host-setup.json"));
  assert.deepEqual(emptyHost(host.inspect().stdout), err({ code: "HOST_SETUP_REQUIRED" }));
});

const templates = Object.fromEntries(TEMPLATES.map(name => [name, readFileSync(`deploy/env/stage/${name}.env.example`, "utf8")])) as Templates;
const archive = (key: string) => {
  const parsed = parseUpstream(`https://base-mainnet.g.alchemy.com/v2/${key}`);
  if (parsed.kind === "error") throw new Error("fixture upstream");
  return parsed.value;
};
const passwords = { admin: "a".repeat(64), ponder: "b".repeat(64), fusion: "c".repeat(64), migrator: "d".repeat(64), reader: "e".repeat(64) };
const origins: StagingOrigins = { app: APP_ORIGIN, wallet: "https://rpc-stg.jitterlabs.xyz" };
const input: SettingsInput = { templates, origins, passwords, upstream: archive("anvilSentinel0123456789"), indexUpstream: archive("ponderSentinel0123456789") };

test("the committed templates render every role file, and each role holds only its own secrets", () => {
  const rendered = roleSettings(input);
  assert.equal(rendered.kind, "ok");
  if (rendered.kind !== "ok") return;
  const files = Object.fromEntries(rendered.value.map(file => [file.name, file.secretContents]));
  assert.deepEqual(Object.keys(files).sort(), TEMPLATES.map(name => name + ".env").sort());
  const holders = (secret: string) => Object.keys(files).filter(name => files[name]?.includes(secret)).sort();
  assert.deepEqual(holders(passwords.admin), ["db-bootstrap.env", "postgres.env"]);
  assert.deepEqual(holders(passwords.fusion), ["backend.env", "db-bootstrap.env"]);
  assert.deepEqual(holders(passwords.ponder), ["db-bootstrap.env", "ponder.env", "publish.env"]);
  assert.deepEqual(holders(passwords.migrator), ["db-bootstrap.env", "migrate.env", "publish.env"]);
  assert.deepEqual(holders(passwords.reader), ["db-bootstrap.env", "reader.env"]);
  assert.deepEqual(holders("anvilSentinel0123456789"), ["anvil.env"]);
  assert.deepEqual(holders("ponderSentinel0123456789"), ["ponder.env"]);
  assert.match(files["reader.env"] ?? "", new RegExp(`^DATABASE_URL=postgresql://chain_reader:${passwords.reader}@postgres:5432/fusion$`, "m"));
  for (const [name, contents] of Object.entries(files)) {
    assert.doesNotMatch(contents, /example\.com|:@|^#/m, name);
    assert.deepEqual([...contents.matchAll(/^([A-Z_0-9]+)=$/gm)].map(match => match[1]), name === "compose.env" ? ["SPLIT_IMAGE"] : [], name);
  }
  // The next release accepts exactly these bindings.
  const select = (name: string, keys: string[]) => {
    const parsed = envLines((files[name] ?? "").split("\n").filter(line => keys.includes(line.slice(0, line.indexOf("=")))).join("\n"), keys);
    return parsed.kind === "ok" ? parsed.value : {};
  };
  const role = ["APP_ENV", "BACKEND_AUTH_MODE", "PUBLIC_APP_ORIGIN", "SERVICE_CREDENTIAL_FILE"];
  assert.deepEqual(stageBindings(select("frontend.env", [...role, "BACKEND_URL", "WALLET_RPC_URL"]), select("backend.env", role),
    select("compose.env", ["STAGING_APP_HOST", "STAGING_RPC_HOST"]), origins), ok(origins));
});

test("shared passwords, a shared archive key and unfinished templates are refused without echoing a secret", () => {
  const refused = (changes: Partial<SettingsInput>) => {
    const result = roleSettings({ ...input, ...changes });
    assert.doesNotMatch(JSON.stringify(result), /Sentinel|a{64}/);
    return result.kind === "error" ? result.error : undefined;
  };
  assert.deepEqual(refused({ passwords: { ...passwords, reader: passwords.fusion } }), { code: "INVALID_DATABASE_PASSWORDS" });
  assert.deepEqual(refused({ passwords: { ...passwords, reader: "short" } }), { code: "INVALID_DATABASE_PASSWORDS" });
  assert.deepEqual(refused({ indexUpstream: input.upstream }), { code: "SEPARATE_INDEX_UPSTREAM_REQUIRED" });
  for (const [name, contents] of [["backend", templates.backend + "NEW_SECRET=\n"], ["frontend", templates.frontend + "OTHER=https://x.example.com\n"],
    ["reader", templates.reader.replace("DATABASE_URL", "OTHER_URL")], ["migrate", templates.migrate + "BROKEN VALUE\n"],
    ["ponder", templates.ponder.replace("PONDER_BASE_RPC_URL=", "")]] as const)
    assert.deepEqual(refused({ templates: { ...templates, [name]: contents } }), { code: "INVALID_ROLE_TEMPLATE", operation: name }, name);
});

test("equal seed inputs identify equal installations, and the pin is the verified staging block", () => {
  const seed = seedInputs("4".repeat(40), templates.compose);
  assert.deepEqual(seed, ok({ pin: STAGING_PIN, anvilSha256: anvilHash, sourceSha: "4".repeat(40), history: 96 }));
  if (seed.kind !== "ok") return;
  assert.match(seedIdentity(seed.value), /^[a-f0-9]{64}$/);
  assert.equal(seedIdentity(seed.value), seedIdentity({ ...seed.value }));
  for (const change of [{ history: 97 }, { sourceSha: "5".repeat(40) }, { pin: { ...STAGING_PIN, blockNumber: 1 } }, { anvilSha256: createHash("sha256").digest("hex") }])
    assert.notEqual(seedIdentity({ ...seed.value, ...change }), seedIdentity(seed.value));
  const guide = readFileSync("docs/architecture/MANUAL-STAGING.md", "utf8");
  assert.ok(guide.includes(String(STAGING_PIN.blockNumber)) && guide.includes(STAGING_PIN.blockHash));
  assert.equal(seedInputs("4".repeat(40), "DEMO_HISTORY=\n").kind, "error");
});

test("only the indexer accepts staging's exact PublicNode endpoint", () => {
  const endpoint = "https://base-rpc.publicnode.com";
  const parsed = parseIndexUpstream(endpoint);
  assert.equal(parsed.kind, "ok");
  assert.equal(parsed.value.reveal(), endpoint);
  assert.equal(parseUpstream(endpoint).kind, "error");
  for (const invalid of [endpoint + ".example.org", endpoint + "/redirect", endpoint + "?key=abc", "http://base-rpc.publicnode.com"])
    assert.equal(parseIndexUpstream(invalid).kind, "error");
});
