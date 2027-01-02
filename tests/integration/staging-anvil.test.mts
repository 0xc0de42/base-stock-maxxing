import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { err, ok } from "../../packages/catalog-contracts/src/result.js";
import { ORIGINS, RELEASE, appConfiguration, fixture, inspected, issuedRelease, observations, settingsAnswers } from "../ci/staging-fixture.mjs";
import { parseUpstream, renderAnvilEnv } from "../../scripts/deploy/staging-anvil-env.mjs";
import { backupDirectory, restartDirectory, type RestartReason } from "../../scripts/deploy/staging-anvil-policy.mjs";
import { SOURCE_FILES, restartAnvil, type RestartRequest } from "../../scripts/deploy/staging-anvil.mjs";
import { deployComposeFiles, type Host } from "../../scripts/deploy/staging-host.mjs";
import { COMPOSE_PROJECT, HOST_ROOT, INGRESS_IMAGE, volume, type Container } from "../../scripts/deploy/staging-policy.mjs";

/** Synthetic key: shaped like an Alchemy key, never a real one. */
const KEY = "restartSentinel0123456789";
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

function request(reason: RestartReason = "upstream"): RestartRequest {
  const upstream = parseUpstream(`https://base-mainnet.g.alchemy.com/v2/${KEY}`);
  if (upstream.kind === "error") throw new Error("fixture upstream");
  const env = renderAnvilEnv(readFileSync("deploy/env/stage/anvil.env.example", "utf8"), upstream.value);
  if (env.kind === "error") throw new Error("fixture env");
  const sources = Object.fromEntries(SOURCE_FILES.map(file => [file, readFileSync("deploy/" + file, "utf8")]));
  return { context: { reason, sha: "4".repeat(40), transaction: "77-1", sshConfig: "/runner/tmp/ssh_config" }, origins: ORIGINS,
    env: env.value, upstreamDisplay: upstream.value.display, sources: sources as RestartRequest["sources"] };
}

type Overrides = Partial<Record<string, (body: string) => ReturnType<Host> | undefined>>;
type Command = { operation: string; body: string; input?: string };
/** Exercise the real command renderer without connecting to a remote host or using any operator settings. */
type Scenario = "serving" | "stopped" | "detached" | "cutover";
const ANVIL = "a".repeat(64);
const EXIT_LOGS = `Starting local chain 31337 from Base block 1; RPC port 8545.\nError: fork https://base-mainnet.g.alchemy.com/v2/${KEY} timed out\n` +
  `retrying ${KEY}\nKilled\n`;

