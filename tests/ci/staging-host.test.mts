import assert from "node:assert/strict";
import test from "node:test";
import { withHealth } from "../../scripts/deploy/staging-host.mts";
import { parseContainer } from "../../scripts/deploy/staging-policy.mts";

const base = {
  id: "a".repeat(64), imageId: "sha256:" + "b".repeat(64), imageRef: "fusion-staging:d1adc1a", project: "fusion-lightsail",
  running: true, startedAt: "2026-12-21T10:04:38Z", restarts: 0, networkMode: "fusion-lightsail_default", ports: [null],
  configFiles: "/opt/base-stock/releases/d1adc1a/deploy/compose.yaml", environment: ["ENV=STAGING", "APP_ENV=stage", null], mounts: [],
};

test("container health comes from the inspected State, null without a healthcheck", () => {
  const healthy = withHealth({ ...base, service: "anvil", state: { Running: true, Health: { Status: "healthy", Log: [] } } });
  const plain = withHealth({ ...base, service: "gateway", state: { Running: true } });
  assert.deepEqual([healthy, plain].map(raw => {
    const parsed = parseContainer(raw);
    return parsed.kind === "ok" ? parsed.value.health : parsed.error.code;
  }), ["healthy", null]);
  assert.ok(!("state" in (plain as Record<string, unknown>)));
  assert.equal(withHealth("not an object"), "not an object");
});
