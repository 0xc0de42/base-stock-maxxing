import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { err, ok } from "@fusion/catalog-contracts";

const count = z.string().regex(/^\d+$/).transform(Number).pipe(z.int().positive());
const port = count.pipe(z.int().min(1024).max(65535));
const flag = z.enum(["0", "1"]);
export const presetIntervals = z.object({
  ANVIL_POPULATION_STATE_INTERVAL_SECONDS: count,
  ANVIL_STATE_INTERVAL_SECONDS: count,
});
const schema = z.object({
  ANVIL_CACHE_ROOT: z.string().refine(isAbsolute),
  ANVIL_ORIGIN_ID: z.string().regex(/^[a-zA-Z0-9_-]+$/),
  ANVIL_INTERNAL_PORT: port,
  ANVIL_ACCOUNTS: count.pipe(z.int().min(20)),
  ANVIL_TIMEOUT_MS: count,
  ANVIL_RETRIES: z.string().regex(/^\d+$/).transform(Number).pipe(z.int().nonnegative()),
  ANVIL_RETRY_BACKOFF_MS: count,
  ANVIL_STATE_INTERVAL_SECONDS: count,
  ANVIL_PRUNE_HISTORY: count,
  ANVIL_COMPUTE_UNITS_PER_SECOND: count,
  DEMO_RPC_PORT: port,
  DEMO_SERIAL_RPC: flag,
  DEMO_RPC_POST_WRITE_DELAY_MS: z.string().regex(/^\d+$/).transform(Number).pipe(z.int().min(0).max(10000)),
  DEMO_RPC_READ_CONCURRENCY: count.pipe(z.int().max(16)),
  DEMO_BASE_PRECOMPILES: flag,
  DEMO_INDEXED_PRESET: flag,
  DEMO_ANVIL_HOST: z.enum(["0.0.0.0", "127.0.0.1"]),
  RPC_URL: z.string(),
  FUSION_BASE_FORK_FILE: z.string().refine(isAbsolute),
});

export function anvilSettings(env: NodeJS.ProcessEnv, mode: "legacy" | "indexed-fork" = "legacy") {
  if (env.APP_ENV !== undefined) {
    if (env.APP_ENV !== "dev" && env.APP_ENV !== "stage" && !(mode === "indexed-fork" && env.APP_ENV === "demo"))
      return err("INVALID_SETTING APP_ENV");
    if (env.DEMO_ANVIL_HOST !== "127.0.0.1") return err("INVALID_SETTING DEMO_ANVIL_HOST");
    const archive = URL.parse(env.BASE_FORK_UPSTREAM_RPC_URL ?? "");
    if (!archive || (archive.protocol !== "https:" && !(env.APP_ENV === "dev" && archive.protocol === "http:")))
      return err("INVALID_SETTING BASE_FORK_UPSTREAM_RPC_URL");
  }
  const parsed = schema.safeParse(env);
  if (!parsed.success) return err("INVALID_SETTING " + String(parsed.error.issues[0]?.path[0]));
  const settings = parsed.data;
  if (mode === "indexed-fork" && (!env.APP_ENV || settings.DEMO_SERIAL_RPC !== "1" ||
      settings.DEMO_RPC_PORT !== 8545 || settings.ANVIL_INTERNAL_PORT !== 18567))
    return err("INVALID_INDEXED_FORK_QUEUE");
  if (settings.RPC_URL !== "http://127.0.0.1:" + settings.DEMO_RPC_PORT) return err("RPC_URL_INVALID");
  if (settings.DEMO_SERIAL_RPC === "1" && settings.ANVIL_INTERNAL_PORT === settings.DEMO_RPC_PORT)
    return err("ANVIL_PORT_CONFLICT");
  return ok(settings);
}

export function cacheHome(
  settings: z.infer<typeof schema>,
  pin: { blockNumber: number; blockHash: string; upstreamChainId: number },
) {
  try {
    const build = execFileSync("anvil", ["--version"], { encoding: "utf8", timeout: 5000 });
    const key = createHash("sha256")
      .update(
        JSON.stringify([
          1,
          pin.upstreamChainId,
          pin.blockNumber,
          pin.blockHash,
          settings.ANVIL_ORIGIN_ID,
          settings.DEMO_BASE_PRECOMPILES,
          build,
        ]),
      )
      .digest("hex");
    return ok(join(settings.ANVIL_CACHE_ROOT, key));
  } catch {
    return err("ANVIL_VERSION_UNAVAILABLE");
  }
}