function fakeHost(t: test.TestContext, overrides: Overrides = {}, scenario: Scenario = "serving") {
  const plan = fixture();
  const directory = restartDirectory({ sha: "4".repeat(40), transaction: "77-1" });
  const commands: Command[] = [];
  const output: string[] = [];
  let phase = "absent", stage: "old" | "anvil" | "all" | "reattached" = "old", credential = RELEASE;
  const { anvil, backend, frontend, reader, ponder, postgres, ingress } = plan.before.containers;
  const oldContainers = scenario === "cutover" ? [postgres]
    : [scenario === "stopped" ? { ...anvil, running: false, health: "unhealthy" } : anvil, backend, frontend, reader, ponder, postgres, ingress];
  const files = deployComposeFiles(directory);
  const fresh = (container: Container, id: string): Container => ({ ...container, id: id.repeat(64), configFiles: files,
    startedAt: "2026-12-22T00:00:00.000000000Z",
    networkMode: ["reader", "ponder"].includes(container.service) ? "container:" + "1".repeat(64) : container.networkMode });
  const newAnvil = fresh(anvil, "1");
  const newContainers = (): Container[] => stage === "anvil" ? [newAnvil, postgres] : stage === "reattached"
    ? [anvil, backend, frontend, { ...reader, id: "2".repeat(64) }, { ...ponder, id: "3".repeat(64) }, ingress, postgres]
    : [newAnvil, fresh(backend, "2"), fresh(frontend, "6"), fresh(reader, "3"), fresh(ponder, "4"), fresh(ingress, "5"), postgres];
  const status = () => observations({ ...plan.before, indexGeneration: stage === "old" || stage === "reattached" || scenario === "cutover"
    ? "g1" : "g" + sha256("77-1").slice(0, 16) });
  const accounts = Array.from({ length: 20 }, (_, index) => ({ address: "0x" + (index + 1).toString(16).padStart(40, "0"),
    eth: "0xde0b6b3a7640000", usdc: "0x" + (10_000_000).toString(16).padStart(64, "0") }));
  const state = () => JSON.stringify({ chainId: "0x7a69", head: plan.before.head, pinHash: plan.before.runtime.pin.blockHash,
    checkpointHash: plan.before.head.hash, factoryCodeSha256: "6".repeat(64), factoryCodeSize: 100, accounts });
  const host: Host = async (body, operation, input) => {
    commands.push({ operation, body, input });
    const syntax = spawnSync("bash", ["-n"], { input: "set -euo pipefail\n" + body, encoding: "utf8", timeout: 5000 });
    assert.equal(syntax.status, 0, `Invalid shell syntax in ${operation}`);
    for (const match of body.matchAll(/printf '%s\\n' '([a-z-]+)' > '[^']*\/phase'/g)) phase = match[1] ?? phase;
    const custom = overrides[operation]?.(body);
    if (custom) return await custom;
    const setting = settingsAnswers(credential)[operation];
    if (setting !== undefined) return ok(setting);
    switch (operation) {
      case "host-identity": return ok(`${plan.before.current}\n${"a".repeat(64)}\n${"b".repeat(64)}\n`);
      case "inspect-containers": return ok((stage === "old" ? oldContainers : newContainers()).map(inspected).join("\n"));
      case "running-anvil-binary": return ok("a".repeat(64));
      case "cutover-checkpoint": return ok(JSON.stringify({ sourceSha: plan.sourceSha, current: plan.before.current, image: plan.image,
        binarySha256: "a".repeat(64), runtime: plan.before.runtime, indexGeneration: "g1", state: JSON.parse(state()) }));
      case "cutover-image": return ok(backend.imageId);
      case "deployment-runtime": return ok(JSON.stringify(status().runtime));
      case "deployment-health": return ok(JSON.stringify(status().health));
      case "chain-proof": return ok(JSON.stringify(status().chain));
      case "anvil-state": return ok(state());
      case "backup-space": return ok(`${1024 ** 3} ${10 * 1024 ** 3}\n`);
      case "stop-anvil": return ok("false 0 false\n");
      case "install-anvil-env": return ok(sha256(input ?? "") + "\n");
      case "start-anvil": stage = "anvil"; return ok("");
      case "start-ingress": stage = "all"; return ok("");
      case "restart-phase": return ok(phase + "\n");
      case "anvil-exit-state": return ok(JSON.stringify({ status: "exited", running: false, exitCode: 137, oomKilled: true, error: "",
        startedAt: anvil.startedAt, finishedAt: "2026-12-23T03:04:05.123456789Z", restartCount: 0, binarySources: ["/opt/base-stock/bin/anvil", null] }) + "\n");
      case "anvil-exit-logs": return ok(EXIT_LOGS);
      // A day before the stopped Anvil last started.
      case "stopped-anvil-binary": return ok(String(Math.floor(Date.parse(anvil.startedAt) / 1000) - 86_400) + "\n");
      case "reattach-identity": return ok(plan.before.current + "\n");
      case "dependent-namespaces": {
        const ids = [...body.matchAll(/'([a-f0-9]{64})'/g)].map(match => match[1]);
        return ok(ids.map(id => `${id} net:[${id === ANVIL || stage === "reattached" ? "4026532001" : "4026531840"}]`).join("\n") + "\n");
      }
      case "reattach-dependents": stage = "reattached"; return ok("");
      case "start-applications": credential = issuedRelease(body) ?? ""; return ok("");
      case "arm-boot-unit": return ok("ready\n");
      case "begin-restart": case "upload-compose": case "prepare-restart": case "quiesce-runtime": case "backup-anvil-state":
      case "commit-restart": case "resume-previous-runtime": case "retire-restart": case "mark-restart-failed":
      case "confirm-anvil-stopped": case "leave-runtime-stopped": case "begin-reattach": case "commit-reattach": return ok("");
      default: return err({ code: "UNEXPECTED_TEST_OPERATION", operation });
    }
  };
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === ORIGINS.app + "/api/config") return Response.json(appConfiguration);
    assert.equal(url, ORIGINS.wallet);
    const body: unknown = JSON.parse(String(init?.body));
    assert.ok(body && typeof body === "object" && "method" in body);
    return Response.json({ jsonrpc: "2.0", id: 1, result: body.method === "eth_chainId" ? "0x7a69" : plan.before.head });
  });
  t.mock.method(console, "log", (line: string) => { output.push(line); });
  const body = (operation: string) => commands.find(command => command.operation === operation)?.body ?? "";
  return { host, commands, output, body, directory, phase: () => phase, operations: () => commands.map(command => command.operation) };
}

test("manual compaction keeps the same image and verifies the stopped snapshot before publication", async t => {
  const run = request("compact");
  const fake = fakeHost(t, {
    "host-identity": async () => ok([fixture().before.current, "a".repeat(64), sha256(run.env.secretContents)].join("\n")),
    "verify-compaction": async () => ok(JSON.stringify({ check: "chain-state", status: "trimmed",
      transactions: 1579, before: 8905378794, after: 30538018 })),
  });
  assert.deepEqual(await restartAnvil(fake.host, run), ok(undefined));
  const order = fake.operations();
  assert.ok(order.indexOf("backup-anvil-state") < order.indexOf("verify-compaction"));
  assert.ok(order.indexOf("verify-compaction") < order.indexOf("start-applications"));
  assert.ok(fake.output.some(line => line.includes('"transactions":1579')));
  assert.ok(!fake.output.join("").includes(KEY));
});

