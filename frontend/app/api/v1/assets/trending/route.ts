import { createAssetLoadProxy } from "../../../../../src/fusion/catalog/load-proxy";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const POST = createAssetLoadProxy(fetch, "/api/v1/assets/trending");
