import assert from "node:assert/strict";
import test from "node:test";
import { localHost, proof, withHealth, type Host } from "../../scripts/deploy/staging-host.mts";
import { fixture, observations } from "./staging-fixture.mjs";
import { err, ok } from "../../packages/catalog-contracts/src/result.js";
import { parseContainer, runtimeProof } from "../../scripts/deploy/staging-policy.mts";

test("publication exposes only known failure codes to the release coordinator", async () => {
  const run = (message: string, operation = "start-applications") =>
    localHost(`echo 'private detail' >&2; echo 'FUSION_PUBLISH_FAILURE ${message}' >&2; exit 1`, operation);
  assert.deepEqual(await run("LOCAL_HEAD_TIMEOUT"), err({ code: "LOCAL_HEAD_TIMEOUT", operation: "start-applications" }));
  for (const input of ["PRIVATE_KEY", "LOCAL_HEAD_TIMEOUT /private", "UNPROVEN_PUBLICATION?key=example"])
    assert.deepEqual(await run(input), err({ code: "DEPLOY_COMMAND_FAILED", operation: "start-applications" }));
  assert.deepEqual(await run("LOCAL_HEAD_TIMEOUT", "other"), err({ code: "DEPLOY_COMMAND_FAILED", operation: "other" }));
});

const base = {
  id: "a".repeat(64), imageId: "sha256:" + "b".repeat(64), imageRef: "fusion-staging:d1adc1a", project: "fusion-lightsail",
  running: true, startedAt: "2026-12-21T10:04:38Z", restarts: 0, networkMode: "fusion-lightsail_default", networks: [], ports: [null],
  configFiles: "/opt/base-stock/releases/d1adc1a/deploy/compose.yaml", environment: ["ENV=STAGING", "APP_ENV=stage", null], mounts: [],
};

test("container health comes from the inspected State, null without a healthcheck", () => {
  const healthy = withHealth({ ...base, service: "anvil", state: { Running: true, Health: { Status: "healthy", Log: [] } } });
  const plain = withHealth({ ...base, service: "reader", state: { Running: true } });
  assert.deepEqual([healthy, plain].map(raw => {
    const parsed = parseContainer(raw);
    return parsed.kind === "ok" ? parsed.value.health : parsed.error.code;
  }), ["healthy", null]);
  assert.ok(!("state" in (plain as Record<string, unknown>)));
  assert.equal(withHealth("not an object"), "not an object");
});

test("deployment checks use the host socket and reserve the fork namespace for the two chain transports", async () => {
  const { before } = fixture();
  const { runtime, health, chain } = observations(before);
  const seen: string[] = [];
  const host: Host = async (command, operation) => {
    seen.push(operation);
    if (operation === "chain-proof") {
      assert.match(command, /docker exec 'a{64}'/);
      assert.ok(command.includes("http://wallet:8546") && command.includes("http://127.0.0.1:8545"));
      assert.doesNotMatch(command, /api\/v1|3001|18567/);
      return ok(JSON.stringify(chain));
    }
    assert.match(command, /setpriv --reuid=11003 --regid=11003 --clear-groups/);
    assert.ok(command.includes("--unix-socket '/run/fusion/stage/deployment/api.sock'"));
    assert.doesNotMatch(command, /docker|8545|8546|Authorization/);
    return ok(JSON.stringify(operation === "deployment-runtime" ? runtime : health));
  };
  assert.equal((await proof(host, before.containers.anvil.id)).kind, "ok");
  assert.deepEqual(seen, ["deployment-runtime", "deployment-health", "chain-proof"]);
  const missing: Host = async (_body, operation) => {
    assert.equal(operation, "deployment-runtime");
    return err({ code: "SOCKET_UNAVAILABLE" });
  };
  assert.deepEqual(await proof(missing, before.containers.anvil.id), err({ code: "SOCKET_UNAVAILABLE" }));
});

test("a stale index, a different generation or a different wallet checkpoint fails the release proof", () => {
  const { runtime, health, chain } = observations(fixture().before);
  const input = { runtime, health, ...chain };
  assert.equal(runtimeProof(input).kind, "ok");
  for (const rejected of [
    { ...input, walletCheckpointHash: "0x" + "a".repeat(64) },
    { ...input, walletChainId: "0x2105" },
    { ...input, health: { ...health, indexGeneration: "g2" } },
    { ...input, runtime: { ...runtime, network: "base" } },
    { ...input, health: { ...health, coverage: { ...health.coverage, local: { kind: "none" } } } },
    { ...input, head: { ...chain.head, number: "0x11" } },
  ]) assert.equal(runtimeProof(rejected).kind, "error");
});
