import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, symlinkSync, readlinkSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

// Execute the workflow's actual host script with a disposable filesystem and
// Docker adapter. No SSH connection, cloud access or production Docker is used.
const workflow = readFileSync(new URL("../../.github/workflows/deploy-lightsail.yml", import.meta.url), "utf8");
const match = workflow.match(/<<'REMOTE'\n([\s\S]*?)\n {10}REMOTE/);
assert.ok(match, "The deployment workflow must contain its host rollout script");
const script = match[1].replace(/^ {10}/gm, "");
const revision = "a".repeat(40);
const image = "ghcr.io/example/fusion@sha256:" + "b".repeat(64);

function fixture(t: test.TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), "lightsail-release-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const release = path.join(root, "releases", revision);
  const prior = path.join(root, "releases", "previous-revision");
  const bin = path.join(root, "bin");
  mkdirSync(path.join(release, "deploy"), { recursive: true });
  mkdirSync(prior, { recursive: true });
  mkdirSync(path.join(root, "env", "stage"), { recursive: true });
  mkdirSync(bin);
  writeFileSync(path.join(root, "env", "stage", "compose.env"), "APP_ENV=stage\n");
  writeFileSync(path.join(bin, "anvil"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  writeFileSync(path.join(bin, "docker"), `#!/bin/sh
printf '%s\\n' "$*" >> "$DOCKER_CALLS"
printf '%s\\n' "$ENV:$APP_ENV" >> "$DOCKER_ENVIRONMENTS"
case "$FAILURE:$*" in
  volumes:volume*) exit 1 ;;
  pull:pull*) exit 1 ;;
  rollout:*' up '*) exit 1 ;;
  health:*' exec '*) exit 1 ;;
esac
exit 0
`, { mode: 0o700 });
  symlinkSync(prior, path.join(root, "current"));
  const calls = path.join(root, "docker-calls");
  function run(failure = "") {
    return spawnSync("bash", ["-s", "--", revision, image], {
      input: script,
      encoding: "utf8",
      timeout: 5000,
      env: {
        PATH: bin + path.delimiter + process.env.PATH,
        LIGHTSAIL_ROOT: root,
        DOCKER_CALLS: calls,
        DOCKER_ENVIRONMENTS: path.join(root, "docker-environments"),
        // A host's local defaults must never select the development runtime.
        ENV: "DEV",
        APP_ENV: "dev",
        COMPOSE_FILE: "compose.dev.yaml",
        FAILURE: failure,
      },
    });
  }
  return { root, release, prior, calls, run };
}

test("successful rollout uses the immutable image and preserves a rollback reference", t => {
  const f = fixture(t);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readlinkSync(path.join(f.root, "current")), f.release);
  assert.equal(readlinkSync(path.join(f.root, "previous")), f.prior);
  assert.equal(readFileSync(path.join(f.release, "image"), "utf8").trim(), image);
  const calls = readFileSync(f.calls, "utf8");
  assert.ok(calls.includes("pull " + image));
  assert.match(calls, /up -d --no-build --wait --wait-timeout 600 anvil backend gateway/);
  assert.match(calls, /exec -T backend node \/app\/scripts\/demo\/runtime.cts health-backend/);
  assert.doesNotMatch(calls, /down|bootstrap|populate/);

  // Retrying the same release must not erase the earlier rollback reference.
  assert.equal(f.run().status, 0);
  assert.equal(readlinkSync(path.join(f.root, "previous")), f.prior);
});

for (const failure of ["volumes", "pull", "rollout", "health"]) {
  test(`${failure} failure leaves the last healthy release selected`, t => {
    const f = fixture(t);
    assert.notEqual(f.run(failure).status, 0);
    assert.equal(readlinkSync(path.join(f.root, "current")), f.prior);
    assert.equal(existsSync(path.join(f.root, "previous")), false);
    if (failure === "volumes" || failure === "pull") {
      assert.doesNotMatch(readFileSync(f.calls, "utf8"), / up /);
    }
  });
}

test("missing host configuration fails before Docker changes", t => {
  const f = fixture(t);
  rmSync(path.join(f.root, "env", "stage", "compose.env"));
  assert.notEqual(f.run().status, 0);
  assert.equal(existsSync(f.calls), false);
  assert.equal(readlinkSync(path.join(f.root, "current")), f.prior);
});

test("rollout selects staging even when the host defaults to development", t => {
  const f = fixture(t);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  const calls = readFileSync(f.calls, "utf8").trim().split("\n");
  const composeCalls = calls.filter(call => call.startsWith("compose "));
  assert.ok(composeCalls.length > 0);
  for (const call of composeCalls) {
    assert.ok(call.includes(`--env-file ${f.root}/env/stage/compose.env`));
    assert.ok(call.includes("-f compose.yaml -f compose.stage.yaml"));
    assert.doesNotMatch(call, /compose\.dev\.yaml|env\/dev/);
  }
  const environments = readFileSync(path.join(f.root, "docker-environments"), "utf8").trim().split("\n");
  assert.ok(environments.every(environment => environment === "STAGING:stage"));
});

test("missing staging configuration never falls back to available development configuration", t => {
  const f = fixture(t);
  rmSync(path.join(f.root, "env", "stage", "compose.env"));
  mkdirSync(path.join(f.root, "env", "dev"));
  writeFileSync(path.join(f.root, "env", "dev", "compose.env"), "APP_ENV=dev\n");
  assert.notEqual(f.run().status, 0);
  assert.equal(existsSync(f.calls), false);
  assert.equal(readlinkSync(path.join(f.root, "current")), f.prior);
});