test("invalid compaction evidence cannot reopen ingress", async t => {
  const run = request("compact");
  const fake = fakeHost(t, {
    "host-identity": async () => ok([fixture().before.current, "a".repeat(64), sha256(run.env.secretContents)].join("\n")),
    "verify-compaction": async () => ok(JSON.stringify({ check: "chain-state", status: "trimmed",
      transactions: 1, before: 900, after: 901 })),
  });
  assert.deepEqual(await restartAnvil(fake.host, run), err({ code: "COMPACTION_EVIDENCE_INVALID" }));
  assert.ok(!fake.operations().includes("start-ingress"));
  assert.equal(fake.phase(), "failed");
});

test("manual restart closes ingress, verifies the chain, rebuilds in a fresh generation and opens HTTPS last", async t => {
  const fake = fakeHost(t);
  const result = await restartAnvil(fake.host, request());
  assert.deepEqual(result, ok(undefined));
  assert.equal(fake.phase(), "committed");
  const operations = fake.operations();
  const order = ["begin-restart", "prepare-restart", "quiesce-runtime", "stop-anvil", "backup-anvil-state", "install-anvil-env",
    "start-anvil", "start-applications", "start-ingress", "commit-restart"];
  assert.deepEqual(operations.filter(operation => order.includes(operation)), order);
  assert.ok(operations.indexOf("backup-space") < operations.indexOf("begin-restart"));
  const quiesce = fake.body("quiesce-runtime");
  const stops = [...quiesce.matchAll(/docker stop --time (\d+) '([a-f0-9]{64})'/g)].map(match => [match[1], match[2][0]]);
  assert.deepEqual(stops, [["30", "d"], ["90", "9"], ["90", "b"], ["90", "e"], ["90", "c"]]);
  assert.match(fake.body("stop-anvil"), /docker stop --time 120 'a{64}'/);
  assert.match(fake.body("backup-anvil-state"), /chain\.tar[\s\S]*cache\.tar[\s\S]*pg_dumpall[\s\S]*postgres\.sql[\s\S]*sha256sum -c SHA256SUMS/);
  assert.ok(fake.body("install-anvil-env").includes("g" + sha256("77-1").slice(0, 16)));
  const anvil = fake.body("start-anvil");
  for (const id of ["b", "c", "d", "e", "9"].map(digit => digit.repeat(64))) {
    assert.ok(anvil.includes(`docker rm '${id}'`));
    assert.ok(anvil.indexOf(`docker rm '${id}'`) < anvil.indexOf(" up -d "));
  }
  assert.match(anvil, /--no-deps -T permissions[\s\S]*--no-deps -T migrate[\s\S]*--wait --wait-timeout 600 anvil\n/);
  assert.doesNotMatch(anvil, /up -d[^\n]*(?:backend|frontend|reader|ponder|caddy)\n/);
  assert.match(fake.body("start-applications"),
    /--no-deps -T provision[\s\S]* ponder\n[\s\S]*--no-deps -T publish\n[\s\S]* reader\n[\s\S]*openssl rand -hex 32[\s\S]* backend\n[\s\S]* frontend\n/);
  assert.equal(issuedRelease(fake.body("start-applications")), "4".repeat(40) + "-anvil-77-1");
  assert.ok(operations.lastIndexOf("anvil-state") < operations.indexOf("start-applications"));
  assert.ok(operations.indexOf("chain-proof", operations.indexOf("start-applications")) < operations.indexOf("start-ingress"));
  for (const command of fake.commands) assert.doesNotMatch(command.body, / down\b|volume rm|bootstrap|populate|docker build/, command.operation);
  const uploads = fake.commands.filter(command => command.operation === "upload-compose");
  assert.equal(uploads.length, 5);
  assert.equal(uploads.find(command => command.body.includes("/deploy/Caddyfile"))?.input, readFileSync("deploy/Caddyfile", "utf8"));
  const override: unknown = JSON.parse(uploads.find(command => command.body.includes("release.override.json"))?.input ?? "null");
  const app = { image: "sha256:" + "f".repeat(64), pull_policy: "never", environment: { ENV: "STAGING", APP_ENV: "stage" } };
  const service = { ...app, environment: { ...app.environment, FUSION_RELEASE: "4".repeat(40) + "-anvil-77-1" } };
  assert.deepEqual(override && typeof override === "object" && "services" in override ? override.services : null, {
    anvil: { image: app.image, pull_policy: "never" }, backend: service, frontend: service, reader: app, ponder: app, caddy: { pull_policy: "never" } });
  assert.match(fake.body("prepare-restart"), new RegExp(`docker pull '${INGRESS_IMAGE}'`));
  assert.match(fake.body("prepare-restart"), new RegExp(`docker create --pull never '${app.image}'[\\s\\S]*'${fake.directory}/host'/runtime\\.mjs`));
  // systemd takes over the shutdown only after the restart is committed and its lease is gone.
  assert.equal(operations.at(-1), "arm-boot-unit");
  assert.match(fake.body("commit-restart"), new RegExp(`ln -s '${fake.directory}' '/opt/base-stock/current\\.next-77-1'`));
});

