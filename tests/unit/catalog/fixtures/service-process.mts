// A child process for bootstrap.test: a small service that starts through the real bootstrap.
// It holds each request until the test sends "respond".
import { createServer, type ServerResponse } from "node:http";
import { err, ok } from "@fusion/catalog-contracts";
import { bootstrap } from "../../../../backend/src/bootstrap.ts";

const port = Number(process.env.TEST_PORT ?? 0);
const shutdownTimeoutMs = Number(process.env.TEST_SHUTDOWN_TIMEOUT_MS ?? 20_000);
const held: ServerResponse[] = [];
const server = createServer((_request, response) => {
  held.push(response);
  process.send?.("held");
});

process.on("message", (message) => {
  switch (message) {
    case "respond":
      for (const response of held) response.end("done");
      break;
    case "reject":
      void Promise.reject(new Error("rejected in the background"));
      break;
    case "throw":
      throw new Error("thrown in a callback");
  }
});

bootstrap("catalog", ok({}), async (_config, logger) => {
  if (process.env.TEST_START === "throws") throw new TypeError("private detail");
  if (process.env.TEST_START === "unexpected") return err({ code: "UNEXPECTED", cause: new TypeError("private detail") });
  return ok({
    servers: [server],
    listen() {
      server.listen(port, "127.0.0.1", () => process.send?.(server.address()));
    },
    async stop() {
      logger.info("fixture.stopped");
      if (process.env.TEST_STOP === "fails") throw new Error("the index did not close");
    },
    shutdownTimeoutMs,
  });
});
