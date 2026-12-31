/** Deployment transport regressions; executed on GitHub-hosted CI. */
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { err, ok } from "@fusion/catalog-contracts";
import { accessDetails, certificateExpiry, closeAccess, inspectAccessDetails, instanceName, ruleAtoms, type Api, type Options } from "../../scripts/deploy/lightsail-access.mts";

const now = Date.parse("2030-01-01T00:00:00Z");
const certificateEnd = Date.parse("2030-01-01T00:10:00Z");
const certificateOutput = "    Valid: from 2029-12-31T23:59:00 to 2030-01-01T00:10:00\n";

const fixture = () => {
  const algorithm = "ssh-ed25519";
  const bytes = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from(algorithm), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 3)]);
  return { instanceName: "fusion-staging-tokyo", protocol: "ssh", ipAddress: "52.194.117.1", username: "ubuntu",
    privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nfixture\n-----END OPENSSH PRIVATE KEY-----\n",
    certKey: "ssh-ed25519-cert-v01@openssh.com AAAA", expiresAt: 2_000_000_000,
    hostKeys: [{ algorithm, publicKey: `${algorithm} ${bytes.toString("base64")}`,
      fingerprintSHA256: "SHA256:" + createHash("sha256").update(bytes).digest("base64").replace(/=+$/, "") }] };
};

test("releases and restarts reach only the instance that one repository variable names", () => {
  for (const [file, sessions] of [["deploy-lightsail.yml", 2], ["staging-anvil.yml", 1]] as const) {
    const workflow = readFileSync(`.github/workflows/${file}`, "utf8");
    // The complete expression: no fallback, and no narrower scope that could override it.
    assert.deepEqual(workflow.match(/^.*STAGING_LIGHTSAIL_INSTANCE:.*$/gm), ["  STAGING_LIGHTSAIL_INSTANCE: ${{ vars.STAGING_LIGHTSAIL_INSTANCE }}"], file);
    const selectors = [...workflow.matchAll(/vars\.([A-Z_]+)/g)].map(match => match[1]);
    assert.deepEqual([...new Set(selectors)], sessions === 2
      ? ["STAGING_LIGHTSAIL_INSTANCE", "STAGING_INITIAL_INSTALL"] : ["STAGING_LIGHTSAIL_INSTANCE"], file);
    for (const operation of ["open", "close"]) {
      const calls = [...workflow.matchAll(new RegExp(`lightsail-access\\.mts ${operation} \\\\\\n\\s+--region ap-northeast-1 --instance (.+) \\\\\\n`, "g"))];
      assert.deepEqual(calls.map(call => call[1]), Array(sessions).fill('"$STAGING_LIGHTSAIL_INSTANCE"'), `${file} ${operation}`);
    }
    assert.equal(workflow.split("lightsail-access.mts").length - 1, sessions * 2, file);
    assert.doesNotMatch(workflow, /fusion-staging-tokyo/, file);

    // An unset variable stops the workflow before it requests AWS credentials.
    const guard = /- name: Require an explicitly selected serving instance\n\s+run: \|\n\s+(.+)\n/.exec(workflow);
    assert.ok(guard?.[1] && guard.index < workflow.indexOf("configure-aws-credentials"), file);
    const run = (value: string) => spawnSync("bash", ["-e", "-c", guard[1] ?? ""], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", STAGING_LIGHTSAIL_INSTANCE: value } });
    assert.equal(run("fusion-staging-tokyo-c1").status, 0);
    assert.equal(run("").status, 1);
    assert.match(run("").stdout, /^::error::Set the repository variable STAGING_LIGHTSAIL_INSTANCE /);
  }
});

test("the instance name follows Terraform's rule, and an unset one is refused before any cloud call", () => {
  for (const name of ["fusion-staging-tokyo", "fusion-staging-tokyo-c1", "fusion.staging_2"]) assert.equal(instanceName(name), true, name);
  for (const name of [undefined, "", "ab", "-fusion", "fusion-", "fusion staging", "fusion\nstaging", "$(id)", "a".repeat(256)]) assert.equal(instanceName(name), false, name);
  const rule = /var\.target_instance_name == null \|\| can\(regex\("([^"]+)"/.exec(readFileSync("infra/aws/lightsail/variables.tf", "utf8"))?.[1];
  assert.ok(rule && readFileSync("scripts/deploy/lightsail-access.mts", "utf8").includes(`/${rule}/`));
  for (const operation of ["open", "close"]) {
    const result = spawnSync(process.execPath, ["--import", "./scripts/register.mjs", "scripts/deploy/lightsail-access.mts", operation, "--region", "ap-northeast-1",
      "--instance", "", "--state-dir", path.join(os.tmpdir(), "fusion-access-unused")], { encoding: "utf8", timeout: 30_000,
      env: { PATH: "/nonexistent", RUNNER_TEMP: os.tmpdir(), GITHUB_RUN_ID: "1", GITHUB_RUN_ATTEMPT: "1" } });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /INVALID_ACCESS_ARGUMENTS/);
  }
});

