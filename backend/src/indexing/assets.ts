import { createAssetLoadHandler } from "../assets/http.js";
import { createAssetLoadService, type Snapshot } from "../assets/load.js";
import { createAssetLoadServiceV2, createLoadSession } from "../assets/loadV2.js";
import type { Logger } from "../config/logger.js";
import { createIndexedCatalog } from "./catalog.js";
import type { IndexedFeatures } from "./features.js";
import { inventory } from "./inventory.js";
import { currentReviewBlock } from "./review.js";

/** One set of opaque cursor capabilities per API instance. No request
 * inherits a previous request's database connection or cancellation signal. */
export function indexedAssets(logger: Logger): IndexedFeatures["assets"] {
  const catalog = createIndexedCatalog();
  const load = new Map<string, Snapshot>();
  const trending = new Map<string, Snapshot>();
  const session = createLoadSession();
  return async (ctx, operation, request) => {
    const source = inventory(ctx);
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