test("a boot unit that cannot take over leaves the restart committed and tells the operator what to do", async t => {
  for (const [scenario, reason] of [["serving", "upstream"], ["detached", "recover"]] as const) {
    const fake = fakeHost(t, { "arm-boot-unit": () => Promise.resolve(ok("disabled\n")) }, scenario);
    assert.deepEqual(await restartAnvil(fake.host, request(reason)), ok(undefined));
    assert.equal(fake.phase(), "committed");
    assert.equal(fake.operations().at(-1), "arm-boot-unit", "nothing is resumed, restored or marked as failed afterwards");
    assert.equal(fake.output.filter(line => /^::warning title=Boot unit needs an operator \(disabled\)::.*systemctl enable --now/.test(line)).length, 1);
  }
});

test("the restart backup sizes and seals matching identity and operations data without live sockets", async t => {
  const fake = fakeHost(t), restart = request();
  assert.deepEqual(await restartAnvil(fake.host, restart), ok(undefined));

  // Run the rendered Bash against disposable mountpoints. Only Docker is simulated.
  const root = mkdtempSync(join(tmpdir(), "anvil-backup-"));
  const listener = createServer();
  t.after(() => { listener.close(); rmSync(root, { recursive: true, force: true }); });
  const local = (value: string) => value.replaceAll(HOST_ROOT, root);
  const run = (operation: "backup-space" | "backup-anvil-state") => spawnSync("bash", ["-c", `
    set -euo pipefail
    umask 077
    docker() {
      case "$1 $2" in
        "volume inspect") echo "$PWD/$5" ;;
        "exec --user") test "$5" = pg_dumpall && echo "-- test dump" ;;
        *) return 1 ;;
      esac
    }
    ${local(fake.body(operation))}
  `], { cwd: root, env: { PATH: "/usr/bin:/bin" }, encoding: "utf8", timeout: 5000 });
  const backup = local(backupDirectory(restart.context)), phase = join(local(fake.directory), "phase");
  const chain = join(root, volume("chain")), identity = join(root, volume("identity")), operations = join(root, volume("operations"));
  for (const directory of [backup, local(fake.directory), join(root, "env/stage"), join(chain, "chain"), join(root, volume("cache")),
    join(root, volume("postgres_data")), join(identity, "nested")]) mkdirSync(directory, { recursive: true });
  writeFileSync(join(root, "deployment.active"), restart.context.transaction);
  for (const file of ["anvil.env", "compose.env"]) writeFileSync(join(root, "env/stage", file), "fixture");
  for (const file of ["chain/state.json", "chain/mnemonic", "fork.json", "indexed.json"]) writeFileSync(join(chain, file), "fixture");

  // du can print a partial total even when one mount is missing.
  assert.notEqual(run("backup-space").status, 0);
  mkdirSync(operations);
  listener.listen(join(operations, "fork.sock"));
  await once(listener, "listening");
  const identityFile = "nested/name with space.json", receipt = "unresolved-registration.json";
  writeFileSync(join(identity, identityFile), "");
  writeFileSync(join(operations, receipt), "", { mode: 0o600 });
  const required = () => {
    const measured = run("backup-space");
    assert.equal(measured.status, 0, measured.stderr);
    return Number(measured.stdout.split(" ")[0]);
  };
  const before = required(), document = '{"name":"example"}', pending = '{"hash":"interrupted';
  writeFileSync(join(identity, identityFile), document);
  writeFileSync(join(operations, receipt), pending);
  assert.equal(required() - before, Buffer.byteLength(document + pending));

  const archived = run("backup-anvil-state");
  assert.equal(archived.status, 0, archived.stderr);
  assert.equal(archived.stderr, "");
  assert.equal(readFileSync(phase, "utf8").trim(), "backed-up");
  const checked = execFileSync("sha256sum", ["-c", "SHA256SUMS"], { cwd: backup, encoding: "utf8", env: { LC_ALL: "C" } });
  for (const file of ["anvil.env", "compose.env", "chain.tar", "cache.tar", "identity.tar", "operations.tar", "postgres.sql"]) {
    assert.ok(checked.includes(file + ": OK"));
    assert.equal(statSync(join(backup, file)).mode & 0o777, 0o600);
  }
  for (const key of ["identity", "operations"]) {
    mkdirSync(join(backup, key));
    execFileSync("tar", ["-xf", key + ".tar", "-C", key], { cwd: backup });
  }
  assert.equal(readFileSync(join(backup, "identity", identityFile), "utf8"), document);
  const restored = join(backup, "operations", receipt);
  assert.equal(readFileSync(restored, "utf8"), pending);
  assert.equal(statSync(restored).mode & 0o777, 0o600);
  assert.ok(statSync(join(operations, "fork.sock")).isSocket());
  assert.equal(existsSync(join(backup, "operations", "fork.sock")), false);
});

