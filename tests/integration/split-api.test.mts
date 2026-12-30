import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, chown, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { err, none, ok, some } from "@fusion/catalog-contracts";
import { build } from "esbuild";
import { generateKeyPair, SignJWT, type JWTVerifyGetKey } from "jose";
import { loadFusionHttpSettings } from "../../backend/src/config/fusion.js";
import { startFusion, type FusionHandlers } from "../../backend/src/http/fusion.js";
import { publicRuntime } from "../../packages/fusion-read/src/publicRuntime.js";
import { checkBackendHealth, readRuntime } from "../../scripts/demo/wallet-transport.cts";
import { recordedLog } from "../helpers/log.mts";

const dev = {
  APP_ENV: "dev",
  PUBLIC_APP_ORIGIN: "http://127.0.0.1:3000",
  BACKEND_AUTH_MODE: "token",
  BACKEND_SERVICE_TOKEN: "secret".repeat(6),
};
const stage = {
  APP_ENV: "stage",
  PUBLIC_APP_ORIGIN: "https://stage.example.com",
  BACKEND_AUTH_MODE: "oidc",
  VERCEL_OWNER_ID: "team_test",
  VERCEL_PROJECT_ID: "prj_test",
  STAGE_DEPLOYMENT_IDS: "dpl_a,dpl_b",
};
const http = {
  CATALOG_HOST: "127.0.0.1",
  CATALOG_PORT: "3001",
  CATALOG_SHUTDOWN_TIMEOUT_MS: "1000",
  FUSION_IDENTITY_DIRECTORY: "/var/lib/fusion/metadata",
};
const headers = { authorization: "Bearer " + dev.BACKEND_SERVICE_TOKEN };
const hash = "0x" + "aa".repeat(32);
const address = (n: number) => "0x" + String(n).repeat(40);
const selection = { chainId: 31337, factory: address(1), executor: address(2), token: address(3) };
const manifest = {
  schemaVersion: 1,
  issuanceModel: "clanker-vault",
  executionVersion: 5,
  routePolicyVersion: 1,
  chainId: 31337,
  deploymentBlock: 2,
  preview: address(4),
  settlementToken: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  contracts: { factory: address(1), executor: address(2), implementation: address(5) },
};
const pin = { chainId: 8453, blockNumber: 1, blockHash: hash } as const;
const runtime = publicRuntime(pin, manifest);
assert.equal(runtime.kind, "ok");
const verified = runtime.value;
const active = {
  runtime: verified,
  indexGeneration: "g1",
  coverage: {
    execution: { number: manifest.deploymentBlock, hash, verifiedAtMs: 1 },
    local: some({ fromBlock: 2, throughBlock: 2, throughHash: hash }),
    scheduled: some({ throughBlock: 2, reconciledAtMs: 1 }),
    base: none(),
  },
  capabilities: { routeCheck: true, routeRegistration: false },
} as const;
const assets = "/api/v1/assets";
const register = assets + "/route-register";
const check = assets + "/route-check";
const removal = "/api/v1/approval-removal/" + hash;

async function directory(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "fusion-api-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function fixture(
  t: TestContext,
  options: {
    root?: string;
    auth?: typeof dev | typeof stage;
    keys?: JWTVerifyGetKey;
    handlers?: Partial<FusionHandlers>;
  } = {},
) {
  const root = options.root ?? (await directory(t));
  const loaded = loadFusionHttpSettings({ ...http, ...(options.auth ?? dev), FUSION_IDENTITY_DIRECTORY: root });
  assert.equal(loaded.kind, "ok");
  const config = { ...loaded.value, CATALOG_PORT: 0 };
  const { logger, lines } = recordedLog();
  const handlers: FusionHandlers = {
    status: async () => ok(active),
    catalog: async (req) => Response.json({ url: req.url, headers: [...req.headers] }),
    load: async (req) => Response.json({ load: await req.text() }),
    trending: async (req) => Response.json({ trending: await req.text() }),
    nested: async (operation) => ({ status: 200, body: { operation } }),
    check: async () => ({ status: "retry", reason: "INDEXING" }),
    ...options.handlers,
  };
  const result = await startFusion(config, handlers, logger, { socketRoot: root, keys: options.keys });
  assert.equal(result.kind, "ok");
  const api = result.value;
  t.after(api.stop);
  const address = api.publicServer.address();
  assert(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port;
  const get = (path: string, auth = headers) => fetch(url + path, { headers: auth });
  const post = (path: string, body: unknown, extra: Record<string, string> = {}) =>
    fetch(url + path, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json", ...headers, ...extra },
    });
  return { ...api, root, url, port: address.port, get, post, handlers, config, logger, lines };
}

