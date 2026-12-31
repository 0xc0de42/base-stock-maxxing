import assert from "node:assert/strict";
import test from "node:test";
import { sweep } from "../../scripts/ci/expire-previews.mts";

const projectId = "prj_6tdL8I7iKYXqXnfEOxu42k1k0SWp";
const ready = 1_790_000_000_000;
const preview = {
  projectId, id: "dpl_Test", ownerId: "team_zlrJWICwg8sZmHkIMwlk5hKt", target: null,
  readyState: "READY", ready, createdAt: ready - 60000, alias: [],
  meta: { previewPR: "41", prPreviewPolicy: "fixture-3h-v1" },
};
const expiry = ready + 10800000;

test("three hours start at readiness, excluding build time", async () => {
  const deleted: string[] = [];
  const api = async (path: string, method: string) => {
    if (method === "DELETE") deleted.push(path);
    return path.startsWith("/v6/") ? { deployments: [preview], pagination: {} } : preview;
  };
  assert.equal(await sweep(projectId, api, expiry - 1), 0);
  assert.equal(await sweep(projectId, api, expiry), 1);
  assert.deepEqual(deleted, ["/v13/deployments/dpl_Test"]);
});

test("ignore existing, staging, production, pending and unrelated projects", async () => {
  assert.equal(await sweep(projectId, async (path, method) => {
    assert.equal(method, "GET");
    assert.match(path, /^\/v6\//);
    return { deployments: [{ ...preview, meta: {} }, { ...preview, meta: { fusionEnvironment: "STAGING" } },
      { ...preview, target: "production" }, { ...preview, readyState: "BUILDING" },
      { ...preview, projectId: "other" }, { ...preview, ownerId: "other" }], pagination: {} };
  }, expiry), 0);
});

test("keep the newest preview across pages and remove its predecessor", async () => {
  const deleted: string[] = [];
  const result = await sweep(projectId, async (path, method) => {
    if (method === "DELETE") deleted.push(path);
    if (path.includes("until=")) return { deployments: [preview], pagination: {} };
    if (path.startsWith("/v6/")) return { deployments: [{ ...preview, id: "dpl_Later", createdAt: ready }], pagination: { next: ready } };
    return preview;
  }, ready + 1000);
  assert.equal(result, 1);
  assert.deepEqual(deleted, ["/v13/deployments/dpl_Test"]);
});

test("refuse a promotion or protected alias added after listing", async () => {
  for (const change of [{ target: "production" }, { alias: ["fusion-stg.vercel.app"] }, { alias: ["example.org"] }]) {
    await assert.rejects(sweep(projectId, async (path, method) => {
      assert.equal(method, "GET");
      return path.startsWith("/v6/") ? { deployments: [preview], pagination: {} } : { ...preview, ...change };
    }, expiry), /Refusing removal/);
  }
});

test("close removes only this PR, including a deployment still building", async () => {
  const pending = { ...preview, id: "dpl_Build", readyState: "BUILDING", ready: null };
  const other = { ...preview, id: "dpl_Other", meta: { ...preview.meta, previewPR: "42" } };
  const removed: string[] = [];
  const count = await sweep(projectId, async (path, method) => {
    if (method === "DELETE") removed.push(path);
    if (path.startsWith("/v6/")) return { deployments: [other, preview, pending], pagination: {} };
    return path.endsWith("Build") ? pending : preview;
  }, ready + 1, "41");
  assert.equal(count, 2);
  assert.deepEqual(removed.sort(), ["/v13/deployments/dpl_Build", "/v13/deployments/dpl_Test"]);
});

test("a changed PR tag blocks removal and an already removed deployment is harmless", async () => {
  const page = { deployments: [preview], pagination: {} };
  await assert.rejects(sweep(projectId, async path => path.startsWith("/v6/") ? page :
    { ...preview, meta: { ...preview.meta, previewPR: "42" } }, ready, "41"), /Refusing removal/);
  assert.equal(await sweep(projectId, async path => path.startsWith("/v6/") ? page : null, ready, "41"), 0);
});
