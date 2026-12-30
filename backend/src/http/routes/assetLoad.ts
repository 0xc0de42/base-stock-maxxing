import type { ServerResponse } from "node:http";
import { relay } from "../reply";

export type WebHandler = (request: Request) => Promise<Response>;

interface AssetLoadCall {
  url: URL;
  body: Buffer<ArrayBuffer>;
  handler: WebHandler;
}

export async function serveAssetLoad(response: ServerResponse, { url, body, handler }: AssetLoadCall): Promise<void> {
  await relay(response, await handler(new Request(url, { method: "POST", body })));
}