test("direct API settings require a single service identity and exclude node and operator settings", async () => {
  for (const auth of [dev, { ...dev, APP_ENV: "demo" }, stage]) {
    assert.equal(loadFusionHttpSettings({ ...http, ...auth }).kind, "ok");
    for (const patch of [
      { APP_ENV: "prod" },
      { PUBLIC_APP_ORIGIN: "http://insecure.invalid" },
      { BACKEND_AUTH_MODE: auth === stage ? "token" : "oidc" },
      { BACKEND_SERVICE_TOKEN: auth === stage ? dev.BACKEND_SERVICE_TOKEN : "" },
      { STAGE_DEPLOYMENT_IDS: auth === stage ? "dpl_a," : "dpl_a" },
      ...[
        "STAGE_APPROVAL_REMOVAL",
        "RPC_URL",
        "WALLET_RPC_URL",
        "BASE_FORK_UPSTREAM_RPC_URL",
        "FUSION_LOCAL_ROUTE_REGISTRATION",
      ].map((field) => ({ [field]: "sensitive" })),
    ]) {
      const result = loadFusionHttpSettings({ ...http, ...auth, ...patch });
      assert.equal(result.kind, "error");
      assert.doesNotMatch(JSON.stringify(result), /sensitive/);
    }
  }
  const bundle = await build({
    entryPoints: ["backend/src/http/fusion.ts", "backend/src/config/fusion.ts"],
    outdir: "backend/dist",
    platform: "node",
    target: "node22",
    bundle: true,
    write: false,
    metafile: true,
  });
  for (const file of Object.keys(bundle.metafile.inputs))
    assert.doesNotMatch(
      file,
      /node_modules\/(ethers|viem)\/|backend\/src\/(catalog|gateway)\/|forkProbe|approvalProof/,
    );
  for (const output of bundle.outputFiles)
    assert.doesNotMatch(output.text, /node:sqlite|eth_sendRawTransaction|eth_call|RPC_URL|gateway:8080/);
});

test("public auth precedes uploads and path dispatch, and only product routes are accepted", async (t) => {
  const f = await fixture(t);
  for (const target of [assets, "/api/v1/health", "/api/v1/runtime", "/api/v1/rpc", "/missing"]) {
    assert.equal((await fetch(f.url + target)).status, 401);
    assert.equal((await f.get(target, { authorization: headers.authorization + "x" })).status, 401);
  }
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const req = request(
      f.url + "/api/v1/identity",
      {
        method: "POST",
        headers: { expect: "100-continue", "content-length": "123" },
        signal: AbortSignal.timeout(3000),
      },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    req.on("continue", () => reject(new Error("unauthorized body accepted")));
    req.on("error", reject);
    req.flushHeaders();
  });
  assert.equal(status, 401);
  for (const target of ["/api/v1/rpc", register, "/api/v1/nested/send", "/api/v1/runtime", "/api/v1/load?url=x"])
    assert.equal((await f.post(target, { method: "eth_call" })).status, 404);
  for (const target of [removal, "/api/v1/runtime?x=1", "/api/v1/health/", "/api/v1/load", "//api/v1/assets"])
    assert.equal((await f.get(target)).status, 404);
  const query = assets + "?sources=stocks";
  const page = await fetch(f.url + query, { headers: { ...headers, cookie: "never-forward" } });
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.equal(page.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(await page.json(), { url: "http://catalog.local" + query, headers: [] });
  assert.deepEqual(await (await f.post("/api/v1/load", {})).json(), { load: "{}" });
  assert.deepEqual(await (await f.post(assets + "/trending", {})).json(), { trending: "{}" });
  assert.equal((await f.post("/api/v1/load", "a".repeat(16_384))).status, 413);
  assert.equal((await f.post("/api/v1/load", {}, { "content-type": "text/plain" })).status, 415);
  assert.equal((await f.post("/api/v1/nested/simulate", {})).status, 400);
  const nested = {
    factory: address(1),
    kind: "picker",
    draftKey: "key",
    selected: [],
    search: "",
    composition: "all",
    offset: 0,
    limit: 1,
  };
  assert.deepEqual(await (await f.post("/api/v1/nested/catalog", nested)).json(), { operation: "catalog" });
  assert.equal((await f.post("/api/v1/nested/catalog", nested, { "sec-fetch-site": "cross-site" })).status, 403);
});

