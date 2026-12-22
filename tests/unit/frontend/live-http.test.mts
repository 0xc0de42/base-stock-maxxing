import { recordValue } from "../../helpers/assert-values.cts";
import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import vm from "node:vm";

const output = await build({
  entryPoints: ["src/fusion/live/server/http.ts"],
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
});
const environment: { PUBLIC_APP_ORIGIN?: string } = {};
const module = {
  exports:
    {} as typeof import("../../../frontend/src/fusion/live/server/http.ts"),
};
vm.runInNewContext(output.outputFiles[0].text, {
  module,
  exports: module.exports,
  process: { env: environment },
  URL,
  Response,
  TextDecoder,
  Uint8Array,
});
const { externalRequestOrigin, checkOrigin, limitedJson } = module.exports;

test("browser-origin requests survive Next's localhost normalization without trusting arbitrary forwarded hosts", async () => {
  const request = new Request("http://localhost:3097/api/rpc", {
    method: "POST",
    headers: {
      host: "127.0.0.1:3097",
      origin: "http://127.0.0.1:3097",
      "content-type": "application/json",
      "x-forwarded-host": "unrelated.example",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "eth_chainId",
      params: [],
    }),
  });
  assert.throws(()=>externalRequestOrigin(request), /Missing PUBLIC_APP_ORIGIN/);
  environment.PUBLIC_APP_ORIGIN="http://127.0.0.1:3097";
  assert.equal(externalRequestOrigin(request), "http://127.0.0.1:3097");
  assert.doesNotThrow(() => checkOrigin(request));
  assert.equal(recordValue(await limitedJson(request)).method, "eth_chainId");
  assert.throws(
    () =>
      checkOrigin(
        new Request("http://localhost:3097/api/rpc", {
          headers: {
            host: "127.0.0.1:3097",
            origin: "https://unrelated.example",
            "x-forwarded-host": "unrelated.example",
          },
        }),
      ),
    /Cross-origin/,
  );
});

test("public deployment origin binds metadata authorizations consistently behind a proxy", () => {
  environment.PUBLIC_APP_ORIGIN = "https://fusion.example.com";
  try {
    const request = new Request("http://internal:3000/api/metadata", {
      headers: {
        host: "internal:3000",
        origin: "https://fusion.example.com",
        "x-forwarded-proto": "http",
      },
    });
    assert.equal(externalRequestOrigin(request), "https://fusion.example.com");
    assert.doesNotThrow(() => checkOrigin(request));
    assert.throws(
      () =>
        checkOrigin(
          new Request(request, {
            headers: { origin: "https://another.example" },
          }),
        ),
      /Cross-origin/,
    );
    environment.PUBLIC_APP_ORIGIN = "https://fusion.example.com/invalid-path";
    assert.throws(
      () => externalRequestOrigin(request),
      /Invalid PUBLIC_APP_ORIGIN/,
    );
  } finally {
    delete environment.PUBLIC_APP_ORIGIN;
  }
});
