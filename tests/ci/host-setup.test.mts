/** Runs the committed host setup against a scratch root with stubbed system commands. No root, network or Docker. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { accessSync, chmodSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { z } from "zod";

const HOST = "infra/aws/lightsail/host";
const UNITS = ["fusion-runtime.service", "fusion-credential.service", "fusion-credential.timer"];
const FINGERPRINT ="9DC858229FC7DD38854AE2D88D81803C0EBFCD88";
/** The only real programs the script may find; everything that would change the system is a stub. */
const REAL = ["bash", "cat", "chmod", "cmp", "cut", "dirname", "flock", "grep", "head", "install", "mkdir", "mktemp", "mv", "rm", "sha256sum", "sort"];

function realPath(program: string): string {
  for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
    const candidate = path.join(directory, program);
    try { accessSync(candidate, constants.X_OK); return candidate; } catch { /* Next PATH entry. */ }
  }
  throw new Error(`${program} is required by the host setup test`);
}

interface HostOptions { uid?: string; release?: string; architecture?: string; fingerprint?: string; engine?: string; compose?: string }

function host(context: TestContext, options: HostOptions = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "fusion-host-setup-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, "stubs"), calls = path.join(root, "calls.log"), scratch = path.join(root, "scratch");
  for (const directory of [bin, scratch, path.join(root, "etc")]) mkdirSync(directory);
  writeFileSync(calls, "");
  writeFileSync(path.join(root, "accounts"), "");
  writeFileSync(path.join(root, "etc/os-release"), options.release ?? 'ID=ubuntu\nVERSION_ID="24.04"\n');
  for (const program of REAL) symlinkSync(realPath(program), path.join(bin, program));
  const stub = (name: string, body: string) => {
    writeFileSync(path.join(bin, name), `#!${realPath("bash")}\nprintf '%s\\n' "${name} $*" >> "${calls}"\n${body}\n`);
    chmodSync(path.join(bin, name), 0o755);
  };
  const accounts = path.join(root, "accounts");
  stub("id", `echo ${options.uid ?? "0"}`);
  stub("dpkg", `echo ${options.architecture ?? "amd64"}`);
  stub("curl", `while test $# -gt 0; do if test "$1" = --output; then echo key > "$2"; fi; shift; done`);
  stub("gpg", `echo "fpr:::::::::${options.fingerprint ?? FINGERPRINT}:"`);
  stub("apt-mark", "");
  // Installing the engine is what makes dockerd appear.
  stub("apt-get", `case "$*" in *docker-ce*) printf '#!/bin/sh\\n' > "${bin}/dockerd"; chmod +x "${bin}/dockerd";; esac`);
  stub("docker", `case "$1" in version) echo ${options.engine ?? "29.1.3"};; compose) echo ${options.compose ?? "2.40.3"};; *) exit 9;; esac`);
  stub("getent", `while IFS=: read -r kind name id; do if test "$kind:$id" = "$1:$2"; then echo "$name:x:$id:"; exit 0; fi; done < "${accounts}"; exit 2`);
  stub("groupadd", `echo "group:$4:$3" >> "${accounts}"`);
  stub("useradd", `for name; do :; done; echo "passwd:$name:$3" >> "${accounts}"`);
  stub("systemd-tmpfiles", "");
  stub("systemctl", `if test "$1" = is-enabled; then echo enabled; fi`);
  const run = () => {
    writeFileSync(calls, "");
    const result = spawnSync(path.join(bin, "bash"), [path.resolve(HOST, "setup.sh")], { encoding: "utf8",
      env: { PATH: bin, TMPDIR: scratch, FUSION_SETUP_ROOT: root } });
    return { status: result.status, output: result.stdout + result.stderr, calls: readFileSync(calls, "utf8").trim().split("\n") };
  };
  return { root, base: path.join(root, "opt/base-stock"), accounts, bin, run };
}

const mode = (file: string) => (statSync(file).mode & 0o777).toString(8);
const configuration = z.strictObject({ version: z.literal(1), filesSha256: z.string().regex(/^[a-f0-9]{64}$/), engine: z.string(), compose: z.string() });
const recordOf = (base: string) => configuration.parse(JSON.parse(readFileSync(path.join(base, "host-setup.json"), "utf8")));

