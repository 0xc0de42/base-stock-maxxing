import { localRpc } from "../../../packages/fusion-read/src/runtimeConfig";
import { projectBasketHistory } from "./basketHistory";
import { none, nestedCatalogRequestSchema, ok, type AssetRow } from "@fusion/catalog-contracts";
import type { BackendEnv } from "../config/env";
import type { Logger } from "../config/logger";
import type { BasePin } from "../../../packages/fusion-read/src/baseFork";
import { probeChild, type Admission } from "./childProbe";
import { loadDepositDeployment } from "./deployment";
import { createFusionReader, rpcProvider, type FusionCollection, type SpotCache } from "./fusion";
import { matchesForkInstance } from "./indexedFork";
import { catalogPage } from "./nestedPage";
export { catalogPage } from "./nestedPage";

const unavailable = { status: 503, body: { code: "UNAVAILABLE" } };
const stale = { status: 409, body: { code: "STALE_CURSOR" } };
const key = (r: AssetRow) => r.identity.address.toLowerCase();
const basket = (r: AssetRow) => (r.extension.kind === "fusion" ? r.extension.basket : undefined);

export function createNestedCatalogService(
  config: BackendEnv,
  pin: BasePin,
  logger: Logger,
  projectHistory?: (collection: FusionCollection) => Promise<FusionCollection>,
) {
  let busy = false;
  const snapshots: SpotCache = new Map();
  const probes = new Map<string, Admission>();
  let scope = "";
  let lastPage:
    | { query: string; collection: FusionCollection; admissions: Map<string, Admission>; tokens: Set<string> }
    | undefined;
  return async (input: unknown) => {
    const parsed = nestedCatalogRequestSchema.safeParse(input);
    if (!parsed.success) return { status: 400, body: { code: "INVALID_QUERY" } };
    const q = parsed.data;
    if (busy) return unavailable;
    busy = true;
    const provider = rpcProvider(config);
    try {
      const loaded = await loadDepositDeployment(config, pin);
      if (loaded.kind === "error") return unavailable;
      const manifest = loaded.value;
      if (
        manifest.issuanceModel !== "clanker-vault" ||
        manifest.routePolicyVersion !== 1 ||
        !localRpc(config.RPC_URL) ||
        manifest.contracts.factory.toLowerCase() !== q.factory.toLowerCase()
      )
        return unavailable;
      if (!(await matchesForkInstance(provider, manifest.instance))) return stale;
      const head = await provider.getBlock("latest");
      if (!head?.hash || (q.block && head.hash !== q.block.hash)) return stale;
      const identity = JSON.stringify([manifest, head.hash]);
      if (identity !== scope) {
        snapshots.clear();
        probes.clear();
        lastPage = undefined;
        scope = identity;
      }
      // Continuations use the same ranking even if a later scan can fill more gaps.
      const query = JSON.stringify({ ...q, offset: 0, block: undefined });
      if (q.offset > 0) {
        if (lastPage?.query !== query || head.hash !== lastPage.collection.checkpoint?.hash) return stale;
        return catalogPage(q, lastPage.collection, lastPage.admissions, lastPage.tokens);
      }
      const signal = AbortSignal.timeout(30000);
      const search = q.search.trim().toLowerCase();
      const priority = [search, ...q.selected];
      const read = createFusionReader(manifest, provider, { pin, logger, images: async () => none(), snapshots });
      const result = await read(AbortSignal.timeout(q.kind === "picker" ? 15000 : 32000), "metrics", priority);
      if (result.kind === "error") return result.error.code === "BLOCK_REPLACED" ? stale : unavailable;
      const block = result.value.checkpoint;
      if (!block || (signal.aborted && !result.value.rows.length)) return unavailable;
      if (head.hash !== block.hash) return stale;
      const collection = projectHistory
        ? await projectHistory(result.value)
        : q.kind === "markets"
          ? await projectBasketHistory(result.value, manifest, provider, { file: config.FUSION_HISTORY_FILE, logger })
          : result.value;
      const admissions = new Map<string, Admission>(),
        tokens = new Set<string>();
      if (q.kind === "picker") {
        const registered = new Set(collection.rows.map(key));
        const selected = new Set(q.selected.map((a) => a.toLowerCase()));
        for (const address of selected) {
          if (!registered.has(address) && collection.enumeration === "complete") tokens.add(address);
        }
        const candidates = collection.rows
          .filter(
            (row) =>
              (selected.has(key(row)) ||
                (search.startsWith("0x")
                  ? key(row) === search
                  : [row.metadata.name, row.metadata.symbol].some((v) => v.toLowerCase().includes(search)))) &&
              row.extension.kind === "fusion" &&
              row.extension.factory?.toLowerCase() === q.factory.toLowerCase() &&
              basket(row)?.composition === "standard",
          )
          .values();
        const unread: { vault: string; error: unknown }[] = [];
        await Promise.all(
          Array.from({ length: 2 }, async () => {
            for (const row of candidates) {
              if (signal.aborted) {
                admissions.set(key(row), "unknown");
                break;
              }
              const count = selected.size + (selected.has(key(row)) ? 0 : 1);
              const probeKey = count + ":" + key(row);
              const saved = probes.get(probeKey);
              const probed = saved ? ok(saved) : await probeChild(row, { manifest, provider, block, count, signal });
              if (probed.kind === "error") unread.push({ vault: key(row), error: probed.error.cause });
              const result = probed.kind === "ok" ? probed.value : "unknown";
              if (result !== "unknown" && probes.size < 20000) probes.set(probeKey, result);
              admissions.set(key(row), result);
            }
          }),
        );
        if (unread.length)
          logger.warn("catalog.admission.partial", {
            factory: manifest.contracts.factory,
            count: unread.length,
            ...unread[0],
          });
      }
      if (
        (await provider.getBlock("latest"))?.hash !== block.hash ||
        !(await matchesForkInstance(provider, manifest.instance))
      )
        return stale;
      lastPage = { query, collection, admissions, tokens };
      return catalogPage(q, collection, admissions, tokens);
    } catch (error) {
      logger.warn("catalog.nested.failed", { kind: q.kind, error });
      return unavailable;
    } finally {
      busy = false;
      provider.destroy();
    }
  };
}