test("only API-pinned host keys and matching, unexpired instance credentials are accepted", () => {
  const valid = accessDetails(fixture(), "fusion-staging-tokyo", certificateOutput, now);
  assert.equal(valid.kind, "ok");
  if (valid.kind === "ok") assert.match(valid.value.knownHosts, /^fusion-staging ssh-ed25519 /);
  assert.equal(accessDetails(fixture(), "another-instance", certificateOutput, now).kind, "error");
  assert.equal(accessDetails({ ...fixture(), expiresAt: 1_800_000_000 }, "fusion-staging-tokyo", certificateOutput, now).kind, "error");
  assert.equal(accessDetails({ ...fixture(), hostKeys: [] }, "fusion-staging-tokyo", certificateOutput, now).kind, "error");
  const original = fixture();
  const mismatched = { ...original, hostKeys: original.hostKeys.map(key => ({ ...key, fingerprintSHA256: "SHA256:incorrect" })) };
  assert.equal(accessDetails(mismatched, "fusion-staging-tokyo", certificateOutput, now).kind, "error");
});

test("finite certificate validity supplies the deadline when AWS omits expiresAt", () => {
  const response: Record<string, unknown> = { ...fixture() };
  delete response.expiresAt;
  const access = accessDetails(response, "fusion-staging-tokyo", certificateOutput, now);
  assert.equal(access.kind, "ok");
  if (access.kind === "ok") assert.equal(access.value.expiresAt, certificateEnd);
  assert.deepEqual(certificateExpiry("Valid: before 2030-01-01T00:10:00", undefined, now), ok(certificateEnd));
});

test("certificate validity rejects impossible dates, ambiguous output and infinite intervals", () => {
  for (const output of [
    "Valid: from 2029-02-29T00:00:00 to 2030-01-01T00:10:00",
    "Valid: from 2029-12-31T24:00:00 to 2030-01-01T00:10:00",
    "Valid: before 2030-02-30T00:00:00",
    "Valid: before 2030-01-01T00:10:00Z",
    "Valid: before UNKNOWN-TIME",
    "Valid: forever",
    "Valid: after 2029-12-31T23:59:00",
    "Valid: from 2030-01-01T00:10:00 to 2029-12-31T23:59:00",
    certificateOutput + certificateOutput,
    "No validity information",
  ]) {
    assert.deepEqual(certificateExpiry(output, undefined, now), err({ code: "INVALID_SSH_CERTIFICATE_VALIDITY" }));
  }
});

