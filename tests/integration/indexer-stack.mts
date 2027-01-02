import assert from "node:assert/strict";
import { z } from "zod";
import { randomBytes } from "node:crypto";
import { spawnSync, execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { prepareBaseAnvil } from "../../scripts/demo/base-anvil.cts";
import { credentialText, stageRelease } from "../helpers/service-credential.mts";

// Use only a locally built release image, a random Compose project and fresh
// credentials. Render from copies of checked-in templates so Compose cannot
// discover operator files in the checkout or attach to a saved fork.
const resource = z.object({ name: z.string(), external: z.boolean().optional() });
const rendered = z.object({
  name: z.string(),
  services: z.record(
    z.string(),
    z.object({
      ports: z.never().optional(),
      volumes: z.array(z.object({ type: z.string(), source: z.string().optional() })).optional(),
    }),
  ),
  networks: z.record(z.string(), resource),
  volumes: z.record(z.string(), resource),
});
const healthy = z.object({
  status: z.literal("ok"),
  indexGeneration: z.string(),
  generation: z.string(),
  capabilities: z.object({ routeRegistration: z.literal(true), routeCheck: z.literal(true) }),
  coverage: z.object({
    execution: z.object({ number: z.int(), hash: z.string() }),
    base: z.object({ kind: z.literal("some"), value: z.object({ complete: z.literal(true) }) }),
  }),
});
const demo = process.argv[2] === "demo";
const profile = demo ? "dev" : process.argv[2];
assert.ok(profile === "dev" || profile === "stage");
const stage = profile === "stage";
const workspace = mkdtempSync(join(tmpdir(), "fusion-release-"));
const read = (name: string) => readFileSync(name, "utf8");
const save = (path: string, data: string) => writeFileSync(join(workspace, path), data);
const project = "fusion-release-" + randomBytes(6).toString("hex");
const fixture = "/app/tests/helpers/indexer-stack-fork.mts";
const image = "fusion-disposable-release:local";
const files = [
  "compose.yaml",
  "compose." + profile + ".yaml",
  ...(stage ? ["compose.ingress.yaml"] : []),
  "fixture.yaml",
];
const docker = [
  "--host=unix:///var/run/docker.sock",
  "compose",
  "-p",
  project,
  "--env-file",
  join(workspace, "env/" + profile + "/compose.env"),
];
const args = [...docker, ...files.flatMap((f) => ["-f", join(workspace, f)])];
let restart = false;
function compose(command: string[], timeout = 95_000) {
  const res = spawnSync("docker", [...args, ...command], {
    env: {
      PATH: process.env.PATH,
      APP_ENV: profile,
      ...(restart && { INDEX_GENERATION_ID: "g2", DATABASE_SCHEMA: "ponder_g2" }),
    },
    encoding: "utf8",
    timeout,
  });
  if (res.status !== 0) {
    console.warn(res.stderr.slice(-1100).replace(/[a-f0-9]{64}/g, "[redacted]"));
    throw new Error("Disposable Compose " + command[0] + " failed");
  }
  return res.stdout.trim();
}
function createInputs() {
  prepareBaseAnvil();
  mkdirSync(join(workspace, "env/" + profile), { recursive: true });
  const secret = () => randomBytes(32).toString("hex");
  const roles: Record<string, string> = {
    postgres: secret(),
    migrator: secret(),
    chain_reader: secret(),
    fusion: secret(),
    ponder: secret(),
  };
  const fields: Record<string, string> = {
    POSTGRES_PASSWORD: roles.postgres,
    PONDER_PASSWORD: roles.ponder,
    FUSION_PASSWORD: roles.fusion,
    READER_PASSWORD: roles.chain_reader,
    MIGRATOR_PASSWORD: roles.migrator,
    BACKEND_SERVICE_TOKEN: secret(),
    PONDER_BASE_RPC_URL: "http://127.0.0.1:19565",
    SPLIT_IMAGE: image,
    BASE_ANVIL_PATH: resolve(".demo-local/base-foundry/anvil"),
    DEMO_RPC_POST_WRITE_DELAY_MS: "0",
    ANVIL_COMPUTE_UNITS_PER_SECOND: "5000",
  };
  for (const file of readdirSync("deploy/env/" + profile).filter((x) => x.endsWith(".env.example"))) {
    let text = read("deploy/env/" + profile + "/" + file).replace(/^(\w+)=(.*)$/gm, (line, k: string) =>
      k in fields ? k + "=" + fields[k] : line,
    );
    for (const [user, password] of Object.entries(roles))
      text = text.replace(user + ":@postgres", user + ":" + password + "@postgres");
    save("env/" + profile + "/" + file.slice(0, -8), text);
  }
  save("compose.yaml", read("deploy/compose.yaml"));
  const selected = "compose." + profile + ".yaml";
  save(
    selected,
    read("deploy/" + selected)
      .replace(/source: \/run\/fusion\/stage\//g, "source: " + workspace + "/")
      .replace(/- \/run\/fusion\/stage\/deployment:/g, "- " + workspace + "/deployment:"),
  );
  if (demo) {
    const env =
      read(".env.example") +
      "\n" +
      read("docker/demo.env.example") +
      "\n" +
      Object.entries({
        SPLIT_IMAGE: image,
        BASE_ANVIL_PATH: fields.BASE_ANVIL_PATH,
        DEMO_SERVICE_TOKEN: fields.BACKEND_SERVICE_TOKEN,
        DEMO_POSTGRES_PASSWORD: roles.postgres,
        DEMO_MIGRATOR_PASSWORD: roles.migrator,
        DEMO_PONDER_PASSWORD: roles.ponder,
        DEMO_FUSION_PASSWORD: roles.fusion,
        DEMO_READER_PASSWORD: roles.chain_reader,
        BASE_FORK_UPSTREAM_RPC_URL: "http://127.0.0.1:19565",
        PONDER_BASE_RPC_URL: "http://127.0.0.1:19565",
        DEMO_RPC_POST_WRITE_DELAY_MS: "0",
        ANVIL_COMPUTE_UNITS_PER_SECOND: "5000",
      })
        .map(([key, value]) => key + "=" + value)
        .join("\n") +
      "\n";
    save("env/dev/compose.env", env);
    mkdirSync(join(workspace, "docker"));
    mkdirSync(join(workspace, "deploy/env/dev"), { recursive: true });
    for (const file of readdirSync("deploy/env/dev").filter((x) => x.endsWith(".env.example"))) {
      save("deploy/env/dev/" + file, read("deploy/env/dev/" + file));
    }
    for (const file of [
      "compose.yaml",
      "deploy/compose.yaml",
      "deploy/compose.dev.yaml",
      "docker/demo.env.example",
      "docker/demo-preset.compose.yaml",
    ])
      save(file, read(file));
    const model = execFileSync(
      "docker",
      [...docker, "-f", join(workspace, "compose.yaml"), "--profile", "jobs", "config", "--format", "json"],
      { env: { PATH: process.env.PATH }, encoding: "utf8" },
    );
    const projectConfig = z
      .looseObject({ services: z.record(z.string(), z.looseObject({ ports: z.unknown().optional() })) })
      .parse(JSON.parse(model));
    for (const service of Object.values(projectConfig.services)) delete service.ports;
    save("compose.yaml", JSON.stringify(projectConfig));
    save(selected, "services: {}\n");
  }
  const mount = resolve(import.meta.dirname, "../helpers/indexer-stack-fork.mts") + ":" + fixture + ":ro";
  const extra = [mount];
  if (stage) {
    save("compose.ingress.yaml", read("deploy/compose.ingress.yaml"));
    save("Caddyfile", read("deploy/Caddyfile").replace("admin off", "admin off\n\tlocal_certs"));
    for (const dir of ["service", "approval", "deployment"]) mkdirSync(join(workspace, dir));
    save("service/credential", credentialText({ token: secret() }));
    // Disposable. The host's own file belongs to root and the shared group instead.
    chmodSync(join(workspace, "service"), 0o755);
    chmodSync(join(workspace, "service/credential"), 0o644);
    execFileSync(
      "openssl",
      [
        "req",
        "-newkey",
        "rsa:2048",
        "-x509",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=127.0.0.1",
        "-addext",
        "subjectAltName=IP:127.0.0.1",
        "-addext",
        "basicConstraints=CA:FALSE",
        "-out",
        join(workspace, "ca.pem"),
        "-keyout",
        join(workspace, "tls.key"),
      ],
      { stdio: "ignore" },
    );
    chmodSync(join(workspace, "tls.key"), 0o644);
    extra.push(
      workspace + "/tls.key:/fixture.key:ro",
      workspace + "/ca.pem:/fixture.pem:ro",
      workspace + "/ca.pem:/etc/ssl/certs/ca-certificates.crt:ro",
    );
  }
  // Most daemons allocate a free network automatically. For hosts whose
  // default pools are full, a caller may select a spare private /24.
  const subnet = z
    .string()
    .regex(/^10\.\d{1,3}\.\d{1,3}\.$/)
    .refine((prefix) => z.ipv4().safeParse(prefix + "0").success)
    .optional()
    .parse(process.argv[3]);
  const networks =
    subnet &&
    Object.fromEntries(
      ["wallet", "database", "api", "sql"].map((name, i) => [
        name,
        { ipam: { config: [{ subnet: subnet + 16 * i + "/28" }] } },
      ]),
    );
  const services = {
    anvil: {
      command: ["node", fixture, "boot"],
      volumes: extra,
      healthcheck: { interval: "3s" },
      environment: { FUSION_STACK_FIXTURE: "isolated", ...(stage ? { NODE_EXTRA_CA_CERTS: "/fixture.pem" } : {}) },
    },
    bootstrap: {
      environment: { FUSION_STACK_FIXTURE: "isolated" },
      command: ["node", fixture, "seed"],
      volumes: [mount],
    },
    backend: { healthcheck: { interval: "4s" }, ...(stage && { environment: { FUSION_RELEASE: stageRelease } }) },
    ...(stage && { frontend: { healthcheck: { interval: "4s" }, environment: { FUSION_RELEASE: stageRelease } } }),
    ponder: { healthcheck: { interval: "3s" } },
    postgres: { healthcheck: { interval: "2s" } },
  };
  save("fixture.yaml", JSON.stringify({ networks, services }));
  // Remove every host port in the temporary project.
  for (const file of [selected, ...(stage ? ["compose.ingress.yaml"] : [])]) {
    save(file, read(join(workspace, file)).replace(/^    ports:\n(?:      - .*\n)+/gm, ""));
  }
}
function job(name: string) {
  console.log("Run", name);
  compose(["run", "--rm", "--no-deps", "--pull", "never", "-T", name], 160000);
}
function up(...names: string[]) {
  console.log("Start", ...names);
  compose(["up", "--no-build", "--no-deps", "--pull", "never", "-d", "--wait", "--wait-timeout", "76", ...names]);
}
const exec = (name: string, script: string) => compose(["exec", "-T", name, "node", "-e", script]);
async function evidence() {
  for (let attempt = 0; attempt < 10; attempt++) {
    const body = exec(
      "backend",
      `require('node:http').get({socketPath:'/run/fusion/${profile}/health/api.sock',path:'/api/v1/health'},r=>r.pipe(process.stdout))`,
    );
    const status = healthy.safeParse(JSON.parse(body));
    if (status.success) {
      console.log("Verified", demo ? "demo" : profile, status.data.capabilities, status.data.coverage.base.value);
      return status.data;
    }
    await delay(1000);
  }
  assert.fail("No active verifier or incomplete stream");
}
async function checkIngress() {
  await delay(2500);
  const ca = compose(["exec", "-T", "caddy", "cat", "/data/caddy/pki/authorities/local/root.crt"]);
  console.log(compose(["exec", "-T", "anvil", "node", fixture, "ingress", ca]));
}

let created = false;
try {
  createInputs();
  const model = rendered.parse(JSON.parse(compose(["--profile", "jobs", "config", "--format", "json"])));
  assert.equal(model.name, project);
  for (const entry of [...Object.values(model.volumes), ...Object.values(model.networks)])
    assert.ok(!entry.external && entry.name.startsWith(project + "_"));
  for (const service of Object.values(model.services)) {
    for (const v of service.volumes ?? [])
      if (v.type === "bind")
        assert.ok(
          v.source?.startsWith(workspace + "/") ||
            v.source === resolve(".demo-local/base-foundry/anvil") ||
            v.source === resolve(import.meta.dirname, "../helpers/indexer-stack-fork.mts") ||
            v.source === "/etc/ssl/certs/ca-certificates.crt",
        );
  }
  console.log(project, demo ? "demo" : profile);
  created = true;
  job("permissions");
  up("postgres");
  job("db-bootstrap");
  job("migrate");
  up("anvil");
  job("bootstrap");
  job("provision");
  up("ponder");
  job("publish");
  up("reader");
  up("backend");
  up("frontend");
  if (stage) up("caddy");
  console.log(
    exec(
      "backend",
      `fetch("http://127.0.0.1:3001/api/v1/runtime").then(r=>{console.log("Unauthorized API",r.status);if(r.status!==401) process.exitCode=1})`,
    ),
  );
  const wallet = `fetch("http://wallet:8546",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({id:1,jsonrpc:"2.0",method:"eth_chainId",params:[]})}).then(async r=>{const v=await r.json();console.log("Wallet",r.status,v);if(v.result!=="0x7a69")process.exitCode=1})`;
  console.log(exec("anvil", wallet));
  if (stage) {
    await checkIngress();
  } else {
    console.log(
      exec(
        "frontend",
        `fetch("http://web:3000/api/config").then(async r=>{const v=await r.json(); console.log("Frontend",r.status,v.configured,v.localWalletRpc);if(!v.configured) process.exitCode=1})`,
      ),
    );
  }
  const first = await evidence();
  if (stage) {
    // Recreate the node namespace with its pruned state file. The base source
    // also shuts down, so recovery has to match the independently saved pin.
    console.log("Restarting the isolated staging profile");
    compose(["stop", "caddy", "frontend", "backend"]);
    compose(["stop", "reader", "ponder"]);
    compose(["stop", "anvil"]);
    restart = true;
    up("anvil");
    job("provision");
    up("ponder");
    job("publish");
    up("reader");
    up("backend");
    const second = await evidence();
    assert.equal(first.indexGeneration, "g1");
    assert.equal(second.indexGeneration, "g2");
    assert.equal(second.generation, first.generation);
    assert.deepEqual(second.coverage, first.coverage);
    console.log(exec("anvil", wallet));
    up("frontend");
    up("caddy");
    await checkIngress();
  }
} catch (cause) {
  if (created)
    try {
      console.log(
        compose(["logs", "--no-color", "--tail", "15"])
          .slice(-5200)
          .replace(/[a-f0-9]{64}/g, "[redacted]")
          .replace(/postgres(ql)?:\/\/\S+/g, "[connection]"),
      );
    } catch {
      console.warn("No service logs");
    }
  throw cause;
} finally {
  if (created) compose(["down", "--volumes", "--timeout", "12"], 65000);
  rmSync(workspace, { recursive: true, force: true });
}
