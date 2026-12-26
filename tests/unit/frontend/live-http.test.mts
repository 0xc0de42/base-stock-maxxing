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
/** The bundle has its own realm, so its results are compared as plain data. */
const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
const refusal = (code: string, message: string) => ({ kind: "error", error: { code, message } });
const crossOrigin = refusal("CROSS_ORIGIN", "Cross-origin requests are not accepted.");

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
  assert.deepEqual(plain(checkOrigin(request, "")),
    refusal("ORIGIN_NOT_CONFIGURED", "Missing PUBLIC_APP_ORIGIN configuration."));
  const origin = "http://127.0.0.1:3097";
  assert.deepEqual(plain(appOrigin(origin)), { kind: "ok", value: "http://127.0.0.1:3097" });
  assert.equal(checkOrigin(request, origin).kind, "ok");
  const body = await limitedJson(request, 65536, origin);
  assert(body.kind === "ok");
  assert.equal(recordValue(body.value).method, "eth_chainId");
  assert.deepEqual(
    plain(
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
    ),
    crossOrigin,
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
  assert.deepEqual(plain(appOrigin(origin)), { kind: "ok", value: "https://fusion.example.com" });
  assert.equal(checkOrigin(request, origin).kind, "ok");
  assert.deepEqual(
    plain(
      checkOrigin(
        new Request(request, {
          headers: { origin: "https://another.example" },
        }),
        origin,
      ),
    ),
    crossOrigin,
  );
  for (const invalid of ["https://fusion.example.com/invalid-path", "ftp://fusion.example.com", "fusion"])
    assert.deepEqual(plain(checkOrigin(request, invalid)),
      refusal("ORIGIN_NOT_CONFIGURED", "Invalid PUBLIC_APP_ORIGIN configuration."));
});
