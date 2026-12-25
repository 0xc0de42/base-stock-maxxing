import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { generateKeyPair, SignJWT } from "jose";
import { Wallet } from "ethers";
import { serviceAuth } from "../../backend/src/gateway/auth.js";
import { gatewayListener } from "../../backend/src/gateway/listener.js";
import { parseReads } from "../../packages/fusion-read/src/readRpc.js";
import type { GatewayEnv } from "../../backend/src/config/env.js";
import { recordedLog, silentLogger } from "../helpers/log.mts";

test("stage denies expired, forged and sibling preview tokens", async () => {
  const config: GatewayEnv = {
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
  // The log names the reason and never holds a token or its claims.
  assert.deepEqual(lines, [
    { level: "warn", event: "gateway.oidc.reject", name: "JWSInvalid" },
    { level: "warn", event: "gateway.oidc.reject", name: "JWTExpired" },
  ]);
});

test("service and wallet isolation, including signed requests and invalid batches", async (t) => {
  const config: GatewayEnv = {
    APP_ENV: "dev",
    PUBLIC_APP_ORIGIN: "http://127.0.0.1:34177",
    BACKEND_AUTH_MODE: "token",
    BACKEND_SERVICE_TOKEN: "dev".repeat(12),
  };
  const calls: string[] = [];
  async function start(role: "wallet" | "service") {
    const server = gatewayListener(config, role, silentLogger, async (url) => {
      calls.push(String(url));
      return Response.json({ jsonrpc: "2.0", id: 1, result: "0x7a69" });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const addr = server.address();
    assert(addr && typeof addr !== "string");
    return "http://127.0.0.1:" + addr.port;
  }
  const wallet = await start("wallet"),
    service = await start("service");
  const post = (url: string, body: unknown) =>
    fetch(url, {
      method: "POST",
      body: JSON.stringify(body),
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + config.BACKEND_SERVICE_TOKEN,
      },
    });
  const read = { jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] };
  assert.equal((await fetch(service + "/api/v1/runtime")).status, 401);
  assert.equal((await post(wallet + "/api/v1/rpc", read)).status, 404);
  assert.equal((await post(wallet, [read, { ...read, id: 2, method: "anvil_reset" }])).status, 400);
  const account = Wallet.createRandom();
  const signed = async (chainId: number) => ({
    ...read,
    method: "eth_sendRawTransaction",
    params: [await account.signTransaction({ chainId, to: account.address, gasLimit: 21000 })],
  });
  assert.equal((await post(wallet, await signed(8453))).status, 400);
  assert.equal((await post(service + "/api/v1/rpc", await signed(31337))).status, 400);
  assert.equal(calls.length, 0);
  assert.equal((await post(wallet, await signed(31337))).status, 200);
  assert.equal(calls.filter((url) => url.includes(":8545")).length, 1);
  assert.equal((await post(service + "/api/v1/rpc", read)).status, 200);
});

test("only the wallet gateway accepts browser calls from the block explorer", async (t) => {
  const config: GatewayEnv = {
    APP_ENV: "dev",
    PUBLIC_APP_ORIGIN: "http://127.0.0.1:34177",
    BACKEND_AUTH_MODE: "token",
    BACKEND_SERVICE_TOKEN: "dev".repeat(12),
  };
  const explorer = "https://explorer.ethui.dev";
  let upstream = 0;
  async function start(role: "wallet" | "service") {
    const server = gatewayListener(config, role, silentLogger, async () => {
      upstream++;
      return Response.json({ jsonrpc: "2.0", id: 1, result: "0x7a69" });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const addr = server.address();
    assert(addr && typeof addr !== "string");
    return "http://127.0.0.1:" + addr.port;
  }
  const wallet = await start("wallet"),
    service = await start("service");
  const preflight = (url: string) =>
    fetch(url, {
      method: "OPTIONS",
      headers: {
        origin: explorer,
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type",
      },
    });
  const call = (method: string) =>
    fetch(wallet, {
      method: "POST",
      headers: { "content-type": "application/json", origin: explorer },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [] }),
    });

  const allowed = await preflight(wallet);
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers.get("access-control-allow-origin"), explorer);
  assert.match(allowed.headers.get("access-control-allow-methods") ?? "", /POST/);
  assert.equal(allowed.headers.get("access-control-allow-headers"), "content-type");
  assert.equal((await preflight(wallet + "/other")).status, 404);
  const denied = await preflight(service + "/api/v1/rpc");
  assert.equal(denied.status, 401);
  assert.equal(denied.headers.get("access-control-allow-origin"), null);
  assert.equal(upstream, 0);

  // Rejections carry the header too, so the explorer can read why a call failed.
  const rejected = await call("anvil_reset");
  assert.equal(rejected.status, 400);
  assert.equal(rejected.headers.get("access-control-allow-origin"), explorer);
  assert.equal(upstream, 0);
  const read = await call("eth_chainId");
  assert.equal(read.status, 200);
  assert.equal(read.headers.get("access-control-allow-origin"), explorer);

  // Preflights must not use up the 600 calls a minute that wallets share.
  for (let i = 0; i < 650; i++) assert.equal((await preflight(wallet)).status, 204);
  assert.equal((await call("eth_chainId")).status, 200);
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
