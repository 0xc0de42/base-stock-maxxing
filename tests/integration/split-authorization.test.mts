import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serviceAuth } from "../../backend/src/http/auth.js";
import { parseReads } from "../../packages/fusion-read/src/readRpc.js";
import { serviceToken } from "../../packages/fusion-read/src/serviceCredential.js";
import type { ServiceIdentity } from "../../backend/src/config/fusion.js";
import { recordedLog } from "../helpers/log.mts";
import { credentialText, stageRelease } from "../helpers/service-credential.mts";

const first = "a".repeat(64);
const second = "b".repeat(64);
const later = `${"c".repeat(40)}-2-1`;

test("a service token works only for staging, the active release and an unexpired file", () => {
  const now = 1_800_000_000_000;
  const expires = now / 1000 + 60;
  assert.deepEqual(serviceToken(credentialText({ token: first, expires }), stageRelease, now), { kind: "ok", value: first });
  for (const [text, code] of [
    [credentialText({ token: first, expires, environment: "prod" }), "CREDENTIAL_WRONG_ENVIRONMENT"],
    [credentialText({ token: first, expires, release: later }), "CREDENTIAL_STALE"],
    [credentialText({ token: first, expires: now / 1000 }), "CREDENTIAL_EXPIRED"],
    [credentialText({ token: "short", expires }), "CREDENTIAL_INVALID"],
    [credentialText({ token: first, expires }) + "token=" + second + "\n", "CREDENTIAL_INVALID"],
    [credentialText({ token: first, expires }).replace(/^expires=.*\n/m, ""), "CREDENTIAL_INVALID"],
    ["", "CREDENTIAL_INVALID"],
  ])
    assert.deepEqual(serviceToken(text, stageRelease, now), { kind: "error", error: { code } });
});

test("stage follows the mounted credential through rotation and expiry without a reload", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "fusion-credential-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "credential");
  const replace = async (text: string) => {
    await writeFile(file + ".next", text);
    await rename(file + ".next", file);
  };
  const config: ServiceIdentity = {
    APP_ENV: "stage",
    PUBLIC_APP_ORIGIN: "https://stage.example.com",
    BACKEND_AUTH_MODE: "release",
    SERVICE_CREDENTIAL_FILE: file,
    FUSION_RELEASE: stageRelease,
  };
  const { logger, lines } = recordedLog();
  const check = serviceAuth(config, logger);
  assert.equal(await check("Bearer " + first), false, "a missing file authorizes nobody");
  await replace(credentialText({ token: first }));
  assert.equal(await check("Bearer " + first), true);
  for (const header of [undefined, "", "Bearer ", first, "Basic " + first, "Bearer " + first + "x", "Bearer " + second])
    assert.equal(await check(header), false);
  await replace(credentialText({ token: second }));
  assert.equal(await check("Bearer " + first), false, "a rotated token is revoked at once");
  assert.equal(await check("Bearer " + second), true);
  // Even the matching token is refused once its file belongs to another release or environment, or expires.
  for (const change of [{ release: later }, { environment: "dev" }, { expires: 1 }]) {
    await replace(credentialText({ token: second, ...change }));
    assert.equal(await check("Bearer " + second), false);
  }
  // The log names the reason and never holds a token.
  assert.deepEqual(
    lines,
    ["CREDENTIAL_UNAVAILABLE", "CREDENTIAL_STALE", "CREDENTIAL_WRONG_ENVIRONMENT", "CREDENTIAL_EXPIRED"].map((code) => ({
      level: "warn",
      event: "fusion.credential.reject",
      code,
    })),
  );
});

test("reads may omit params, as viem does, but other shapes are rejected", async () => {
  const chain = { jsonrpc: "2.0", id: 0, method: "eth_chainId" };
  const normalized = { ...chain, params: [] };
  const single = parseReads(chain);
  assert(single.kind === "ok");
  assert.deepEqual(JSON.parse(single.value.body), normalized);
  const batch = parseReads([chain, { ...chain, id: 1, method: "eth_blockNumber" }]);
  assert(batch.kind === "ok");
  assert.deepEqual(JSON.parse(batch.value.body), [
    normalized,
    { ...normalized, id: 1, method: "eth_blockNumber" },
  ]);
  for (const invalid of [
    { ...chain, params: null },
    { ...chain, params: {} },
    { ...chain, method: "anvil_reset" },
    { ...chain, method: "eth_getLogs" },
  ])
    assert.equal(parseReads(invalid).kind, "error");
});
