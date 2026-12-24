import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { test, type TestContext } from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { loadGatewayEnv } from "../../../backend/src/config/env.ts";
import { gatewayListener } from "../../../backend/src/gateway/listener.ts";
import { silentLogger } from "../../helpers/log.mts";

const stage = {
  APP_ENV: "stage",
  PUBLIC_APP_ORIGIN: "https://stage.example.com",
  BACKEND_AUTH_MODE: "oidc",
  VERCEL_OWNER_ID: "team_test",
  VERCEL_PROJECT_ID: "prj_test",
  STAGE_DEPLOYMENT_IDS: "dpl_a,dpl_b",
};
const issuer = "https://oidc.vercel.com/gil7788s-projects";
const audience = "https://vercel.com/gil7788s-projects";

test("the gateway loader returns typed settings and leaves the approval record to its route", () => {
  const plain = loadGatewayEnv({ ...stage, UNRELATED: "ignored" });
  assert.deepEqual(plain, { kind: "ok", value: { ...stage, STAGE_DEPLOYMENT_IDS: ["dpl_a", "dpl_b"] } });
  const withRecord = loadGatewayEnv({ ...stage, LOG_LEVEL: "debug", STAGE_APPROVAL_REMOVAL: "not json" });
  assert(withRecord.kind === "ok" && withRecord.value.APP_ENV === "stage");
  assert.equal(withRecord.value.LOG_LEVEL, "debug");
  assert.equal(withRecord.value.STAGE_APPROVAL_REMOVAL, "not json");
});

test("the gateway loader names the refused setting without its value", () => {
  const invalid = (field: string) => ({ kind: "error", error: { code: "INVALID_SETTING", field } });
  assert.deepEqual(loadGatewayEnv({}), invalid("APP_ENV"));
  assert.deepEqual(loadGatewayEnv({ ...stage, VERCEL_OWNER_ID: "private" }), invalid("VERCEL_OWNER_ID"));
  assert.deepEqual(loadGatewayEnv({ ...stage, RPC_URL: "private" }), invalid("RPC_URL"));
  assert.deepEqual(loadGatewayEnv({ ...stage, LOG_LEVEL: "verbose" }), invalid("LOG_LEVEL"));
  for (const input of [undefined, null, "APP_ENV=stage"]) {
    assert.deepEqual(loadGatewayEnv(input), invalid("ENVIRONMENT"));
  }
});

test("the gateway prints one config.invalid line and exits 1 before it listens", () => {
  const result = spawnSync(process.execPath, ["--import", "./scripts/register.mjs", "backend/src/gateway/main.ts"], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, APP_ENV: "stage", PINATA_JWT: "private" },
    timeout: 20_000,
  });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "");
  const { time, ...line } = JSON.parse(result.stderr);
  assert.equal(new Date(time).toISOString(), time);
  assert.deepEqual(line, {
    level: "error",
    event: "config.invalid",
    code: "INVALID_SETTING",
    field: "PINATA_JWT",
  });
});

/** The status of an authorized approval-removal request to a stage gateway started with these settings. */
async function removalStatus(t: TestContext, settings: Record<string, string>) {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), alg: "RS256", kid: "test" };
  const direct = globalThis.fetch;
  const keys = t.mock.method(globalThis, "fetch", async (...args: Parameters<typeof fetch>) =>
    String(args[0]).startsWith(issuer) ? Response.json({ keys: [jwk] }) : direct(...args),
  );
  const config = loadGatewayEnv(settings);
  assert(config.kind === "ok");
  const server = gatewayListener(config.value, "service", silentLogger, async () => Response.json({}));
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert(address && typeof address !== "string");
    const token = await new SignJWT({
      deployment_id: "dpl_a",
      owner_id: "team_test",
      project_id: "prj_test",
      environment: "preview",
    })
      .setProtectedHeader({ alg: "RS256", kid: "test" })
      .setIssuedAt()
      .setExpirationTime("1m")
      .setIssuer(issuer)
      .setSubject("preview")
      .setAudience(audience)
      .sign(privateKey);
    const response = await direct(`http://127.0.0.1:${address.port}/api/v1/approval-removal/0x${"ab".repeat(32)}`, {
      headers: { authorization: "Bearer " + token },
    });
    await response.body?.cancel();
    return response.status;
  } finally {
    server.closeAllConnections();
    server.close();
    keys.mock.restore();
  }
}

test("the approval route answers 404 without an operator record and 409 for a malformed one", async (t) => {
  assert.equal(await removalStatus(t, stage), 404);
  assert.equal(await removalStatus(t, { ...stage, STAGE_APPROVAL_REMOVAL: "" }), 404);
  assert.equal(await removalStatus(t, { ...stage, STAGE_APPROVAL_REMOVAL: "not json" }), 409);
});