test("the first transition accepts only an offline topology, checked archive, matching image and independently verified checkpoint", async t => {
  const fake = fakeHost(t, {}, "cutover");
  assert.deepEqual(await restartAnvil(fake.host, request("cutover")), ok(undefined));
  assert.equal(fake.phase(), "committed");
  assert.match(fake.body("cutover-checkpoint"), /sha256sum checkpoint.json legacy.tar[\s\S]*tar -tf legacy.tar deploy\/Caddyfile/);
  assert.match(fake.body("cutover-image"), /org\.opencontainers\.image\.revision/);
  assert.match(fake.body("start-anvil"), /docker container ls -aq --no-trunc[\s\S]*'f{64}'/);
  assert.match(fake.body("install-anvil-env"), /grep -Fx 'INDEX_GENERATION_ID=g1'/);
  assert.equal(fake.operations().includes("stop-anvil"), false);
  assert.ok(fake.operations().indexOf("anvil-state") < fake.operations().indexOf("start-applications"));
  assert.ok(fake.operations().indexOf("chain-proof") < fake.operations().indexOf("start-ingress"));
});

test("automatic topology discovery cannot activate first cutover against a serving fork", async t => {
  const fake = fakeHost(t);
  assert.deepEqual(await restartAnvil(fake.host, request("cutover")), err({ code: "OFFLINE_CUTOVER_REQUIRED" }));
  assert.equal(fake.operations().includes("begin-restart"), false);
});

test("a missing cutover checkpoint or revision mismatch prevents all writes", async t => {
  for (const failure of ["cutover-checkpoint", "cutover-image"]) {
    const fake = fakeHost(t, { [failure]: () => Promise.resolve(ok("{}")) }, "cutover");
    assert.equal((await restartAnvil(fake.host, request("cutover"))).kind, "error");
    assert.equal(fake.operations().includes("begin-restart"), false);
  }
});

test("failed publication during cutover closes ingress and keeps the lease for a matched restore", async t => {
  const fake = fakeHost(t, { "start-applications": () => Promise.resolve(err({ code: "PUBLISH_FAILED" })) }, "cutover");
  assert.deepEqual(await restartAnvil(fake.host, request("cutover")), err({ code: "PUBLISH_FAILED" }));
  assert.match(fake.body("mark-restart-failed"), /stop --timeout 30 caddy/);
  assert.doesNotMatch(fake.body("mark-restart-failed"), /rm -f/);
  assert.equal(fake.operations().includes("start-ingress"), false);
  assert.equal(fake.operations().includes("commit-restart"), false);
});

test("the archive key reaches the host only on stdin and never appears in commands or logs", async t => {
  const fake = fakeHost(t);
  assert.equal((await restartAnvil(fake.host, request())).kind, "ok");
  for (const command of fake.commands) assert.doesNotMatch(command.body, new RegExp(KEY), command.operation);
  const carriers = fake.commands.filter(command => command.input?.includes(KEY)).map(command => command.operation);
  assert.deepEqual(carriers, ["install-anvil-env"]);
  assert.match(fake.body("install-anvil-env"), /cat > '\/opt\/base-stock\/env\/stage\/anvil\.env\.next'/);
  assert.ok(fake.output.length > 0);
  for (const line of fake.output) assert.doesNotMatch(line, new RegExp(KEY));
  assert.ok(fake.output.some(line => line.includes("https://base-mainnet.g.alchemy.com/v2/<redacted>")));
});

test("a failed stop or env installation keeps ingress closed for recovery after the node stopped", async t => {
  for (const [operation, output, code] of [
    ["stop-anvil", "false 137 false", "ANVIL_STOP_NOT_GRACEFUL"],
    ["install-anvil-env", "0".repeat(64), "ANVIL_ENV_INSTALL_MISMATCH"],
  ]) {
    const fake = fakeHost(t, { [operation]: () => Promise.resolve(ok(output)) });
    assert.deepEqual(await restartAnvil(fake.host, request()), err({ code }));
    assert.equal(fake.phase(), "failed");
    assert.equal(fake.operations().includes("resume-previous-runtime"), false);
    assert.equal(fake.operations().includes("commit-restart"), false);
  }
});

