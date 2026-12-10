import { testDouble } from "../../helpers/test-double.cts";
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { buildSync } from "esbuild";
const require = createRequire(
  new URL("../../../frontend/package.json", import.meta.url),
);
const code = buildSync({
  entryPoints: [
    new URL(
      "../../../frontend/src/fusion/live/useBasketEligibility.ts",
      import.meta.url,
    ).pathname,
  ],
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
  external: ["ethers", "react", "./venues/constituent", "./basketRoutes"],
}).outputFiles[0].text;
const token = "0x9999999999999999999999999999999999999999";
const usdc = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const block = { number: 12, hash: "0xabc", timestamp: 1 };
function fixture({
  version = 2,
  provenance = true,
  direct = false,
  valid = true,
  candidates = true,
  outage = false,
} = {}) {
  let reads = 0,
    discovery = 0,
    active = 0,
    maximum = 0,
    validations = 0;
  const loaded = {
    exports:
      {} as typeof import("../../../frontend/src/fusion/live/useBasketEligibility.ts"),
  };
  const backend = {
    manifest: {
      executionVersion: version,
      settlementToken: usdc,
      contracts: { executor: token },
    },
    provider: { getBlock: async () => block },
  };
  const fakeRequire = (name: string) => {
    if (name === "./venues/constituent")
      return {
        assessConstituent: async () => {
          reads++;
          active++;
          maximum = Math.max(maximum, active);
          await new Promise((resolve) => setTimeout(resolve, 5));
          active--;
          if (outage && reads === 1)
            throw Object.assign(new Error("RPC unavailable; retry"), {
              code: "READ_FAILED",
            });
          if (!provenance) throw new Error("Unregistered token");
          return { route: direct ? [{}] : null };
        },
      };
    if (name === "./basketRoutes")
      return {
        discoverV3BasketRoutes: async () => {
          discovery++;
          return {
            candidates: candidates
              ? [
                  {
                    route: {
                      kind: "v3" as const,
                      tokens: [usdc, token],
                      fees: [3000],
                    },
                  },
                ]
              : [],
          };
        },
      };
    if (name === "ethers")
      return {
        ...require("ethers"),
        Contract: class {
          async validateTypedRoute() {
            validations++;
            if (!valid) throw new Error("Unsupported executor");
          }
        },
      };
    return require(name);
  };
  new Function("require", "module", "exports", code)(
    fakeRequire,
    loaded,
    loaded.exports,
  );
  return {
    backend,
    check: loaded.exports.checkBasketEligibility,
    stats: () => ({ reads, discovery, maximum, validations }),
  };
}
test("metadata without registered provenance cannot become eligible through an unrelated pool", async () => {
  const f = fixture({ provenance: false });
  assert.equal(
    (
      await f.check(
        testDouble<
          import("../../../frontend/src/fusion/live/backend.ts").LiveBackend
        >(f.backend),
        block,
        token,
      )
    ).status,
    "unavailable",
  );
  assert.equal(f.stats().discovery, 0);
});
test("legacy deployments fail closed for V3 and preserve existing V4 eligibility", async () => {
  const f = fixture({ version: undefined });
  Reflect.deleteProperty(f.backend.manifest, "executionVersion");
  assert.equal(
    (
      await f.check(
        testDouble<
          import("../../../frontend/src/fusion/live/backend.ts").LiveBackend
        >(f.backend),
        block,
        token,
      )
    ).status,
    "unavailable",
  );
  assert.equal(f.stats().discovery, 0);
  const v4 = fixture({ direct: true });
  assert.equal(
    (
      await v4.check(
        testDouble<
          import("../../../frontend/src/fusion/live/backend.ts").LiveBackend
        >(v4.backend),
        block,
        token,
      )
    ).status,
    "available",
  );
  assert.equal(v4.stats().discovery, 0);
});
test("V2 requires both a discovered candidate and executor acceptance", async () => {
  for (const config of [{ valid: false }, { candidates: false }]) {
    const f = fixture(config);
    assert.equal(
      (
        await f.check(
          testDouble<
            import("../../../frontend/src/fusion/live/backend.ts").LiveBackend
          >(f.backend),
          block,
          token,
        )
      ).status,
      "unavailable",
    );
  }
  const f = fixture();
  assert.equal(
    (
      await f.check(
        testDouble<
          import("../../../frontend/src/fusion/live/backend.ts").LiveBackend
        >(f.backend),
        block,
        token,
      )
    ).status,
    "available",
  );
  assert.equal(f.stats().validations, 1);
});
test("cache separates backend and block hash, deduplicates tokens, and limits assessment concurrency", async () => {
  const f = fixture();
  const first = f.check(
    testDouble<
      import("../../../frontend/src/fusion/live/backend.ts").LiveBackend
    >(f.backend),
    block,
    token,
  );
  assert.equal(
    f.check(
      testDouble<
        import("../../../frontend/src/fusion/live/backend.ts").LiveBackend
      >(f.backend),
      block,
      token,
    ),
    first,
  );
  await first;
  await f.check(
    testDouble<
      import("../../../frontend/src/fusion/live/backend.ts").LiveBackend
    >({ ...f.backend }),
    block,
    token,
  );
  await f.check(
    testDouble<
      import("../../../frontend/src/fusion/live/backend.ts").LiveBackend
    >(f.backend),
    { ...block, hash: "0xdef" },
    token,
  );
  assert.equal(f.stats().reads, 3);
  await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      f.check(
        testDouble<
          import("../../../frontend/src/fusion/live/backend.ts").LiveBackend
        >(f.backend),
        block,
        `0x${String(i + 1).padStart(40, "0")}`,
      ),
    ),
  );
  assert.equal(f.stats().maximum, 2);
});

test("RPC errors are retriable at the same snapshot and explicit refresh invalidates cached results", async () => {
  const f = fixture({ outage: true, direct: true });
  assert.equal(
    (
      await f.check(
        testDouble<
          import("../../../frontend/src/fusion/live/backend.ts").LiveBackend
        >(f.backend),
        block,
        token,
      )
    ).status,
    "error",
  );
  assert.equal(
    (
      await f.check(
        testDouble<
          import("../../../frontend/src/fusion/live/backend.ts").LiveBackend
        >(f.backend),
        block,
        token,
      )
    ).status,
    "available",
  );
  await f.check(
    testDouble<
      import("../../../frontend/src/fusion/live/backend.ts").LiveBackend
    >(f.backend),
    block,
    token,
    true,
  );
  assert.equal(f.stats().reads, 3);
});
