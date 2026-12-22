import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { inspect, parseEnv } from "node:util";
import { ANVIL_ENV_PATH, ANVIL_ORIGIN_ID, UPSTREAM_COMPUTE_UNITS_PER_SECOND, UPSTREAM_HOST, UPSTREAM_KEY,
  anvilEnvInstallCommand, parseUpstream, renderAnvilEnv, type UpstreamUrl } from "../../scripts/deploy/staging-anvil-env.mjs";

/** Synthetic key: shaped like an Alchemy key, never a real one. */
const KEY = "secretSentinel0123456789_-";
const URL_WITH_KEY = `https://${UPSTREAM_HOST}/v2/${KEY}`;
const TEMPLATE = readFileSync("deploy/env/stage/anvil.env.example", "utf8");

function upstream(): UpstreamUrl {
  const parsed = parseUpstream(URL_WITH_KEY);
  assert.equal(parsed.kind, "ok");
  if (parsed.kind !== "ok") throw new Error("unreachable");
  return parsed.value;
}

test("the committed stage example carries no upstream and the reviewed provider settings", () => {
  const example = parseEnv(TEMPLATE);
  assert.equal(example[UPSTREAM_KEY], "");
  assert.equal(example.ANVIL_ORIGIN_ID, ANVIL_ORIGIN_ID);
  assert.equal(example.ANVIL_COMPUTE_UNITS_PER_SECOND, String(UPSTREAM_COMPUTE_UNITS_PER_SECOND));
});

test("a valid Alchemy URL is accepted and every string form of it is redacted", () => {
  const value = upstream();
  assert.equal(value.reveal(), URL_WITH_KEY);
  for (const shown of [String(value), `${value}`, JSON.stringify({ value }), inspect(value), inspect({ nested: value })])
    assert.doesNotMatch(shown, new RegExp(KEY), shown);
  assert.equal(value.display, `https://${UPSTREAM_HOST}/v2/<redacted>`);
});

test("unsafe or unreviewed upstream URLs fail with stable codes that never echo the value", () => {
  const cases: Array<[unknown, string]> = [
    [undefined, "MISSING_UPSTREAM_RPC_URL"],
    ["", "MISSING_UPSTREAM_RPC_URL"],
    [URL_WITH_KEY + "\n", "INVALID_UPSTREAM_RPC_URL"],
    [" " + URL_WITH_KEY, "INVALID_UPSTREAM_RPC_URL"],
    ["not a url " + KEY, "INVALID_UPSTREAM_RPC_URL"],
    [`http://${UPSTREAM_HOST}/v2/${KEY}`, "INSECURE_UPSTREAM_RPC_URL"],
    [`wss://${UPSTREAM_HOST}/v2/${KEY}`, "INSECURE_UPSTREAM_RPC_URL"],
    [`https://user:${KEY}@${UPSTREAM_HOST}/v2/x`, "UPSTREAM_RPC_CREDENTIALS_IN_AUTHORITY"],
    [`https://base.example.com/v2/${KEY}`, "UNREVIEWED_UPSTREAM_PROVIDER"],
    [`https://${UPSTREAM_HOST}.evil.example/v2/${KEY}`, "UNREVIEWED_UPSTREAM_PROVIDER"],
    [`https://${UPSTREAM_HOST}:8443/v2/${KEY}`, "INVALID_UPSTREAM_RPC_URL"],
    [`https://${UPSTREAM_HOST}/v2/${KEY}?x=1`, "INVALID_UPSTREAM_RPC_URL"],
    [`https://${UPSTREAM_HOST}/v2/${KEY}#`, "INVALID_UPSTREAM_RPC_URL"],
    [`https://${UPSTREAM_HOST}/v2/${KEY}/`, "INVALID_UPSTREAM_RPC_URL"],
    [`https://${UPSTREAM_HOST}/v3/${KEY}`, "INVALID_UPSTREAM_RPC_URL"],
    [`https://${UPSTREAM_HOST}/v2/short`, "INVALID_UPSTREAM_RPC_URL"],
    [`https://${UPSTREAM_HOST}/v2/${KEY}$HOME`, "INVALID_UPSTREAM_RPC_URL"],
    [`https://BASE-MAINNET.G.ALCHEMY.COM/v2/${KEY}`, "INVALID_UPSTREAM_RPC_URL"],
  ];
  for (const [input, code] of cases) {
    const result = parseUpstream(input);
    assert.deepEqual(result, { kind: "error", error: { code } }, String(input));
    assert.doesNotMatch(JSON.stringify(result), new RegExp(KEY));
  }
});

