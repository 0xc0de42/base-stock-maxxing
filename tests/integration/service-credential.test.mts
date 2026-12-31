/** The host's credential programs in a real shell, read back by the parser that the frontend and Fusion use. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { err, ok } from "../../packages/catalog-contracts/src/result.js";
import { serviceToken } from "../../packages/fusion-read/src/serviceCredential.js";
import { credentialRelease, issueCredential, renewCredential, type Host } from "../../scripts/deploy/staging-host.mjs";
import { HOST_ROOT, SERVICE_DIRECTORY } from "../../scripts/deploy/staging-policy.mjs";
import { RELEASE } from "../ci/staging-fixture.mjs";

const NEXT = "4".repeat(40) + "-anvil-77-1";
const DAY = 86_400;

function hostDirectory(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), "service-credential-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const service = join(root, "service"), file = join(service, "credential");
  for (const directory of [service, join(root, "releases", RELEASE)]) mkdirSync(directory, { recursive: true });
  symlinkSync(join(root, "releases", RELEASE), join(root, "current"));
  // Ownership needs root; the commands that set and check it are recorded instead.
  const run = (body: string, prelude = "") => spawnSync("bash", ["-c", `set -euo pipefail\numask 077
    stat() { case "$3" in */credential) echo 0:11006:640;; *) echo 0:11006:750;; esac; }
    chown() { echo "$1" >> '${root}/chown'; }
    ${prelude}
    ${body.replaceAll(SERVICE_DIRECTORY, service).replaceAll(HOST_ROOT, root)}`], { encoding: "utf8", timeout: 10_000, env: { PATH: process.env.PATH } });
  const host: Host = async body => { const result = run(body); return result.status === 0 ? ok(result.stdout) : err({ code: "DEPLOY_COMMAND_FAILED" }); };
  return { root, service, file, run, host, text: () => readFileSync(file, "utf8") };
}
const now = () => Math.floor(Date.now() / 1000);
const expires = (text: string) => Number(/^expires=(\d+)$/m.exec(text)?.[1]);

test("an issued credential is readable for its release only and its token never leaves the file", async t => {
  const target = hostDirectory(t), issued = target.run(issueCredential(RELEASE), "set -x");
  assert.equal(issued.status, 0, issued.stderr);
  const token = serviceToken(target.text(), RELEASE, Date.now());
  assert.equal(token.kind, "ok");
  assert.deepEqual(serviceToken(target.text(), NEXT, Date.now()), err({ code: "CREDENTIAL_STALE" }));
  assert.ok(Math.abs(expires(target.text()) - now() - 7 * DAY) < 60);
  assert.equal(readFileSync(join(target.root, "chown"), "utf8"), "0:11006\n");
  assert.deepEqual(readdirSync(target.service), ["credential"]);
  let output = "";
  const listening: Host = async body => { const result = await target.host(body, ""); if (result.kind === "ok") output += result.value; return result; };
  assert.deepEqual(await credentialRelease(listening), ok(RELEASE));
  assert.ok(output.includes(RELEASE));
  assert.doesNotMatch(output + issued.stdout, /[a-f0-9]{64}|token/);
});

test("each release receives another token, and a failed generator keeps the previous one", t => {
  const target = hostDirectory(t);
  assert.equal(target.run(issueCredential(RELEASE)).status, 0);
  const first = target.text();
  assert.notEqual(target.run(issueCredential(NEXT), "openssl() { return 1; }").status, 0);
  assert.equal(target.text(), first);
  assert.deepEqual(readdirSync(target.service), ["credential"]);
  assert.equal(target.run(issueCredential(NEXT)).status, 0);
  const [before, after] = [serviceToken(first, RELEASE, Date.now()), serviceToken(target.text(), NEXT, Date.now())];
  assert.ok(before.kind === "ok" && after.kind === "ok" && before.value !== after.value);
});

test("renewal extends the same token, and only for the active release", async t => {
  const target = hostDirectory(t), credential = (release: string, until: number) =>
    `environment=stage\nrelease=${release}\nexpires=${until}\ntoken=${"a".repeat(64)}\n`;
  writeFileSync(target.file, credential(RELEASE, now() + DAY));
  const renewed = target.run(renewCredential);
  assert.equal(renewed.status, 0, renewed.stderr);
  assert.ok(expires(target.text()) > now() + 6 * DAY);
  assert.deepEqual(serviceToken(target.text(), RELEASE, Date.now()), ok("a".repeat(64)));
  for (const text of [credential(NEXT, now() + DAY), credential(RELEASE, now() + DAY).replace(/token=.*/, "token=")]) {
    writeFileSync(target.file, text);
    assert.notEqual(target.run(renewCredential).status, 0);
    assert.equal(target.text(), text);
  }
  writeFileSync(target.file, credential(RELEASE, now() - 1));
  assert.deepEqual(await credentialRelease(target.host), err({ code: "SERVICE_CREDENTIAL_INVALID" }));
});