test("identity uploads keep the canonical origin, content limit and digest checks", async (t) => {
  const f = await fixture(t);
  const target = "/api/v1/identity";
  const doc = { name: "Example", symbol: "EX", description: "test" };
  const origin = dev.PUBLIC_APP_ORIGIN;
  assert.equal((await f.post(target, doc)).status, 403);
  assert.equal((await f.post(target, doc, { origin: stage.PUBLIC_APP_ORIGIN })).status, 403);
  assert.equal((await f.post(target, "a".repeat(5 * 1024 * 1024), { origin })).status, 413);
  const digest = createHash("sha256").update(JSON.stringify(doc)).digest("hex");
  assert.deepEqual(await (await f.post(target, doc, { origin })).json(), { uri: origin + "/api/identity/" + digest });
  const read = target + "/" + digest;
  assert.equal((await fetch(f.url + read)).status, 401);
  assert.deepEqual(await (await f.get(read)).json(), doc);
  await writeFile(join(f.root, digest + ".json"), "{}");
  assert.equal((await f.get(read)).status, 503);
});

test("read-only checks never ask for registration, and only an explicit bound selection reaches its capability", async (t) => {
  let ready = false;
  let capable = false;
  let probes = 0;
  let registrations = 0;
  const f = await fixture(t, {
    handlers: {
      check: async (request) => {
        assert.deepEqual(request, selection);
        return { status: "registration_required" };
      },
      status: async () => (ready ? ok(active) : err({ code: "FORK_UNAVAILABLE" })),
      registration: async (current) => {
        probes++;
        assert.deepEqual(current, verified);
        return capable
          ? some(async (request) => {
              registrations++;
              assert.deepEqual(request, selection);
              return { status: "retry", reason: "INDEXING" };
            })
          : none();
      },
      approval: async () => assert.fail("dev cannot fetch approval evidence"),
    },
  });
  const origin = { origin: dev.PUBLIC_APP_ORIGIN };
  for (const body of [selection, { ...selection, readOnly: false }, { ...selection, readOnly: true, signer: 16 }])
    assert.equal((await f.post(check, body)).status, 400);
  const read = { ...selection, readOnly: true };
  assert.deepEqual(await (await f.post(check, read)).json(), { status: "registration_required" });
  assert.equal((await f.post(register, read, origin)).status, 400);
  assert.equal(probes, 0);
  assert.equal(registrations, 0);
  assert.equal((await f.get(removal)).status, 404);
  assert.equal((await f.post(register, selection)).status, 403);
  assert.equal((await f.post(register, selection, { origin: stage.PUBLIC_APP_ORIGIN })).status, 403);
  assert.equal((await f.post(register, selection, origin)).status, 503);
  ready = true;
  for (const patch of [
    { factory: address(9) },
    { executor: address(9) },
    { token: address(0) },
    { chainId: 8453 },
    { url: "https://example.com" },
    { calldata: "0x" },
    { signer: 16 },
    { path: [] },
  ])
    assert.equal((await f.post(register, { ...selection, ...patch }, origin)).status, 400);
  assert.equal(probes, 0);
  assert.equal((await f.post(register, selection, origin)).status, 404);
  assert.equal(registrations, 0);
  capable = true;
  assert.equal((await f.post(register, selection, origin)).status, 200);
  assert.equal(registrations, 1);
  assert.equal(probes, 2);
});

test("a demo registration needs the same explicit capability and origin as dev", async (t) => {
  const auth = { ...dev, APP_ENV: "demo" };
  const origin = { origin: dev.PUBLIC_APP_ORIGIN };
  const disabled = await fixture(t, { auth });
  assert.equal((await disabled.post(register, selection, origin)).status, 404);
  let registrations = 0;
  const enabled = await fixture(t, {
    auth,
    handlers: {
      registration: async () =>
        some(async () => {
          registrations++;
          return { status: "retry", reason: "INDEXING" };
        }),
    },
  });
  assert.equal((await enabled.post(register, selection)).status, 403);
  assert.equal((await enabled.post(check, { ...selection, readOnly: true })).status, 200);
  assert.equal(registrations, 0);
  assert.equal((await enabled.post(register, selection, origin)).status, 200);
  assert.equal(registrations, 1);
});