test("rendering substitutes only the upstream and keeps the reviewed template settings", () => {
  const rendered = renderAnvilEnv(TEMPLATE, upstream());
  assert.equal(rendered.kind, "ok");
  if (rendered.kind !== "ok") return;
  const deployed = parseEnv(rendered.value.secretContents), template = parseEnv(TEMPLATE);
  assert.equal(deployed.ANVIL_ORIGIN_ID, "base-archive");
  assert.equal(deployed.ANVIL_COMPUTE_UNITS_PER_SECOND, "300");
  assert.deepEqual(deployed, { ...template, [UPSTREAM_KEY]: URL_WITH_KEY });
  assert.doesNotMatch(rendered.value.redacted, new RegExp(KEY));
  assert.deepEqual(parseEnv(rendered.value.redacted), { ...template, [UPSTREAM_KEY]: `https://${UPSTREAM_HOST}/v2/<redacted>` });
});

test("templates that would change provider identity, exceed the plan or smuggle values are rejected", () => {
  const replace = (key: string, value: string) => TEMPLATE.replace(new RegExp(`^${key}=.*$`, "m"), `${key}=${value}`);
  const cases: Array<[string, string]> = [
    [replace(UPSTREAM_KEY, "https://archive.example.com/key"), "ANVIL_ENV_TEMPLATE_CONTAINS_UPSTREAM"],
    [replace("APP_ENV", "dev"), "ANVIL_ENV_TEMPLATE_NOT_STAGE"],
    [replace("ANVIL_ORIGIN_ID", "alchemy"), "UNREVIEWED_ANVIL_ORIGIN_ID"],
    [replace("ANVIL_COMPUTE_UNITS_PER_SECOND", "330"), "ANVIL_COMPUTE_UNITS_ABOVE_UPSTREAM_PLAN"],
    [replace("ANVIL_TIMEOUT_MS", "${OTHER_SECRET}"), "INVALID_ANVIL_ENV_TEMPLATE"],
    [replace("ANVIL_TIMEOUT_MS", "\"4500\""), "INVALID_ANVIL_ENV_TEMPLATE"],
    [TEMPLATE + "# comment\n", "INVALID_ANVIL_ENV_TEMPLATE"],
    [TEMPLATE + "ANVIL_RETRIES=1\n", "INVALID_ANVIL_ENV_TEMPLATE"],
    [TEMPLATE.replace("\n", "\r\n"), "INVALID_ANVIL_ENV_TEMPLATE"],
  ];
  for (const [template, code] of cases) {
    const result = renderAnvilEnv(template, upstream());
    assert.equal(result.kind, "error", code);
    if (result.kind === "error") assert.equal(result.error.code, code);
    assert.doesNotMatch(JSON.stringify(result), new RegExp(KEY));
  }
  const launcher = renderAnvilEnv(replace("ANVIL_ACCOUNTS", "2"), upstream());
  assert.deepEqual(launcher, { kind: "error", error: { code: "INVALID_ANVIL_ENV_TEMPLATE", operation: "INVALID_SETTING ANVIL_ACCOUNTS" } });
  assert.equal(renderAnvilEnv(replace("ANVIL_COMPUTE_UNITS_PER_SECOND", "250"), upstream()).kind, "ok");
});

test("the install command reads the secret from stdin and leaves a 0600 file", () => {
  const command = anvilEnvInstallCommand();
  assert.match(command, new RegExp(ANVIL_ENV_PATH.replaceAll(".", "\\.")));
  assert.doesNotMatch(command, /BASE_FORK|https:/, "the secret must never be part of the remote argv");
  const root = mkdtempSync(join(tmpdir(), "fusion-anvil-env-"));
  try {
    const target = join(root, "anvil.env");
    writeFileSync(target, "old\n", { mode: 0o644 });
    const rendered = renderAnvilEnv(TEMPLATE, upstream());
    if (rendered.kind !== "ok") throw new Error("render failed");
    const result = spawnSync("sh", ["-c", command.replaceAll(ANVIL_ENV_PATH, target)],
      { input: rendered.value.secretContents, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(target, "utf8"), rendered.value.secretContents);
    assert.equal(statSync(target).mode & 0o777, 0o600);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
