import type { IncomingMessage, ServerResponse } from "node:http";
import type { createNestedHandler, nestedOperation } from "../../nested/http";
import { parseJson } from "../../decode";
import { sendJson } from "../reply";

type NestedHandler = ReturnType<typeof createNestedHandler>;
type NestedOperation = NonNullable<ReturnType<typeof nestedOperation>>;

interface NestedCall {
  operation: NestedOperation;
  body: Buffer;
  handler: NestedHandler;
}

/**
 * POST /api/v1/nested/catalog and /api/v1/nested/simulate. The work is
 * cancelled when the client disconnects.
 */
export async function serveNested(request: IncomingMessage, response: ServerResponse, call: NestedCall): Promise<void> {
  const { operation, body, handler } = call;
  const controller = new AbortController();
  response.once("close", () => controller.abort());
  const input = parseJson(body.toString("utf8"));
  const valid =
    request.headers["content-type"]?.split(";")[0].trim() === "application/json" &&
    request.headers["sec-fetch-site"] !== "cross-site" &&
    input.kind === "some";
  const result = valid
    ? await handler(operation, input.value, controller.signal)
    : { status: 400, body: { code: "INVALID_QUERY" } };
  sendJson(response, result.status, result.body);
}