test("Preview authentication binds the allowlisted release and staging-only approval evidence", async (t) => {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const now = Math.floor(Date.now() / 1000);
  const token = async (patch: Record<string, unknown> = {}) => ({
    authorization:
      "Bearer " +
      (await new SignJWT({
        iat: now,
        exp: now + 300,
        sub: "preview",
        owner_id: stage.VERCEL_OWNER_ID,
        project_id: stage.VERCEL_PROJECT_ID,
        environment: "preview",
        deployment_id: "dpl_b",
        iss: "https://oidc.vercel.com/gil7788s-projects",
        aud: "https://vercel.com/gil7788s-projects",
        ...patch,
      })
        .setProtectedHeader({ alg: "RS256" })
        .sign(privateKey)),
  });
  const auth = await token();
  let checks = 0;
  const f = await fixture(t, {
    auth: stage,
    keys: async () => publicKey,
    handlers: {
      approval: async (transaction, current) => {
        checks++;
        assert.deepEqual(current, verified);
        if (checks === 1) return err("NO_EVIDENCE");
        if (checks === 2) return err("UNVERIFIED");
        if (checks === 3) return err("UNAVAILABLE");
        return ok({
          hash: transaction,
          status: "removed",
          mode: "operator",
          poolBefore: 1,
          poolAfter: 0,
          sender: address(6),
          nonce: 3,
          nextNonce: 1,
          target: current.manifest.settlementToken,
          deploymentBlock: 2,
          deploymentHash: hash,
          dataHash: hash,
          blockNumber: 4,
          blockHash: hash,
          chainId: 31337,
        });
      },
    },
  });
  assert.equal((await f.get(removal, headers)).status, 401);
  for (const patch of [
    { owner_id: "team_other" },
    { project_id: "prj_other" },
    { deployment_id: "dpl_other" },
    { environment: "production" },
    { iss: "other" },
    { aud: "other" },
    { sub: "" },
    { exp: now - 1 },
    { iat: now + 300 },
    { iat: undefined },
    { exp: undefined },
    { nbf: now + 300 },
  ])
    assert.equal((await f.get(removal, await token(patch))).status, 401);
  assert.equal((await f.get(removal + "?hash=x", auth)).status, 404);
  assert.equal((await f.get("/api/v1/runtime", auth)).status, 200);
  assert.equal(checks, 0);
  for (const status of [404, 409, 503, 200]) assert.equal((await f.get(removal, auth)).status, status);
  assert.equal(checks, 4);
  assert.doesNotMatch(JSON.stringify(f.lines), /Bearer|eyJ|team_other|prj_other|dpl_other/);
});

function probe(socketPath: string, path: string, method = "GET", authorized = false): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath,
        method,
        path,
        headers: authorized ? headers : {},
        agent: false,
        signal: AbortSignal.timeout(3000),
      },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

const roles = ["health", "runtime", "deployment"] as const;
const gids = [...new Set(process.getgroups?.())].filter((gid) => gid !== 0);
const needsUser = process.geteuid?.() && gids.length ? false : "requires a non-root Unix listener identity";

