import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { parseEnv } from "node:util";
import { z } from "zod";
import { INGRESS_IMAGE, INGRESS_PORTS, publicOrigin } from "../../scripts/deploy/staging-policy.mjs";
import { renderCompose, renderStageCompose } from "./stage-compose.mjs";

const archive = "https://archive.invalid/secret-sentinel";
const stage = parseEnv(readFileSync("deploy/env/stage/compose.env.example", "utf8"));
const frontend = parseEnv(readFileSync("deploy/env/stage/frontend.env.example", "utf8"));
const stageCompose: Record<string, string> = { ...stage, SPLIT_IMAGE: "fusion-release:test" };

const mount = z.object({ source: z.string(), target: z.string(), read_only: z.boolean().default(false) });
const service = z.object({
  image: z.string(),
  user: z.string().optional(),
  environment: z.record(z.string(), z.string()).default({}),
  networks: z.record(z.string(), z.object({ aliases: z.array(z.string()).optional() }).nullable()).default({}),
  network_mode: z.string().optional(),
  ports: z
    .array(
      z.object({
        target: z.int(),
        published: z.string(),
        protocol: z.string(),
        host_ip: z.string().optional(),
      }),
    )
    .default([]),
  command: z.array(z.string()).nullish(),
  healthcheck: z.object({ test: z.array(z.string()) }).optional(),
  volumes: z.array(mount).default([]),
  tmpfs: z.array(z.string()).default([]),
  group_add: z.array(z.string()).default([]),
});
const stack = z.object({
  services: z.record(z.string(), service),
  networks: z.record(
    z.string(),
    z.object({
      internal: z.boolean().default(false),
      driver_opts: z.record(z.string(), z.string()).default({}),
    }),
  ),
});