test("a regressed fork after restart is never committed and leaves the lease for an operator", async t => {
  let started = false;
  const fake = fakeHost(t, {
    "start-anvil": () => { started = true; return undefined; },
    "anvil-state": () => started ? Promise.resolve(ok(JSON.stringify({ chainId: "0x7a69", head: { number: "0x2", hash: "0x" + "7".repeat(64) },
      pinHash: fixture().before.runtime.pin.blockHash, checkpointHash: "0x" + "8".repeat(64), factoryCodeSha256: "6".repeat(64), factoryCodeSize: 100,
      accounts: Array.from({ length: 20 }, (_, index) => ({ address: "0x" + (index + 1).toString(16).padStart(40, "0"),
        eth: "0xde0b6b3a7640000", usdc: "0x" + (10_000_000).toString(16).padStart(64, "0") })) }))) : undefined,
  });
  const result = await restartAnvil(fake.host, request());
  assert.deepEqual(result, err({ code: "FORK_HEAD_REGRESSED" }));
  assert.equal(fake.phase(), "failed");
  assert.equal(fake.operations().includes("start-applications"), false);
  assert.equal(fake.operations().includes("commit-restart"), false);
  assert.doesNotMatch(fake.body("mark-restart-failed"), /rm -f/);
  assert.ok(fake.output.some(line => line.includes("manual-recovery-required")));
});

test("an unreviewed container or a reason that explains nothing stops the restart before any host mutation", async t => {
  const plan = fixture();
  const sidecar = JSON.stringify({ ...plan.before.containers.reader, id: "8".repeat(64), service: "sidecar", imageRef: "busybox",
    project: COMPOSE_PROJECT, configFiles: "", ports: [], mounts: [] });
  const fake = fakeHost(t);
  const host: Host = async (body, operation, input, timeout) => {
    const result = await fake.host(body, operation, input, timeout);
    return operation === "inspect-containers" && result.kind === "ok" ? ok(result.value + "\n" + sidecar) : result;
  };
  assert.deepEqual(await restartAnvil(host, request()), err({ code: "UNREVIEWED_STAGING_CONTAINER" }));
  const config = fakeHost(t);
  assert.deepEqual(await restartAnvil(config.host, request("version")), err({ code: "RESTART_REASON_NOT_APPLICABLE" }));
  for (const operations of [fake.operations(), config.operations()])
    assert.deepEqual(operations.filter(operation => !["host-identity", "inspect-containers", "running-anvil-binary", "frontend-bindings",
      "api-bindings", "ingress-bindings", "deployment-runtime", "deployment-health", "chain-proof", "anvil-state", "backup-space"].includes(operation)), []);
});

const READ_ONLY = ["host-identity", "inspect-containers", "running-anvil-binary", "frontend-bindings", "api-bindings", "private-api", "ingress-bindings",
  "deployment-runtime", "deployment-health", "chain-proof", "anvil-state", "backup-space", "anvil-exit-state", "anvil-exit-logs", "stopped-anvil-binary", "reattach-identity", "dependent-namespaces"];
const anvilLifecycle = new RegExp(`docker (?:stop|start|restart|kill|rm|update)[^\\n]*'${ANVIL}'|up -d[^\\n]* anvil\\n`);
const evidence = (output: string[]) => output.map(line => JSON.parse(line) as Record<string, unknown>).find(line => line.step === "anvil-exit");