test(
  "private probes share authenticated API status replies but never its routes or credentials",
  { skip: needsUser },
  async (t) => {
    // A single-group test user exercises each role on a separate mount in turn.
    for (let start = 0; start < roles.length; start += gids.length) {
      const root = await directory(t);
      const mounted = roles.slice(start, start + gids.length);
      for (const [index, role] of mounted.entries()) {
        const dir = join(root, role);
        await mkdir(dir);
        await chown(dir, -1, gids[index]);
        await chmod(dir, 0o750);
      }
      let ready = true;
      const f = await fixture(t, {
        root,
        handlers: {
          status: async () => (ready ? ok(active) : err({ code: "FORK_UNAVAILABLE" })),
        },
      });
      assert.deepEqual([...f.sockets.keys()], mounted);
      for (const [role, file] of f.sockets) {
        const socket = await lstat(file);
        assert(socket.isSocket());
        assert.equal(socket.mode & 0o7777, 0o660);
        assert.equal(socket.gid, (await lstat(join(root, role))).gid);
        assert.equal(socket.uid, process.geteuid?.());
        for (const target of ["health", "runtime"]) {
          const path = "/api/v1/" + target;
          assert.equal((await fetch(f.url + path)).status, 401);
          const allowed = role === "deployment" || role === target;
          assert.equal(await probe(file, path), allowed ? 200 : 404);
          assert.equal(await probe(file, path, "GET", true), 404);
          assert.equal(await probe(file, path + "?x=1"), 404);
          for (const method of ["HEAD", "POST", "OPTIONS", "PUT", "DELETE"])
            assert.equal(await probe(file, path, method), 404);
        }
        for (const path of [assets, removal, register, check, "/api/v1/identity", "/api/v1/rpc"]) {
          assert.equal(await probe(file, path), 404);
          assert.equal(await probe(file, path, "POST"), 404);
        }
        if (role === "health") assert.equal((await checkBackendHealth(file)).kind, "ok");
        if (role === "runtime") {
          const response = await readRuntime(file, AbortSignal.timeout(2000));
          assert.equal(response.kind, "ok");
          assert.deepEqual(response.value, await (await f.get("/api/v1/runtime")).json());
        }
      }
      ready = false;
      for (const [role, file] of f.sockets) {
        const target = role === "runtime" ? "/api/v1/runtime" : "/api/v1/health";
        assert.equal(await probe(file, target), 503);
        assert.equal((await f.get(target)).status, 503);
      }
      await f.stop();
      for (const file of f.sockets.values()) await assert.rejects(lstat(file), { code: "ENOENT" });
    }
  },
);

test(
  "missing and unsafe mounts disable only their probe, restart and rollback preserve previous service",
  { skip: needsUser },
  async (t) => {
    const root = await directory(t);
    const dir = join(root, "runtime");
    const file = join(dir, "api.sock");
    await mkdir(dir);
    await chmod(dir, 0o777);
    const f = await fixture(t, { root });
    assert.equal(f.sockets.size, 0);
    assert.equal((await f.get("/api/v1/health")).status, 200);
    await chmod(dir, 0o750);
    await writeFile(file, "existing");
    const occupied = await fixture(t, { root });
    assert.equal(occupied.sockets.size, 0);
    assert.equal(await readFile(file, "utf8"), "existing");
    await rm(file);
    const failed = await startFusion({ ...f.config, CATALOG_PORT: f.port }, f.handlers, f.logger, { socketRoot: root });
    assert.deepEqual(failed, err({ code: "API_LISTEN_FAILED" }));
    await assert.rejects(lstat(file), { code: "ENOENT" });
    assert.equal((await f.get("/api/v1/runtime")).status, 200);
    const running = await fixture(t, { root });
    assert.equal(running.sockets.get("runtime"), file);
    const second = await fixture(t, { root });
    assert.equal(second.sockets.size, 0);
    await second.stop();
    assert.equal(await probe(file, "/api/v1/runtime"), 200);
    // Leave a real stale socket inode as after an unclean exit.
    await rename(file, file + ".stale");
    await running.stop();
    await rename(file + ".stale", file);
    const restarted = await fixture(t, { root });
    assert.equal(restarted.sockets.get("runtime"), file);
    assert.equal(await probe(file, "/api/v1/runtime"), 200);
  },
);

test("graceful stop drains work once and preserves an in-flight reply", async (t) => {
  const entered = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<Response>();
  const f = await fixture(t, {
    handlers: {
      catalog: async () => {
        entered.resolve();
        return pending.promise;
      },
    },
  });
  const page = f.get(assets);
  await entered.promise;
  const closing = f.stop();
  assert.equal(closing, f.stop());
  pending.resolve(Response.json({ status: "partial" }));
  assert.deepEqual(await (await page).json(), { status: "partial" });
  await closing;
  assert.equal(f.publicServer.listening, false);
});

test("client disconnect cancels an indexed request", { timeout: 5000 }, async (t) => {
  const entered = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const f = await fixture(t, {
    handlers: {
      catalog: async (req) => {
        req.signal.addEventListener("abort", () => cancelled.resolve(), { once: true });
        entered.resolve();
        await cancelled.promise;
        return Response.json({});
      },
    },
  });
  const controller = new AbortController();
  const result = fetch(f.url + assets, { headers, signal: controller.signal });
  await entered.promise;
  controller.abort();
  await assert.rejects(result, { name: "AbortError" });
  await cancelled.promise;
});
