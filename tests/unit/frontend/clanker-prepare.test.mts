import assert from "node:assert/strict";
import { test } from "node:test";
import { createClankerPrepare } from "../../../frontend/src/fusion/live/server/clankerPrepare.ts";
import { localEnvironment, localSettings, settingsFrom } from "../../helpers/frontend-settings.mts";

const origin = String(localEnvironment.PUBLIC_APP_ORIGIN);

async function reply(post: ReturnType<typeof createClankerPrepare>, from: string) {
  // The body is cut off, so an accepted origin is refused for its body before anything reads the chain.
  const response = await post(new Request("http://internal:3000/api/clanker/prepare", {
    method: "POST",
    headers: { "content-type": "application/json", origin: from },
    body: "{",
  }));
  return [response.status, await response.json()];
}

test("launch preparation accepts the configured origin only", async () => {
  const post = createClankerPrepare(localSettings);
  assert.deepEqual(await reply(post, origin), [400, { error: { code: "CLANKER_LIMIT", message: "Invalid JSON body." } }]);
  for (const other of ["https://another.example", "http://internal:3000"]) {
    assert.deepEqual(await reply(post, other),
      [403, { error: { code: "CLANKER_LIMIT", message: "Cross-origin requests are not accepted." } }]);
  }
});

test("launch preparation with refused settings names only a refused RPC address", async () => {
  const noRpc = createClankerPrepare(settingsFrom({ ...localEnvironment, RPC_URL: "" }));
  assert.deepEqual(await reply(noRpc, origin),
    [503, { error: { code: "DEPLOYMENT_NOT_CONFIGURED", message: "RPC_URL is not configured on the server." } }]);
  const refused = createClankerPrepare(settingsFrom({ ...localEnvironment, RPC_MAX_IN_FLIGHT: "private" }));
  const [status, body] = await reply(refused, origin);
  assert.equal(status, 422);
  assert.equal(body.error.code, "CLANKER_PREPARATION_FAILED");
  assert.doesNotMatch(JSON.stringify(body), /private/);
});
