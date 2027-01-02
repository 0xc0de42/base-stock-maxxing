import { createAssetLoadHandler } from "../assets/http.js";
import { createAssetLoadService, type Snapshot } from "../assets/load.js";
import { createAssetLoadServiceV2, createLoadSession } from "../assets/loadV2.js";
import type { Logger } from "../config/logger.js";
import { createIndexedCatalog } from "./catalog.js";
import type { IndexedFeatures } from "./features.js";
import { inventory, sharedSources } from "./inventory.js";
import { currentReviewBlock } from "./review.js";

/** One set of opaque cursor capabilities per API instance. Overlapping requests
 * share running source reads, and each one rechecks its own verified checkpoint
 * before it replies. No request inherits another's cancellation signal. */
export function indexedAssets(logger: Logger): IndexedFeatures["assets"] {
  const catalog = createIndexedCatalog();
  const load = new Map<string, Snapshot>();
  const trending = new Map<string, Snapshot>();
  const session = createLoadSession();
  const sources = sharedSources();
  return async (ctx, operation, request) => {
    const source = inventory(ctx, sources);
    const response =
      operation === "catalog"
        ? await catalog(ctx, source, request)
        : await createAssetLoadHandler(
            operation === "trending"
              ? { mode: "trending", v1: createAssetLoadService(source.read, Date.now, trending) }
              : {
                  mode: "load",
                  v1: createAssetLoadService(source.read, Date.now, load),
                  v2: createAssetLoadServiceV2(source.read, { logger, session }),
                },
          )(request);
    if (!response.ok) return response;
    const current = await currentReviewBlock(ctx);
    if (current.kind === "error") return Response.json({ code: "INDEX_UNAVAILABLE" }, { status: 503 });
    if (!current.value || source.expired()) return Response.json({ code: "STALE_CURSOR" }, { status: 409 });
    return response;
  };
}