for (const profile of ["dev", "stage"] as const) {
  test(profile + " exposes only the intended ingress and keeps API networks isolated", () => {
    const settings = parseEnv(readFileSync("deploy/env/" + profile + "/compose.env.example", "utf8"));
    const rendered = renderCompose(
      profile,
      { ...settings, CLANKER_BACKFILL_HOURS: "2", SPLIT_IMAGE: "fusion-release:test" },
      archive,
    );
    assert.equal(rendered.status, 0, rendered.stderr);
    const { services, networks } = stack.parse(JSON.parse(rendered.stdout));
    const { anvil, backend, caddy, frontend, postgres, reader, ponder, publish } = services;
    const ports = Object.entries(services)
      .filter(([, value]) => value.ports.length > 0)
      .map(([name]) => name);
    assert.deepEqual(ports.sort(), profile === "stage" ? ["caddy"] : ["anvil", "frontend"]);
    if (profile === "stage") {
      assert.equal(caddy.image, INGRESS_IMAGE);
      assert.match(caddy.image, /^caddy@sha256:[a-f0-9]{64}$/);
      assert.equal(caddy.network_mode, undefined);
      assert.deepEqual(caddy.networks, { wallet: { aliases: ["ingress"] }, api: null });
      assert.deepEqual(caddy.environment, {
        FUSION_APP_HOST: stage.STAGING_APP_HOST,
        FUSION_RPC_HOST: stage.STAGING_RPC_HOST,
      });
      assert.deepEqual(
        caddy.ports
          .map((port) => ({
            port: port.target + "/" + port.protocol,
            hostIp: port.host_ip ?? "",
            hostPort: port.published,
          }))
          .sort((a, b) => a.port.localeCompare(b.port)),
        INGRESS_PORTS,
      );
      assert.deepEqual(caddy.volumes.map((v) => v.target).sort(), ["/data", "/etc/caddy/Caddyfile"]);
      assert.equal(caddy.volumes.find((v) => v.target === "/etc/caddy/Caddyfile")?.read_only, true);
      // The application's server listens on the private API network. It reaches the chain only as a wallet client.
      assert.deepEqual(frontend.networks, { api: { aliases: ["web"] }, wallet: null });
      assert.equal(frontend.environment.APP_HOST, "web");
      assert.equal(frontend.environment.BACKEND_URL, "http://backend:3001");
      assert.equal(frontend.environment.BACKEND_AUTH_MODE, "release");
      assert.equal(frontend.user, "10006:10006");
      assert.deepEqual(frontend.volumes, [
        { source: "/run/fusion/stage/service", target: "/run/fusion/stage/service", read_only: true },
      ]);
      assert.doesNotMatch(Object.keys(frontend.environment).join(" "), /DATABASE|PONDER|ANVIL|MNEMONIC|TOKEN/);
    } else {
      assert.deepEqual(frontend.ports, [{ target: 3000, published: "34177", protocol: "tcp", host_ip: "127.0.0.1" }]);
      assert.deepEqual(anvil.ports, [{ target: 8546, published: "8546", protocol: "tcp", host_ip: "127.0.0.1" }]);
      assert.deepEqual(frontend.networks, { api: null, wallet: { aliases: ["web"] } });
      assert.equal(frontend.environment.APP_HOST, "web");
      assert.equal(frontend.environment.BACKEND_URL, "http://backend:3001");
      assert.deepEqual(frontend.volumes, []);
    }
    assert.equal(backend.network_mode, undefined);
    assert.deepEqual(Object.keys(backend.networks).sort(), ["api", "database", "sql"]);
    for (const network of Object.keys(backend.networks)) {
      assert.equal(networks[network].internal, true);
      assert.equal(networks[network].driver_opts["com.docker.network.bridge.gateway_mode_ipv4"], "isolated");
    }
    assert.deepEqual(anvil.networks.sql?.aliases, ["ponder"]);
    assert.deepEqual(anvil.networks.wallet?.aliases, ["wallet"]);
    assert.equal(anvil.environment.DEMO_ANVIL_HOST, "127.0.0.1");
    assert.deepEqual(anvil.command?.slice(-2), ["anvil", "--indexed-fork"]);
    assert.equal(reader.network_mode, "service:anvil");
    assert.equal(ponder.network_mode, "service:anvil");
    assert.equal(ponder.environment.PONDER_HOST, "ponder");
    assert.equal(backend.environment.PONDER_SQL_URL, "http://ponder:42069/sql");
    assert.equal(postgres.image, "postgres:16-bookworm");
    assert.deepEqual(postgres.networks, { database: null });
    assert.deepEqual(postgres.volumes, [
      { source: "postgres_data", target: "/var/lib/postgresql/data", read_only: false },
    ]);
    assert.equal(publish.environment.DATABASE_SCHEMA, ponder.environment.DATABASE_SCHEMA);
    for (const [name, config] of Object.entries(services)) {
      const hours = name === "ponder" ? "2" : undefined;
      assert.equal(config.environment.CLANKER_BACKFILL_HOURS, hours, name);
      assert.equal(JSON.stringify(config).includes(archive), name === "anvil", name);
      assert.equal(JSON.stringify(config).includes("ponder.invalid/read-only"), name === "ponder", name);
      if (name !== "postgres" && name !== "caddy") assert.equal(config.image, "fusion-release:test");
      if (["backend", "anvil", "ponder", "reader", "provision", "publish"].includes(name)) {
        assert.match(config.user ?? "", /^[1-9]\d*:[1-9]\d*$/);
        assert.equal(config.environment.CHAIN_SCOPE_ID, settings.CHAIN_SCOPE_ID);
        assert.equal(config.environment.INDEX_GENERATION_ID, settings.INDEX_GENERATION_ID);
      }
    }
    assert.deepEqual(
      [backend, reader, ponder].map((item) => new URL(item.environment.DATABASE_URL).username),
      ["fusion", "chain_reader", "ponder"],
    );
    assert.doesNotMatch(
      Object.keys(backend.environment).join(" "),
      /RPC|ANVIL|DEPLOYMENT_FILE|DEMO_|CLANKER_|MIGRATOR/,
    );
  });

  test(profile + " isolates socket owners, clients, deployment bindings and operator records", () => {
    const settings = parseEnv(readFileSync("deploy/env/" + profile + "/compose.env.example", "utf8"));
    const rendered = renderCompose(profile, { ...settings, SPLIT_IMAGE: "fusion-release:test" }, archive);
    assert.equal(rendered.status, 0, rendered.stderr);
    const { services } = stack.parse(JSON.parse(rendered.stdout));
    const { backend, anvil } = services;
    const root = "/run/fusion/" + profile;
    const participants = (path: string) =>
      Object.entries(services)
        .flatMap(([name, config]) =>
          config.volumes.filter((m) => m.target === path).map((m) => name + (m.read_only ? ":ro" : ":rw")),
        )
        .sort();
    assert.deepEqual(participants(root + "/runtime"), ["anvil:ro", "backend:rw"]);
    assert.deepEqual(participants(root + "/operations"), ["anvil:rw", "backend:ro"]);
    assert.deepEqual(participants(root + "/health"), []);
    assert.deepEqual(participants("/run/fusion/index"), [
      "backend:ro",
      "ponder:ro",
      "provision:rw",
      "publish:ro",
      "reader:ro",
    ]);
    assert.ok(backend.tmpfs.includes(root + "/health:uid=10001,gid=11004,mode=0750"));
    assert.deepEqual(backend.healthcheck?.test.slice(-2), ["health-backend", "--indexed-fork"]);
    assert.equal(backend.user, "10001:10001");
    assert.equal(anvil.user, "10002:10002");
    assert.ok(backend.group_add.includes("11002") && anvil.group_add.includes("11001"));
    assert.ok(backend.volumes.every((m) => !["chain", "cache", "postgres_data"].includes(m.source)));
    for (const service of [services.ponder, services.reader])
      assert.deepEqual(service.volumes, [{ source: "binding", target: "/run/fusion/index", read_only: true }]);
    if (profile === "stage") {
      assert.deepEqual(participants(root + "/deployment"), ["backend:rw"]);
      assert.deepEqual(participants(root + "/service"), ["backend:ro", "frontend:ro"]);
      assert.deepEqual(participants(root + "/approval"), ["anvil:ro"]);
      assert.ok(backend.group_add.includes("11006") && anvil.group_add.includes("11007"));
      assert.deepEqual(services.frontend.group_add, ["11006"]);
      for (const { environment } of [backend, services.frontend])
        assert.equal(environment.SERVICE_CREDENTIAL_FILE, root + "/service/credential");
    } else {
      assert.ok(backend.tmpfs.includes(root + "/deployment:uid=10001,gid=11003,mode=0750"));
    }
  });
}

