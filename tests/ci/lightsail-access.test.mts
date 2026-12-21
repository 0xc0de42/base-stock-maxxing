/** Deployment transport regressions; executed on GitHub-hosted CI. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { err, ok } from "@fusion/catalog-contracts";
import { accessDetails, closeAccess, ruleAtoms, type Api, type Options } from "../../scripts/deploy/lightsail-access.mts";

const fixture = () => {
  const algorithm = "ssh-ed25519";
  const bytes = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from(algorithm), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 3)]);
  return { instanceName: "fusion-staging-tokyo", protocol: "ssh", ipAddress: "52.194.117.1", username: "ubuntu",
    privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nfixture\n-----END OPENSSH PRIVATE KEY-----\n",
    certKey: "ssh-ed25519-cert-v01@openssh.com AAAA", expiresAt: 2_000_000_000,
    hostKeys: [{ algorithm, publicKey: `${algorithm} ${bytes.toString("base64")}`,
      fingerprintSHA256: "SHA256:" + createHash("sha256").update(bytes).digest("base64").replace(/=+$/, "") }] };
};

test("only API-pinned host keys and matching, unexpired instance credentials are accepted", () => {
  const valid = accessDetails(fixture(), "fusion-staging-tokyo", 1_900_000_000_000);
  assert.equal(valid.kind, "ok");
  if (valid.kind === "ok") assert.match(valid.value.knownHosts, /^fusion-staging ssh-ed25519 /);
  assert.equal(accessDetails(fixture(), "another-instance", 1_900_000_000_000).kind, "error");
  assert.equal(accessDetails({ ...fixture(), expiresAt: 1_800_000_000 }, "fusion-staging-tokyo", 1_900_000_000_000).kind, "error");
  assert.equal(accessDetails({ ...fixture(), hostKeys: [] }, "fusion-staging-tokyo", 1_900_000_000_000).kind, "error");
  const original = fixture();
  const mismatched = { ...original, hostKeys: original.hostKeys.map(key => ({ ...key, fingerprintSHA256: "SHA256:incorrect" })) };
  assert.equal(accessDetails(mismatched, "fusion-staging-tokyo", 1_900_000_000_000).kind, "error");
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

test("cleanup removes only its /32 and preserves the browser SSH alias and other source", async () => {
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
      portInfo: { protocol: "tcp", fromPort: 22, toPort: 22, cidrs: ["8.8.8.8/32"], ipv6Cidrs: [], cidrListAliases: [] },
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
