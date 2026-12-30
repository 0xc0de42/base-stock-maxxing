import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPair, SignJWT } from "jose";
import { serviceAuth } from "../../backend/src/http/auth.js";
import { parseReads } from "../../packages/fusion-read/src/readRpc.js";
import type { ServiceIdentity } from "../../backend/src/config/fusion.js";
import { recordedLog } from "../helpers/log.mts";

test("stage denies expired, forged and sibling preview tokens", async () => {
  const config: ServiceIdentity = {
    APP_ENV: "stage",
    PUBLIC_APP_ORIGIN: "https://stage.example.com",
    BACKEND_AUTH_MODE: "oidc",
    VERCEL_OWNER_ID: "team_test",
    VERCEL_PROJECT_ID: "prj_test",
    STAGE_DEPLOYMENT_IDS: ["dpl_good"],
  };
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const { logger, lines } = recordedLog();
  const check = serviceAuth(config, logger, async () => publicKey);
  function token(deployment_id: string, expiry: number) {
    return new SignJWT({
      deployment_id,
      owner_id: "team_test",
      project_id: "prj_test",
      environment: "preview",
    })
      .setProtectedHeader({ alg: "RS256" })
      .setIssuedAt()
      .setExpirationTime(expiry)
      .setIssuer("https://oidc.vercel.com/gil7788s-projects")
      .setSubject("preview")
      .setAudience("https://vercel.com/gil7788s-projects")
      .sign(privateKey);
  }
  const expiry = Math.floor(Date.now() / 1000) + 60;
  const valid = await token("dpl_good", expiry);
  assert(await check("Bearer " + valid));
  assert(!(await check("Bearer " + valid + "invalid")));
  assert(!(await check("Bearer " + (await token("dpl_good", 1)))));
  assert(!(await check("Bearer " + (await token("dpl_other", expiry)))));
  config.STAGE_DEPLOYMENT_IDS = ["dpl_good", "dpl_candidate"];
  const candidate = await token("dpl_candidate", expiry);
  assert(await check("Bearer " + candidate));
  assert(await check("Bearer " + valid));
  config.STAGE_DEPLOYMENT_IDS = ["dpl_good"];
  assert(!(await check("Bearer " + candidate)));
  assert(await check("Bearer " + valid));
  // The log names the reason and never holds a token or its claims.
  assert.deepEqual(lines, [
    { level: "warn", event: "fusion.oidc.reject", name: "JWSInvalid" },
    { level: "warn", event: "fusion.oidc.reject", name: "JWTExpired" },
  ]);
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