for (const missing of ["STAGING_APP_HOST","STAGING_RPC_HOST"] as const) {
  test("the ingress overlay refuses to render without " + missing, () => {
    const { [missing]: _omitted, ...rest } = stageCompose;
    const { status, stderr } = renderStageCompose(rest, { anvilUpstream: archive });
    assert.notEqual(status, 0);
    assert.match(stderr, new RegExp(missing));
  });
}

test("the pinned Caddy image accepts exactly the application and wallet routes", () => {
  const caddyfile = readFileSync("deploy/Caddyfile", "utf8");
  assert.match(caddyfile, /^\s*admin off$/m);
  assert.match(caddyfile, /^\s*protocols h1 h2$/m);
  assert.match(
    caddyfile,
    /\{\$FUSION_APP_HOST\} \{\s+bind ingress\s+request_body \{\s+max_size 6MB\s+\}\s+# [^\n]*\s+reverse_proxy web:3000 \{[^}]*header_up -Authorization\s+\}\s+\}/,
  );
  assert.match(
    caddyfile,
    /\{\$FUSION_RPC_HOST\} \{\s+bind ingress\s+request_body \{\s+max_size 256KiB\s+\}\s+reverse_proxy anvil:8546\s+\}/,
  );
  // Fusion, the operator RPC, Ponder and PostgreSQL have no route.
  assert.deepEqual(
    [...caddyfile.matchAll(/reverse_proxy (\S+)/g)].map((match) => match[1]),
    ["web:3000", "anvil:8546"],
  );
  assert.doesNotMatch(caddyfile, /8545|18567|42069|jitterlabs|example\.com|vercel/);
  const result = spawnSync(
    "docker",
    [
      "run",
      "--rm",
      "--network",
      "none",
      "--add-host",
      "ingress:127.0.0.1",
      "-e",
      "FUSION_APP_HOST=" + stage.STAGING_APP_HOST,
      "-e",
      "FUSION_RPC_HOST=" + stage.STAGING_RPC_HOST,
      "-v",
      resolve("deploy/Caddyfile") + ":/etc/caddy/Caddyfile:ro",
      INGRESS_IMAGE,
      "caddy",
      "validate",
      "--config",
      "/etc/caddy/Caddyfile",
      "--adapter",
      "caddyfile",
    ],
    { env: { PATH: process.env.PATH, HOME: process.env.HOME }, encoding: "utf8", timeout: 120_000 },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout + result.stderr, /Valid configuration/);
});

test("example ingress hostnames agree with the frontend's public origins", () => {
  for (const [host, origin] of [
    [stage.STAGING_APP_HOST, frontend.PUBLIC_APP_ORIGIN],
    [stage.STAGING_RPC_HOST, frontend.WALLET_RPC_URL],
  ]) {
    assert.equal(publicOrigin("https://" + host).kind, "ok");
    assert.equal("https://" + host, origin);
  }
  assert.notEqual(stage.STAGING_APP_HOST, stage.STAGING_RPC_HOST);
  assert.equal(frontend.BACKEND_URL, "http://backend:3001");
});