test("certificate deadlines require current validity and at least thirty seconds remaining", () => {
  assert.deepEqual(certificateExpiry("Valid: from 2030-01-01T00:00:01 to 2030-01-01T00:10:00", undefined, now),
    err({ code: "SSH_CERTIFICATE_NOT_YET_VALID" }));
  for (const end of ["2029-12-31T23:59:59", "2030-01-01T00:00:00", "2030-01-01T00:00:29"]) {
    assert.deepEqual(certificateExpiry("Valid: before " + end, undefined, now), err({ code: "SSH_ACCESS_EXPIRED" }));
  }
  const boundary = "Valid: before 2030-01-01T00:00:30";
  assert.deepEqual(certificateExpiry(boundary, undefined, now), ok(now + 30_000));
  assert.deepEqual(certificateExpiry(boundary, undefined, now + 1), err({ code: "SSH_ACCESS_EXPIRED" }));
});

test("an optional API expiry can shorten but never extend the certificate deadline", () => {
  assert.deepEqual(certificateExpiry(certificateOutput, (now + 120_000) / 1000, now), ok(now + 120_000));
  assert.deepEqual(certificateExpiry(certificateOutput, "2030-01-01T02:02:00+02:00", now), ok(now + 120_000));
  assert.deepEqual(certificateExpiry(certificateOutput, "2030-01-01T00:02:00.123Z", now), ok(now + 120_123));
  assert.deepEqual(certificateExpiry(certificateOutput, (now + 3600_000) / 1000, now), ok(certificateEnd));
  assert.deepEqual(certificateExpiry(certificateOutput, (now + 29_000) / 1000, now), err({ code: "SSH_ACCESS_EXPIRED" }));
  assert.deepEqual(certificateExpiry(certificateOutput, (now - 1000) / 1000, now), err({ code: "SSH_ACCESS_EXPIRED" }));
  for (const invalid of [null, true, NaN, Infinity, "2030-02-30T00:00:00Z", "2030-01-01T00:02:00", "2030-01-01T00:02:00+24:00"]) {
    assert.deepEqual(certificateExpiry(certificateOutput, invalid, now), err({ code: "INVALID_SSH_ACCESS_EXPIRY" }));
  }
});

test("certificate inspection removes private scratch files after success, invalid output and exceptions", async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "fusion-certificate-inspection-"));
  try {
    for (const mode of ["valid", "invalid", "exception"] as const) {
      const result = await inspectAccessDetails(fixture(), "fusion-staging-tokyo", stateDir, async filename => {
        assert.equal((await stat(path.dirname(filename))).mode & 0o777, 0o700);
        assert.equal((await stat(filename)).mode & 0o777, 0o600);
        assert.equal(await readFile(filename, "utf8"), fixture().certKey + "\n");
        if (mode === "exception") throw new Error("Sensitive subprocess response must remain private");
        return ok(mode === "valid" ? certificateOutput : "Valid: forever");
      }, now);
      assert.equal(result.kind, mode === "valid" ? "ok" : "error");
      if (mode === "exception") assert.deepEqual(result, err({ code: "SSH_CERTIFICATE_INSPECTION_FAILED" }));
      assert.deepEqual(await readdir(stateDir), []);
    }
  } finally { await rm(stateDir, { recursive: true, force: true }); }
});