test("recover from an OOM-killed Anvil records sanitized exit evidence first, then restarts it without stopping it", async t => {
  const fake = fakeHost(t, {}, "stopped");
  const result = await restartAnvil(fake.host, request("recover"));
  assert.deepEqual(result, ok(undefined));
  assert.equal(fake.phase(), "committed");
  const operations = fake.operations();
  // The evidence is read right after the container list, before any other check or mutation.
  assert.deepEqual(operations.slice(0, 3), ["inspect-containers", "anvil-exit-state", "anvil-exit-logs"]);
  const recorded = evidence(fake.output);
  assert.ok(recorded, fake.output.join("\n"));
  assert.deepEqual({ ...recorded, logs: undefined }, { check: "staging-anvil-restart", step: "anvil-exit", status: "recorded", anvil: ANVIL,
    containerStatus: "exited", exitCode: 137, oomKilled: true, startedAt: fixture().before.containers.anvil.startedAt,
    finishedAt: "2026-12-23T03:04:05.123456789Z", restartCount: 0, error: "", logs: undefined });
  assert.deepEqual(recorded.logs, ["Starting local chain 31337 from Base block 1; RPC port 8545.", "Error: fork [REDACTED] timed out",
    "retrying [REDACTED]", "Killed"]);
  for (const line of fake.output) assert.doesNotMatch(line, new RegExp(KEY + "|alchemy\\.com/v2/[^<]"));
  assert.match(fake.body("anvil-exit-logs"), /docker logs --tail 200 'a{64}' 2>&1 \| sed -E/);
  const order = ["begin-restart", "prepare-restart", "quiesce-runtime", "confirm-anvil-stopped", "backup-anvil-state", "install-anvil-env",
    "start-anvil", "start-applications", "start-ingress", "commit-restart"];
  assert.deepEqual(operations.filter(operation => order.includes(operation) || operation === "stop-anvil"), order);
  // The stopped Anvil is never stopped, probed or hashed through docker exec; its binary age is read on the host.
  assert.equal(operations.includes("running-anvil-binary"), false);
  assert.ok(operations.indexOf("stopped-anvil-binary") < operations.indexOf("begin-restart"));
  assert.ok(operations.indexOf("anvil-state") > operations.indexOf("start-applications"));
  assert.ok(operations.indexOf("anvil-state") < operations.indexOf("start-ingress"));
  assert.doesNotMatch(fake.body("quiesce-runtime"), new RegExp(ANVIL));
  assert.match(fake.body("quiesce-runtime"), /--time 30 'd{64}'[\s\S]*--time 90 '9{64}'[\s\S]*--time 90 'b{64}'[\s\S]*--time 90 'e{64}'[\s\S]*--time 90 'c{64}'/);
  assert.match(fake.body("confirm-anvil-stopped"), new RegExp(`\\{\\{\\.State\\.Running\\}\\}' '${ANVIL}'\\)" = false`));
  const anvil = fake.body("start-anvil");
  for (const id of ["b", "c", "d"].map(digit => digit.repeat(64))) assert.ok(anvil.indexOf(`docker rm '${id}'`) < anvil.indexOf(" up -d "), anvil);
  assert.doesNotMatch(anvil, new RegExp(`docker rm '${ANVIL}'`));
  assert.match(anvil, /--force-recreate --wait --wait-timeout 600 anvil\n/);
  const applications = fake.body("start-applications");
  assert.ok(applications.search(/up -d [^\n]* ponder\n/) < applications.search(/up -d [^\n]* backend\n/));
  assert.doesNotMatch(applications, /up -d [^\n]* (?:anvil|caddy)\n/);
  assert.match(fake.body("start-ingress"), /up -d [^\n]* caddy\n/);
  assert.doesNotMatch(fake.body("start-ingress"), /up -d [^\n]* (?:anvil|backend|reader|ponder)\n/);
  assert.match(fake.body("begin-restart"), /printf '%s\\n' 'recover' > '[^']*\/reason'/);
  for (const command of fake.commands) assert.doesNotMatch(command.body, / down\b|volume rm|bootstrap|populate|docker build|docker stop[^\n]*'a{64}'/, command.operation);
});

test("recover from a crashed Anvil whose binary was replaced after its start is refused after the evidence, before any mutation", async t => {
  const fake = fakeHost(t, {
    "anvil-exit-state": () => Promise.resolve(ok(JSON.stringify({ status: "exited", running: false, exitCode: 1, oomKilled: false, error: "",
      startedAt: "2026-12-21T00:00:00.000000000Z", finishedAt: "2026-12-23T03:04:05Z", restartCount: 0, binarySources: ["/opt/base-stock/bin/anvil", null] }))),
    "stopped-anvil-binary": () => Promise.resolve(ok(String(Math.floor(Date.parse("2026-12-22T00:00:00Z") / 1000)))),
  }, "stopped");
  assert.deepEqual(await restartAnvil(fake.host, request("recover")), err({ code: "UNREVIEWED_ANVIL_VERSION_CHANGE" }));
  const recorded = evidence(fake.output);
  assert.equal(recorded?.exitCode, 1);
  assert.equal(recorded?.oomKilled, false);
  assert.deepEqual(fake.operations().filter(operation => !READ_ONLY.includes(operation)), []);
});

test("a recover restart that fails before new containers exist leaves the runtime stopped and restores anvil.env", async t => {
  const fake = fakeHost(t, { "install-anvil-env": () => Promise.resolve(ok("0".repeat(64) + "\n")) }, "stopped");
  assert.deepEqual(await restartAnvil(fake.host, request("recover")), err({ code: "ANVIL_ENV_INSTALL_MISMATCH" }));
  const left = fake.body("leave-runtime-stopped");
  assert.match(left, /cp -p '\/opt\/base-stock\/backups\/anvil-77-1\/anvil\.env'/);
  assert.match(left, /rm -f '\/opt\/base-stock\/deployment\.active'/);
  assert.doesNotMatch(left, /docker start/);
  assert.equal(fake.operations().includes("resume-previous-runtime"), false);
  assert.equal(fake.phase(), "restored");
});

