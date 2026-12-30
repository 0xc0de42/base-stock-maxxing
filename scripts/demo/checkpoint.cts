import { createHash } from "node:crypto";
import { closeSync, openSync, readSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { err, ok, type Result } from "@fusion/catalog-contracts";

// The launcher stops all writers before sealing a generation. Stream large
// state dumps in bounded chunks instead of parsing the entire chain in memory.
function digest(file: string): string {
  const hash = createHash("sha256");
  const fd = openSync(file, "r");
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const count = readSync(fd, buffer, 0, buffer.length, null);
      if (!count) return hash.digest("hex");
      hash.update(buffer.subarray(0, count));
    }
  } finally {
    closeSync(fd);
  }
}

export const sealFile = "generation.sha256.json";
function inventory(root: string, relative = ""): Array<[string, string]> {
  const rows: Array<[string, string]> = [];
  for (const item of readdirSync(join(root, relative), { withFileTypes: true })) {
    if (!relative && item.name === sealFile) continue;
    const name = join(relative, item.name);
    if (item.isDirectory()) rows.push(...inventory(root, name));
    else if (item.isFile()) rows.push([name, digest(join(root, name))]);
    else throw new Error("Unsupported checkpoint entry");
  }
  return rows.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

export function sealGeneration(root: string): Result<void, "CHECKPOINT_IO"> {
  try {
    const files = inventory(root);
    writeFileSync(join(root, sealFile), JSON.stringify({ version: 1, files }), {
      flush: true,
      flag: "wx",
      mode: 0o600,
    });
    return ok(undefined);
  } catch {
    return err("CHECKPOINT_IO");
  }
}

export function verifyGeneration(root: string): Result<void, "INVALID_CHECKPOINT"> {
  try {
    const expected: unknown = JSON.parse(readFileSync(join(root, sealFile), "utf8"));
    return isDeepStrictEqual(expected, { version: 1, files: inventory(root) })
      ? ok(undefined)
      : err("INVALID_CHECKPOINT");
  } catch {
    return err("INVALID_CHECKPOINT");
  }
}

// SHA-256 of the five v2 sources superseded in the v3 showcase. Recompute
// every other input (including Anvil, funding, stock and image catalogs) so
// an archived generation can only be used with the same preset settings.
const previousSources = new Map([
  ["scripts/demo/bootstrap.ts", "c3561f2e8138b7a5588e86b71e3b87412c1af9b850702bed74849d1be7fba0a2"],
  ["scripts/demo/showcase.ts", "f7ffab4db66a900b11de1b6e28e36ab570f29ee17f143f4a42fa6b575449824b"],
  ["scripts/demo/curated/recipes.ts", "e0d30d1b1224c2d19159db158a3660ca8647d9b2263cc9dfe0036fc322768a4a"],
  ["scripts/demo/curated/collection.ts", "b6c7be1e61b5de721cddcd7331a72f49a105c2939a061fb6d2c88e4b002cd5e4"],
  ["scripts/demo/curated/artwork.json", "dc7b8ca6304925ed46882b4fdf39744d0eea0131160bda3172bdd465ab5ff51d"],
]);

// Only deterministic, non-secret inputs belong here. The generation seal also
// covers the selected fork pin, deployed contracts, balances and journals.
export function presetIdentity(env: NodeJS.ProcessEnv): Result<string, "INVALID_PRESET_INPUT" | "CHECKPOINT_IO"> {
  const names = ["DEMO_HISTORY", "DEMO_CURATED", "DEMO_IMAGES", "DEMO_LIVE_COUNT",
    "DEMO_LIVE_BUDGET", "ANVIL_ACCOUNTS", "FUSION_IDENTITY_ORIGIN"];
  if (names.some(name => !env[name]?.trim()) || !["0", "1"].includes(String(env.DEMO_CURATED)))
    return err("INVALID_PRESET_INPUT");
  const files = [
    ".demo-local/base-foundry/anvil", "contracts/config/base-fork.json", "backend/src/catalog/cstockPools.json",
    "scripts/demo/accounts.cts", "scripts/demo/bootstrap.ts", "scripts/demo/funding.cts", "scripts/demo/settings.cts",
    "scripts/demo/showcase.ts", "scripts/demo/original-stocks.ts", "frontend/src/fusion/live/demoPopulation.ts",
    "frontend/src/fusion/index/vaultFees.ts", "frontend/config/demo-images.json", "scripts/demo/curated/collection.ts", "scripts/demo/curated/recipes.ts",
    "scripts/demo/curated/artwork.json",
  ];
  try {
    const inputs = names.map(name => [name, env[name]]);
    const sources = files.map(file => [file, digest(file)]);
    const fingerprint = (sources: string[][]) =>
      createHash("sha256").update(JSON.stringify({ version: 1, inputs, sources })).digest("hex");
    const previous = sources.map(([file, hash]) => [file, previousSources.get(file) ?? hash]);
    // A single CLI argument. Only the current hash may initialize a fork.
    return ok(fingerprint(sources) + "." + fingerprint(previous));
  } catch {
    return err("CHECKPOINT_IO");
  }
}
