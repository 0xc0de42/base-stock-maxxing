/** Runs the generated host program against a stubbed systemctl. No systemd, root or SSH. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { err, ok } from "../../packages/catalog-contracts/src/result.js";
import { announceBootUnit, armBootUnit, type Host } from "../../scripts/deploy/staging-host.mjs";

interface Unit { enabled: string; start?: number; active?: boolean }

function hostWith(t: TestContext, { enabled, start = 0, active = true }: Unit) {
  const bin = mkdtempSync(path.join(tmpdir(), "fusion-boot-unit-")), calls = path.join(bin, "calls.log");
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  writeFileSync(calls, "");
  // Like systemctl, is-enabled prints its state and fails for everything except an enabled unit.
  writeFileSync(path.join(bin, "systemctl"), `#!/bin/bash\necho "$*" >> "${calls}"\ncase "$1" in\n` +
    `  is-enabled) printf '%s' "${enabled}"; test "${enabled}" = enabled ;;\n  start) echo "Job failed" >&2; exit ${start} ;;\n` +
    `  is-active) exit ${active ? 0 : 3} ;;\n  *) exit 9 ;;\nesac\n`);
  chmodSync(path.join(bin, "systemctl"), 0o755);
  const host: Host = async (body, operation) => {
    const run = spawnSync("bash", ["-c", "set -euo pipefail\n" + body], { encoding: "utf8", timeout: 5000, env: { PATH: `${bin}:/usr/bin:/bin` } });
    return run.status === 0 ? ok(run.stdout) : err({ code: "DEPLOY_COMMAND_FAILED", operation });
  };
  return { host, calls: () => readFileSync(calls, "utf8").trim().split("\n") };
}

test("the boot unit is ready only when it is enabled and active after its start", async t => {
  const fake = hostWith(t, { enabled: "enabled" });
  assert.deepEqual(await armBootUnit(fake.host), { status: "ready" });
  assert.deepEqual(fake.calls(), ["is-enabled fusion-runtime.service", "start fusion-runtime.service", "is-active --quiet fusion-runtime.service"]);
});

for (const [name, unit, state, advice] of [
  ["missing", { enabled: "not-found" }, "missing", /is not installed\. .*setup\.sh.*systemctl start/],
  ["disabled", { enabled: "disabled" }, "disabled", /systemctl enable --now fusion-runtime\.service/],
  // Enabled until the next reboot only, which is exactly when it is needed.
  ["enabled for this boot only", { enabled: "enabled-runtime" }, "disabled", /systemctl enable --now/],
  ["masked", { enabled: "masked" }, "masked", /systemctl unmask .*setup\.sh/],
  ["in a state systemctl does not name", { enabled: "" }, "unknown", /systemctl status/],
] as const) {
  test(`a boot unit that is ${name} is reported with its fix and never started`, async t => {
    const fake = hostWith(t, unit), result = await armBootUnit(fake.host);
    assert.ok(result.status === "action-required");
    assert.equal(result.state, state);
    assert.match(result.action, advice);
    assert.match(result.action, /was not rolled back\. Do not reboot or stop the host/);
    assert.deepEqual(fake.calls(), ["is-enabled fusion-runtime.service"]);
  });
}

test("a start that fails, or that systemd skips with success, is not ready", async t => {
  for (const start of [1, 0]) {
    const result = await armBootUnit(hostWith(t, { enabled: "enabled", start, active: false }).host);
    assert.ok(result.status === "action-required");
    assert.equal(result.state, "inactive");
    assert.match(result.action, /journalctl -u fusion-runtime\.service/);
  }
});

test("a lost connection, an exception or an unexpected answer is unknown and never thrown", async () => {
  const hosts: Host[] = [async () => err({ code: "DEPLOY_COMMAND_FAILED" }), async () => { throw new Error("private detail"); },
    async () => ok(""), async () => ok("toString\n")];
  for (const host of hosts) {
    const result = await armBootUnit(host);
    assert.ok(result.status === "action-required");
    assert.equal(result.state, "unknown");
    assert.doesNotMatch(JSON.stringify(result), /private detail/);
  }
});

test("the workflow gets one evidence line, and one single-line warning only when an operator must act", async t => {
  const output: string[] = [];
  t.mock.method(console, "log", (line: string) => { output.push(line); });
  announceBootUnit("staging-release", { status: "ready" });
  assert.deepEqual(output, ['{"check":"staging-release","operation":"boot-unit","status":"ready"}']);
  output.length = 0;
  const unit = await armBootUnit(hostWith(t, { enabled: "disabled" }).host);
  announceBootUnit("staging-release", unit);
  assert.deepEqual(JSON.parse(output[0] ?? ""), { check: "staging-release", operation: "boot-unit", ...unit });
  assert.match(output[1] ?? "", /^::warning title=Boot unit needs an operator \(disabled\)::fusion-runtime\.service is not enabled\. [^\n]+$/);
  assert.equal(output.length, 2);
});
