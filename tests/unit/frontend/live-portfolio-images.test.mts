import { marketFixture } from "../../helpers/fixtures.cts";
import type {
  Address,
  LiveSnapshot,
  Venue,
} from "../../../frontend/src/fusion/live/types.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const built = await build({
  entryPoints: ["src/fusion/live/portfolioImages.ts"],
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
});
const loaded = {
  exports:
    {} as typeof import("../../../frontend/src/fusion/live/portfolioImages.ts") &
      typeof import("../../../frontend/src/fusion/live/h0.ts"),
};
Function(
  "require",
  "module",
  "exports",
  built.outputFiles[0].text,
)(require, loaded, loaded.exports);
const { readPortfolioImage, portfolioImageKey, portfolioUri } = loaded.exports;
for (const venue of ["clanker", "bankr"])
  for (const scheme of ["https://example.org/", "ipfs://bafyfixture/"]) {
    test(`${venue} metadata resolves ${scheme} image`, async () => {
      const image = scheme + "image.png";
      assert.equal(
        await readPortfolioImage(
          scheme + "metadata.json",
          async (url, options) => {
            assert.equal(options!.credentials, "omit");
            assert.equal(options!.redirect, "error");
            return new Response(JSON.stringify({ image }));
          },
        ),
        portfolioUri(image),
      );
    });
  }
test("failures, unsupported URIs and oversized streaming metadata preserve fallback", async () => {
  for (const response of [
    new Response("no", { status: 429 }),
    new Response("{"),
    new Response("[]"),
    new Response(JSON.stringify({ image: "javascript:alert(1)" })),
    new Response("x".repeat(262145)),
    new Response("{}", { headers: { "content-length": "262145" } }),
  ])
    assert.equal(
      await readPortfolioImage(
        "https://example.org/meta",
        async () => response,
      ),
      undefined,
    );
  assert.equal(
    await readPortfolioImage("https://example.org/meta", async () => {
      throw Error("offline");
    }),
    undefined,
  );
  for (const uri of [
    "http://example.org",
    "data:text/plain,hello",
    "https://user:pass@example.org",
    "ipfs://../test",
  ])
    assert.equal(portfolioUri(uri), undefined);
});
test("cache identity separates chains, factories, same-symbol tokens and metadata updates", () => {
  const market = marketFixture({
    factory: "0x01",
    token: { address: "0x02", symbol: "SAME", name: "Fixture", decimals: 18 },
    metadataURI: "ipfs://one",
  });
  const base = portfolioImageKey(31337, market);
  for (const [chain, changes] of [
    [8453, {}],
    [31337, { factory: "0x03" }],
    [
      31337,
      {
        token: {
          address: "0x04",
          symbol: "SAME",
          name: "Fixture",
          decimals: 18,
        },
      },
    ],
    [31337, { metadataURI: "ipfs://two" }],
  ] as const)
    assert.notEqual(portfolioImageKey(chain, { ...market, ...changes }), base);
});
test("H0 carries registered images to both venues without cross-chain or same-symbol leakage", async () => {
  const bundle = await build({
    entryPoints: ["src/fusion/live/h0.ts"],
    bundle: true,
    platform: "node",
    format: "cjs",
    write: false,
    external: ["ethers"],
  });
  const mod = {
    exports:
      {} as typeof import("../../../frontend/src/fusion/live/portfolioImages.ts") &
        typeof import("../../../frontend/src/fusion/live/h0.ts"),
  };
  Function(
    "require",
    "module",
    "exports",
    bundle.outputFiles[0].text,
  )(require, mod, mod.exports);
  const markets = (["clanker", "bankr"] as Venue[]).map((venue, i) =>
    marketFixture({
      venue,
      factory: ("0x" + venue) as Address,
      token: {
        address: ("0x" + i) as Address,
        symbol: "SAME",
        name: venue,
        decimals: 18,
      },
      launchBlock: i,
      metadataURI: "https://example.org/" + venue,
    }),
  );
  const snapshot: LiveSnapshot = {
    venue: "clanker",
    factory: "0x01",
    warnings: [],
    chainId: 31337,
    markets,
    block: { number: 1, hash: "0xblock", timestamp: 0 },
    quote: { address: "0x02", name: "USD Coin", symbol: "USDC", decimals: 6 },
  };
  const images = Object.fromEntries(
    markets.map((m) => [
      portfolioImageKey(31337, m),
      "https://example.org/" + m.venue + ".png",
    ]),
  );
  assert.deepEqual(
    mod.exports
      .h0Rows(snapshot, [], undefined, images)
      .map((r) => r.index.logoURI),
    ["https://example.org/bankr.png", "https://example.org/clanker.png"],
  );
  assert.ok(
    mod.exports
      .h0Rows({ ...snapshot, chainId: 8453 }, [], undefined, images)
      .every((r) => r.index.logoURI === undefined),
  );
  assert.ok(
    mod.exports
      .h0Rows(
        {
          ...snapshot,
          markets: markets.map((m) => ({
            ...m,
            metadataURI: "https://example.org/updated",
          })),
        },
        [],
        undefined,
        images,
      )
      .every((r) => r.index.logoURI === undefined),
  );
});
test("deposit inline and local identity preserve images without allowing foreign HTTP fetches", async () => {
  const image = "data:image/png;base64,aGVsbG8=";
  assert.equal(
    await readPortfolioImage(
      "data:application/json," + encodeURIComponent(JSON.stringify({ image })),
    ),
    image,
  );
  const local = "http://127.0.0.1:3000/api/identity/" + "a".repeat(64);
  const context = { chainId: 31337, origin: "http://127.0.0.1:3000" };
  assert.equal(
    await readPortfolioImage(
      local,
      async () => new Response(JSON.stringify({ image })),
      context,
    ),
    image,
  );
  for (const wrong of [
    { ...context, chainId: 8453 },
    { ...context, origin: "http://127.0.0.1:4000" },
  ])
    assert.equal(
      await readPortfolioImage(
        local,
        async () => {
          throw Error("must not fetch");
        },
        wrong,
      ),
      undefined,
    );
  assert.equal(
    await readPortfolioImage(
      "data:application/json," +
        encodeURIComponent(
          JSON.stringify({ image: "data:image/svg+xml;base64,aGVsbG8=" }),
        ),
    ),
    undefined,
  );
});

test("bundled demo artwork resolves on the viewing origin only for local-fork metadata", async () => {
  const image = "/demo-images/" + "a".repeat(64) + ".png";
  const metadata = (path: string) =>
    "data:application/json," +
    encodeURIComponent(JSON.stringify({ image: path }));
  for (const origin of [
    "http://localhost:3000",
    "http://127.0.0.1:3000",
    "https://demo.example.org",
  ])
    assert.equal(
      await readPortfolioImage(metadata(image), fetch, {
        chainId: 31337,
        origin,
      }),
      origin + image,
    );
  assert.equal(
    await readPortfolioImage(metadata(image), fetch, {
      chainId: 8453,
      origin: "http://localhost:3000",
    }),
    undefined,
  );
  for (const path of [
    "/demo-images/../private.png",
    "//example.org/image.png",
    "/api/identity/hello",
    "/demo-images/" + "a".repeat(64) + ".svg",
  ])
    assert.equal(
      await readPortfolioImage(metadata(path), fetch, {
        chainId: 31337,
        origin: "http://localhost:3000",
      }),
      undefined,
    );
});
