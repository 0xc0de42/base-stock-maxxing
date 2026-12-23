import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { INGRESS_IMAGE, INGRESS_PORTS, VOLUMES, publicOrigin } from "../../scripts/deploy/staging-policy.mjs";

const ARCHIVE_SENTINEL = "https://archive.invalid/secret-sentinel";
const composeEnv = parseEnv(readFileSync("deploy/env/stage/compose.env.example", "utf8"));
const frontendEnv = parseEnv(readFileSync("deploy/env/stage/frontend.env.example", "utf8"));

/** Renders the staging stack from a scratch copy, because the real env files live only on the host. */
function stageConfig(environment: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "fusion-ingress-"));
  try {
    mkdirSync(join(root, "env/stage"), { recursive: true });
    for (const file of ["compose.yaml", "compose.stage.yaml", "compose.ingress.yaml", "Caddyfile"]) copyFileSync(join("deploy", file), join(root, file));
    for (const role of ["backend", "gateway"]) copyFileSync(`deploy/env/stage/${role}.env.example`, join(root, `env/stage/${role}.env`));
    writeFileSync(join(root, "env/stage/anvil.env"), readFileSync("deploy/env/stage/anvil.env.example", "utf8")
      .replace(/^BASE_FORK_UPSTREAM_RPC_URL=.*$/m, "BASE_FORK_UPSTREAM_RPC_URL=" + ARCHIVE_SENTINEL));
    const env = Object.entries(environment).map(([key, value]) => key + "=" + value).join("\n") + "\n";
    writeFileSync(join(root, "compose.env"), env);
    const result = spawnSync("docker", ["compose", "--project-name", "fusion-lightsail", "--env-file", join(root, "compose.env"),
      ...["compose.yaml", "compose.stage.yaml", "compose.ingress.yaml"].flatMap(file => ["-f", join(root, file)]), "config", "--format", "json"],
    { env: { PATH: process.env.PATH, HOME: process.env.HOME, APP_ENV: "stage" }, encoding: "utf8" });
    return { status: result.status, stderr: result.stderr, config: result.status === 0 ? JSON.parse(result.stdout) : undefined };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

const stageCompose = { ...composeEnv, SPLIT_IMAGE: "fusion-release:test" } as Record<string, string>;

test("Caddy is digest-pinned, shares Anvil's namespace and is the only new public listener", () => {
  const { status, stderr, config } = stageConfig(stageCompose);
  assert.equal(status, 0, stderr);
  const { anvil, backend, gateway, caddy } = config.services;
  assert.match(caddy.image, /^caddy@sha256:[a-f0-9]{64}$/, "pin Caddy by a real image digest, not a tag or placeholder");
  assert.equal(caddy.image, INGRESS_IMAGE, "the release topology check must expect the image Compose runs");
  assert.equal(caddy.network_mode, "service:anvil");
  assert.equal(caddy.restart, "unless-stopped");
  assert.equal(caddy.ports, undefined);
  assert.deepEqual(anvil.ports.map((port: { target: number; published: string; protocol: string; host_ip?: string }) =>
    [port.target, port.published, port.protocol, port.host_ip ?? ""]), [[80, "80", "tcp", ""], [443, "443", "tcp", ""]]);
  assert.deepEqual(anvil.ports.map((port: { target: number; published: string; protocol: string; host_ip?: string }) =>
    ({ port: port.target + "/" + port.protocol, hostIp: port.host_ip ?? "", hostPort: port.published })).sort((left: { port: string }, right: { port: string }) => left.port.localeCompare(right.port)), INGRESS_PORTS);
  for (const service of [backend, gateway]) {
    assert.equal(service.network_mode, "service:anvil");
    assert.equal(service.ports, undefined);
  }
  assert.deepEqual(caddy.environment, { FUSION_API_HOST: composeEnv.STAGING_API_HOST, FUSION_RPC_HOST: composeEnv.STAGING_RPC_HOST });
  assert.deepEqual(caddy.volumes.map((volume: { type: string; source: string; target: string; read_only?: boolean }) =>
    [volume.type, volume.type === "volume" ? volume.source : "", volume.target, volume.read_only === true]),
  [["bind", "", "/etc/caddy/Caddyfile", true], ["volume", "caddy_data", "/data", false]]);
  assert.equal(config.volumes.caddy_data.name, VOLUMES[3]);
  assert.doesNotMatch(JSON.stringify(caddy), /secret-sentinel|archive\.invalid/);
});

for (const missing of ["STAGING_API_HOST", "STAGING_RPC_HOST"]) {
  test("the ingress overlay refuses to render without " + missing, () => {
    const { [missing]: _omitted, ...rest } = stageCompose;
    const { status, stderr } = stageConfig(rest);
    assert.notEqual(status, 0);
    assert.match(stderr, new RegExp(missing));
  });
}

test("the Caddyfile routes each configured hostname to its private gateway listener only", () => {
  const caddyfile = readFileSync("deploy/Caddyfile", "utf8").replace(/#.*$/gm, "");
  assert.match(caddyfile, /^\s*admin off$/m);
  assert.match(caddyfile, /^\s*protocols h1 h2$/m);
  const sites = [...caddyfile.matchAll(/^(\S[^{\n]*?)\s*\{\n([^}]*)\}/gm)].map(([, address, body]) => [address, body.trim()]);
  assert.deepEqual(sites.filter(([address]) => address !== ""), [
    ["{$FUSION_API_HOST}", "reverse_proxy 127.0.0.1:8080"],
    ["{$FUSION_RPC_HOST}", "reverse_proxy 127.0.0.1:8546"],
  ]);
  assert.doesNotMatch(caddyfile, /8545|18567|3001|jitterlabs|example\.com/);
});

test("example ingress hostnames agree with the frontend's public origins", () => {
  for (const [host, origin] of [[composeEnv.STAGING_API_HOST, frontendEnv.BACKEND_URL], [composeEnv.STAGING_RPC_HOST, frontendEnv.WALLET_RPC_URL]]) {
    const parsed = publicOrigin("https://" + host);
    assert.equal(parsed.kind, "ok");
    assert.equal("https://" + host, origin);
  }
  assert.notEqual(composeEnv.STAGING_API_HOST, composeEnv.STAGING_RPC_HOST);
});

test("staging's catalog start block is versioned in Compose, not in the host's backend env", () => {
  const rendered = stageConfig(stageCompose);
  assert.equal(rendered.status, 0, rendered.stderr);
  assert.equal(rendered.config.services.backend.environment.CATALOG_INDEX_FROM_BLOCK, "66837943");
  assert.equal(parseEnv(readFileSync("deploy/env/stage/backend.env.example", "utf8")).CATALOG_INDEX_FROM_BLOCK, undefined);
});