test("recover re-attaches detached dependents from the current release and never stops, starts or recreates Anvil", async t => {
  const fake = fakeHost(t, {}, "detached");
  assert.deepEqual(await restartAnvil(fake.host, request("recover")), ok(undefined));
  assert.equal(fake.phase(), "committed");
  const operations = fake.operations();
  const order = ["begin-reattach", "reattach-dependents", "commit-reattach", "arm-boot-unit"];
  assert.deepEqual(operations.filter(operation => !READ_ONLY.includes(operation)), order);
  assert.ok(operations.indexOf("dependent-namespaces") < operations.indexOf("begin-reattach"));
  assert.ok(operations.lastIndexOf("dependent-namespaces") > operations.indexOf("reattach-dependents"));
  for (const command of fake.commands) assert.doesNotMatch(command.body, anvilLifecycle, command.operation);
  for (const command of fake.commands) assert.doesNotMatch(command.body, /docker (?:stop|rm|start|restart|kill)\b| down\b|anvil\.env/, command.operation);
  assert.match(fake.body("dependent-namespaces"), /readlink "\/proc\/\$pid\/ns\/net"/);
  const reattach = fake.body("reattach-dependents");
  const current = fixture().before.current;
  const ups = [...reattach.matchAll(/up -d --no-deps --no-build --pull never --force-recreate (?:--wait --wait-timeout 600 )?(\w+)\n/g)].map(match => match[1]);
  assert.deepEqual(ups, ["reader", "ponder"]);
  for (const file of deployComposeFiles(current)) assert.ok(reattach.includes(`-f '${file}'`), file);
  const guard = `= '${ANVIL} ${fixture().before.containers.anvil.startedAt} 0 true'`;
  assert.ok(reattach.indexOf(guard) < reattach.indexOf(" up -d ") && reattach.lastIndexOf(guard) > reattach.lastIndexOf(" up -d "), reattach);
  assert.ok(fake.body("begin-reattach").includes(guard) && fake.body("commit-reattach").includes(guard));
  // No new configuration: the release pointer stays, the lease is released.
  assert.doesNotMatch(fake.body("commit-reattach"), /ln -s|mv -Tf/);
  assert.match(fake.body("commit-reattach"), /rm -f '\/opt\/base-stock\/deployment\.active'/);
  assert.deepEqual(fake.commands.filter(command => command.input?.includes(KEY)), []);
  const planned = fake.output.map(line => JSON.parse(line) as Record<string, unknown>).find(line => line.step === "plan");
  assert.deepEqual(planned?.detached, ["reader", "ponder"].map((service, index) => ({ service, id: "ce"[index]?.repeat(64), cause: "other-namespace" })));
});

test("a re-attachment that finds Anvil restarted fails loudly and keeps the lease for an operator", async t => {
  let reattached = false;
  const fake = fakeHost(t, {
    "reattach-dependents": () => { reattached = true; return undefined; },
    "inspect-containers": () => {
      if (!reattached) return undefined;
      const { anvil, backend, frontend, reader, ponder, ingress, postgres } = fixture().before.containers;
      return Promise.resolve(ok([{ ...anvil, startedAt: "2026-12-23T01:00:00.000000000Z" }, backend, frontend,
        { ...reader, id: "2".repeat(64) }, { ...ponder, id: "3".repeat(64) }, ingress, postgres].map(inspected).join("\n")));
    },
  }, "detached");
  assert.deepEqual(await restartAnvil(fake.host, request("recover")), err({ code: "ANVIL_CHANGED_DURING_RECOVERY" }));
  assert.equal(fake.phase(), "failed");
  assert.equal(fake.operations().includes("commit-reattach"), false);
  assert.doesNotMatch(fake.body("mark-restart-failed"), /rm -f/);
  assert.ok(fake.output.some(line => line.includes("ANVIL_CHANGED_DURING_RECOVERY")));
  assert.ok(fake.output.some(line => line.includes("manual-recovery-required")));
});

test("recover refuses a healthy attached runtime and a running unhealthy Anvil before any mutation", async t => {
  const healthy = fakeHost(t, { "dependent-namespaces": body => Promise.resolve(ok([...body.matchAll(/'([a-f0-9]{64})'/g)]
    .map(match => `${match[1]} net:[4026532001]`).join("\n"))) }, "detached");
  assert.deepEqual(await restartAnvil(healthy.host, request("recover")), err({ code: "RECOVER_NOT_NEEDED" }));
  const plan = fixture();
  const unhealthy = fakeHost(t, { "inspect-containers": () => Promise.resolve(ok(JSON.stringify({ ...plan.before.containers.anvil, health: "unhealthy",
    project: COMPOSE_PROJECT, configFiles: plan.before.containers.anvil.configFiles.join(","),
    ports: [], mounts: [] }))) }, "detached");
  assert.deepEqual(await restartAnvil(unhealthy.host, request("recover")), err({ code: "RECOVER_ANVIL_UNHEALTHY" }));
  for (const fake of [healthy, unhealthy]) {
    assert.deepEqual(fake.operations().filter(operation => !READ_ONLY.includes(operation)), []);
    for (const command of fake.commands) assert.doesNotMatch(command.body, anvilLifecycle, command.operation);
  }
});