test("a new host gets Docker with log rotation, reserved accounts, directories and an enabled, unstarted boot unit", context => {
  const target = host(context), result = target.run();
  assert.equal(result.status, 0, result.output);
  assert.equal(readFileSync(path.join(target.root, "etc/docker/daemon.json"), "utf8"), readFileSync(`${HOST}/daemon.json`, "utf8"));
  assert.ok(result.calls.includes("apt-mark hold docker-ce docker-ce-cli containerd.io docker-compose-plugin"));
  assert.deepEqual(["env", "env/stage", "backups", "state", "bin", "releases"].map(name => mode(path.join(target.base, name))),
    ["700", "700", "700", "700", "755", "755"]);
  assert.equal(existsSync(path.join(target.base, "current")), false);
  for (const [name, directory] of [...UNITS.map(unit => [unit, "etc/systemd/system"] as const), ["fusion-stage.conf", "etc/tmpfiles.d"] as const])
    assert.equal(readFileSync(path.join(target.root, directory, name), "utf8"), readFileSync(`${HOST}/${name}`, "utf8"));
  assert.deepEqual(result.calls.filter(call => call.startsWith("systemctl")),
    ["systemctl daemon-reload", "systemctl enable fusion-runtime.service", "systemctl is-enabled fusion-runtime.service",
      "systemctl enable --now fusion-credential.timer", "systemctl is-enabled fusion-credential.timer"]);
  assert.deepEqual({ ...recordOf(target.base), filesSha256: "" }, { version: 1, filesSha256: "", engine: "29.1.3", compose: "2.40.3" });
});

test("repeating the setup keeps credentials, the active release and accounts, and installs nothing again", context => {
  const target = host(context);
  assert.equal(target.run().status, 0);
  const before = recordOf(target.base), accounts = readFileSync(target.accounts, "utf8");
  const release = path.join(target.base, "releases/one"), secret = path.join(target.base, "env/stage/backend.env");
  mkdirSync(release);
  symlinkSync(release, path.join(target.base, "current"));
  writeFileSync(secret, "DATABASE_URL=kept\n", { mode: 0o600 });
  chmodSync(path.join(target.base, "env"), 0o750);
  const again = target.run();
  assert.equal(again.status, 0, again.output);
  assert.equal(readFileSync(secret, "utf8"), "DATABASE_URL=kept\n");
  assert.equal(mode(path.join(target.base, "env")), "750");
  assert.ok(existsSync(path.join(target.base, "current")));
  assert.equal(readFileSync(target.accounts, "utf8"), accounts);
  assert.deepEqual(recordOf(target.base), before);
  assert.ok(!again.calls.some(call => /^(?:apt-get|apt-mark|curl|groupadd|useradd) /.test(call)), again.calls.join("\n"));
  // Docker is only queried: containers, images and volumes are never addressed.
  assert.ok(again.calls.filter(call => call.startsWith("docker ")).every(call => /^docker (?:version|compose version) /.test(call)));
});

for (const [name, options, code] of [
  ["an unprivileged user", { uid: "1000" }, "ROOT_REQUIRED"],
  ["another Ubuntu release", { release: "ID=ubuntu\nVERSION_ID=22.04\n" }, "UNSUPPORTED_OPERATING_SYSTEM"],
  ["an architecture without the pinned Anvil binary", { architecture: "arm64" }, "UNSUPPORTED_ARCHITECTURE"],
  ["an unexpected package signing key", { fingerprint: "0".repeat(40) }, "DOCKER_KEY_MISMATCH"],
  ["an engine without isolated gateways", { engine: "27.5.1" }, "DOCKER_ENGINE_TOO_OLD"],
  ["a Compose without optional env files", { compose: "2.9.0" }, "DOCKER_COMPOSE_TOO_OLD"],
] as const) {
  test(`${name} stops the setup and leaves no verified record`, context => {
    const target = host(context, options), result = target.run();
    assert.equal(result.status, 1);
    assert.match(result.output, new RegExp(code));
    assert.equal(existsSync(path.join(target.base, "host-setup.json")), false);
  });
}

test("the setup never runs beside a deployment or clears its lease", context => {
  const target = host(context);
  mkdirSync(target.base, { recursive: true });
  const lease = path.join(target.base, "deployment.active");
  writeFileSync(lease, "1-1\n");
  const result = target.run();
  assert.equal(result.status, 1);
  assert.match(result.output, /DEPLOYMENT_ACTIVE/);
  assert.equal(readFileSync(lease, "utf8"), "1-1\n");
  assert.ok(!result.calls.some(call => /^(?:apt-get|systemctl|groupadd) /.test(call)));
});

