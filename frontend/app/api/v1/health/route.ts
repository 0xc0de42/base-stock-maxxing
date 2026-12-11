import { createCatalogProxy } from "../../../../src/fusion/catalog/backend-proxy";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const GET = createCatalogProxy("/api/v1/health");
