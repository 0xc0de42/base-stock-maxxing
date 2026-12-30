import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Result } from "@fusion/catalog-contracts";
import type { Logger } from "../config/logger";
import type { UnexpectedError } from "../unexpected";
import { JSON_NO_STORE, send, sendFailure } from "./reply";

type Route = (
  request: IncomingMessage,
  response: ServerResponse,
  signal: AbortSignal,
) => Promise<Result<Response, UnexpectedError>>;

const headers = { ...JSON_NO_STORE, "x-content-type-options": "nosniff" };

export function fusionListener(logger: Logger, route: Route): Server {
  const serve = (request: IncomingMessage, response: ServerResponse) => {
    const controller = new AbortController();
    const timeout = setTimeout(() => {
      controller.abort();
      sendFailure(response, 504, { code: "TIMEOUT" }, { ...headers, connection: "close" });
    }, 45_000);
    response.once("close", () => {
      clearTimeout(timeout);
      controller.abort();
    });

    function fail(cause: unknown) {
      if (controller.signal.aborted) return;
      logger.error("fusion.http.unexpected", { name: cause instanceof Error ? cause.name : "unknown" });
      sendFailure(response, 500, { code: "INTERNAL_ERROR" }, { ...headers, connection: "close" });
    }

    async function dispatch() {
      const result = await route(request, response, controller.signal);
      if (result.kind === "error") return fail(result.error.cause);
      const body = await result.value.text();
      if (controller.signal.aborted) return;
      const reply = server.listening && request.complete ? headers : { ...headers, connection: "close" };
      send(response, result.value.status, body, reply);
    }
    dispatch().catch(fail);
  };

  const server = createServer({ maxHeaderSize: 16_384 }, serve);
  // Node otherwise acknowledges an upload before checking the service identity.
  server.on("checkContinue", serve);
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;
  return server;
}

/** Stop admitting connections now. Let requests finish up to the configured deadline. */
export async function closeListeners(servers: readonly Server[], timeoutMs: number): Promise<void> {
  const deadline = setTimeout(() => {
    for (const server of servers) server.closeAllConnections();
  }, timeoutMs);
  try {
    await Promise.all(
      servers.map(
        (server) =>
          new Promise<void>((resolve) => {
            if (!server.listening) return resolve();
            server.close(() => resolve());
          }),
      ),
    );
  } finally {
    clearTimeout(deadline);
  }
}