test("an existing daemon configuration or account number is refused, not replaced", context => {
  const configured = host(context), file = path.join(configured.root, "etc/docker/daemon.json");
  mkdirSync(path.dirname(file));
  writeFileSync(file, "{}\n");
  assert.match(configured.run().output, /DOCKER_CONFIGURATION_DIFFERS/);
  assert.equal(readFileSync(file, "utf8"), "{}\n");
  const claimed = host(context);
  writeFileSync(claimed.accounts, "group:someone-else:10002\n");
  assert.match(claimed.run().output, /GROUP_ID_TAKEN 10002/);
  const running = host(context);
  writeFileSync(path.join(running.bin, "dockerd"), "#!/bin/sh\n", { mode: 0o755 });
  assert.match(running.run().output, /DOCKER_CONFIGURATION_MISSING/);
});

test("every numeric owner in the Compose files is reserved on the host", () => {
  const setup = readFileSync(`${HOST}/setup.sh`, "utf8");
  const reserved = new Set([...setup.matchAll(/^ {2}reserve_(?:user|group) fusion-[a-z]+ (\d+)$/gm)].map(match => match[1]));
  const compose = ["deploy/compose.yaml", "deploy/compose.stage.yaml"].map(file => readFileSync(file, "utf8")).join("\n");
  const used = new Set(compose.match(/\b1[01]0\d\d\b/g));
  assert.ok(used.size > 5);
  assert.deepEqual([...used].filter(id => !reserved.has(id)), []);
});

test("the boot unit owns ordering after Docker, runs the installed release and waits offline without one", () => {
  const unit = readFileSync(`${HOST}/fusion-runtime.service`, "utf8").split("\n");
  for (const line of ["Requires=docker.service", "ConditionPathExists=/opt/base-stock/current", "Type=oneshot", "RemainAfterExit=yes", "Restart=no"])
    assert.ok(unit.includes(line), line);
  assert.match(unit.find(line => line.startsWith("After=")) ?? "", /docker\.service network-online\.target/);
  assert.deepEqual(unit.filter(line => /^Exec/.test(line)).map(line => line.split(" ").at(-1)), ["boot", "shutdown"]);
});

test("volatile directories match the owners that the boot coordinator requires", () => {
  const rules = readFileSync(`${HOST}/fusion-stage.conf`, "utf8").split("\n").filter(line => line && !line.startsWith("#")).map(line => line.split(" "));
  assert.deepEqual(rules, [
    ["d", "/run/fusion", "0755", "root", "root", "-"], ["d", "/run/fusion/stage", "0755", "root", "root", "-"],
    ["d", "/run/fusion/stage/deployment", "0750", "10001", "11003", "-"],
    ["d", "/run/fusion/stage/service", "0750", "root", "11006", "-"],
    ["d", "/run/fusion/stage/approval", "0750", "root", "11007", "-"],
  ]);
});

test("the daily timer extends the active release's credential after any boot in progress", () => {
  const unit = readFileSync(`${HOST}/fusion-credential.service`, "utf8").split("\n");
  for (const line of ["After=docker.service fusion-runtime.service", "ConditionPathExists=/opt/base-stock/current", "Type=oneshot",
    "ExecStart=/opt/base-stock/current/host/node /opt/base-stock/current/host/runtime.mjs renew"]) assert.ok(unit.includes(line), line);
  // It never keeps the boot unit from starting, and never starts it.
  assert.ok(!unit.some(line => /^(?:Requires|Wants|BindsTo|Before)=.*fusion-runtime/.test(line)));
  assert.match(readFileSync(`${HOST}/fusion-credential.timer`, "utf8"), /^OnCalendar=\*-\*-\* 04:17:00 UTC\nPersistent=true$/m);
});

test("host files carry no credentials, live addresses or account identifiers", () => {
  for (const name of ["setup.sh", "launch.sh.tftpl", "daemon.json", "fusion-stage.conf", ...UNITS]) {
    const text = readFileSync(`${HOST}/${name}`, "utf8");
    assert.doesNotMatch(text, /PRIVATE KEY|AKIA|password|secret=|token|jitterlabs|982030430321|postgresql:\/\/|\b(?:\d{1,3}\.){3}\d{1,3}\b/i, name);
  }
});