test("the OpenSSH inspector reads a real finite certificate with no API expiry", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "fusion-openssh-certificate-"));
  const exec = promisify(execFile);
  const keygen = async (args: string[]) => {
    try {
      await exec("ssh-keygen", args, { encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024,
        env: { ...process.env, TZ: "UTC", LC_ALL: "C" } });
    } catch { throw new Error("OpenSSH test certificate setup failed"); }
  };
  try {
    const ca = path.join(directory, "ca");
    const identity = path.join(directory, "identity");
    await keygen(["-q", "-t", "ecdsa", "-b", "256", "-N", "", "-f", ca]);
    await keygen(["-q", "-t", "ecdsa", "-b", "256", "-N", "", "-f", identity]);
    await keygen(["-q", "-s", ca, "-I", "fusion-ci-test", "-n", "ubuntu", "-V", "20291231235900:20300101001000", identity + ".pub"]);
    const response: Record<string, unknown> = { ...fixture(), certKey: await readFile(identity + "-cert.pub", "utf8") };
    delete response.expiresAt;
    const result = await inspectAccessDetails(response, "fusion-staging-tokyo", directory, undefined, now);
    assert.equal(result.kind, "ok");
    if (result.kind === "ok") assert.equal(result.value.expiresAt, certificateEnd);
    assert.equal((await readdir(directory)).some(name => name.startsWith("certificate-check-")), false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

const originalRule = { protocol: "tcp", fromPort: 22, toPort: 22, state: "open", cidrs: ["1.2.3.4/32"], ipv6Cidrs: [], cidrListAliases: ["lightsail-connect"] };
const baseline = () => {
  const result = ruleAtoms([originalRule]);
  assert.equal(result.kind, "ok");
  return result.kind === "ok" ? result.value : [];
};

async function withLease(state: "opened" | "preexisting", work: (options: Options) => Promise<void>) {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "fusion-access-test-"));
  const options: Options = { instance: "fusion-staging-tokyo", region: "ap-northeast-1", stateDir, owner: "10/1" };
  const cidr = state === "preexisting" ? "1.2.3.4/32" : "8.8.8.8/32";
  try {
    await writeFile(path.join(stateDir, "lease.json"), JSON.stringify({ ...options, cidr, baseline: baseline(), state }), { mode: 0o600 });
    await writeFile(path.join(stateDir, "identity"), "test secret", { mode: 0o600 });
    await work(options);
  } finally { await rm(stateDir, { recursive: true, force: true }); }
}

test("cleanup sends only its /32 and validates the original SSH sources", async () => {
  await withLease("opened", async options => {
    const calls: Array<{ operation: string; params: Record<string, unknown> }> = [];
    const api: Api = async (operation, params) => {
      calls.push({ operation, params });
      return ok(operation === "get-instance-port-states" ? { portStates: [originalRule] } : { operation: { status: "Succeeded" } });
    };
    const result = await closeAccess(options, api);
    assert.equal(result.kind, "ok");
    assert.deepEqual(calls[0], { operation: "close-instance-public-ports", params: {
      instanceName: options.instance,
      portInfo: { protocol: "tcp", fromPort: 22, toPort: 22, cidrs: ["8.8.8.8/32"] },
    } });
    await assert.rejects(readFile(path.join(options.stateDir, "identity")));
  });
});

test("an existing matching /32 is never claimed or removed", async () => {
  await withLease("preexisting", async options => {
    const api: Api = async () => { assert.fail("Preexisting ingress must not be changed"); };
    assert.equal((await closeAccess(options, api)).kind, "ok");
  });
});

test("failed firewall cleanup remains a failure and deletes local credentials", async () => {
  await withLease("opened", async options => {
    const api: Api = async operation => err({ code: "AWS_API_FAILED", operation });
    assert.equal((await closeAccess(options, api)).kind, "error");
    await assert.rejects(readFile(path.join(options.stateDir, "identity")));
    const lease: unknown = JSON.parse(await readFile(path.join(options.stateDir, "lease.json"), "utf8"));
    assert.equal(typeof lease, "object"); // Retained for an explicit cleanup retry.
  });
});

test("cleanup refuses another run's ownership without touching its credentials", async () => {
  await withLease("opened", async options => {
    const api: Api = async () => { assert.fail("Another run's lease must not trigger an AWS call"); };
    assert.equal((await closeAccess({ ...options, owner: "99/2" }, api)).kind, "error");
    assert.equal(await readFile(path.join(options.stateDir, "identity"), "utf8"), "test secret");
  });
});

test("control-connection cleanup failures remain failures while credentials are deleted", async () => {
  await withLease("preexisting", async options => {
    await writeFile(path.join(options.stateDir, "control"), "invalid socket fixture");
    const api: Api = async () => { assert.fail("Preexisting ingress must not be changed"); };
    assert.equal((await closeAccess(options, api)).kind, "error");
    await assert.rejects(readFile(path.join(options.stateDir, "identity")));
  });
});
