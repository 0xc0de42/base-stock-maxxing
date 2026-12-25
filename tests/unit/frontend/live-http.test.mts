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
const module = {
  exports:
    {} as typeof import("../../../frontend/src/fusion/live/server/http.ts"),
};
vm.runInNewContext(output.outputFiles[0].text, {
  module,
  exports: module.exports,
  URL,
  Response,
  TextDecoder,
  Uint8Array,
});
const { appOrigin, checkOrigin, limitedJson } = module.exports;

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
  assert.throws(() => checkOrigin(request, ""), /Missing PUBLIC_APP_ORIGIN/);
  const origin = "http://127.0.0.1:3097";
  assert.equal(appOrigin(origin), "http://127.0.0.1:3097");
  assert.doesNotThrow(() => checkOrigin(request, origin));
  assert.equal(recordValue(await limitedJson(request, 65536, origin)).method, "eth_chainId");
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
        origin,
      ),
    /Cross-origin/,
  );
});

test("public deployment origin binds metadata authorizations consistently behind a proxy", () => {
  const origin = "https://fusion.example.com";
  const request = new Request("http://internal:3000/api/metadata", {
    headers: {
      host: "internal:3000",
      origin: "https://fusion.example.com",
      "x-forwarded-proto": "http",
    },
  });
  assert.equal(appOrigin(origin), "https://fusion.example.com");
  assert.doesNotThrow(() => checkOrigin(request, origin));
  assert.throws(
    () =>
      checkOrigin(
        new Request(request, {
          headers: { origin: "https://another.example" },
        }),
        origin,
      ),
    /Cross-origin/,
  );
  assert.throws(
    () => checkOrigin(request, "https://fusion.example.com/invalid-path"),
    /Invalid PUBLIC_APP_ORIGIN/,
  );
});
