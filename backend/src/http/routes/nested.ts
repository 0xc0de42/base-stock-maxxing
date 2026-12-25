import type { IncomingMessage, ServerResponse } from "node:http";
import type { createNestedHandler, nestedOperation } from "../../nested/http";
import { parseJson } from "../../decode";
import { sendJson } from "../reply";

type NestedHandler = ReturnType<typeof createNestedHandler>;
export type NestedOperation = NonNullable<ReturnType<typeof nestedOperation>>;

/**
 * POST /api/v1/nested/catalog and /api/v1/nested/simulate. The work is
 * cancelled when the client disconnects.
 */
export async function serveNested(
  request: IncomingMessage,
  response: ServerResponse,
  operation: NestedOperation,
  body: Buffer,
  nested: NestedHandler,
): Promise<void> {
  const controller = new AbortController();
  response.once("close", () => controller.abort());
  const input = parseJson(body.toString("utf8"));
  const valid =
    request.headers["content-type"]?.split(";")[0].trim() === "application/json" &&
    request.headers["sec-fetch-site"] !== "cross-site" &&
    input.kind === "some";
  const result = valid
    ? await nested(operation, input.value, controller.signal)
    : { status: 400, body: { code: "INVALID_QUERY" } };
  sendJson(response, result.status, result.body);
}
