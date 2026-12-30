import type { Server } from "node:http";
import { join } from "node:path";
import { ok, type Result } from "@fusion/catalog-contracts";
import { listenUnix, type SocketError } from "../../../packages/http/src/unix";
import type { Logger } from "../config/logger";
import { allowsStatusRead } from "../indexing/fork-policy";
import { fusionListener } from "./listener";
import { rejected, statusRead, type StatusHandlers } from "./routes/product";

export const statusRoles = ["health", "runtime", "deployment"] as const;
export type StatusRole = (typeof statusRoles)[number];

interface StatusSocket {
  path: string;
  server: Server;
}

/** The deployment provisions each mount. Never create a missing directory in the container. */
export async function openStatusSocket(
  root: string,
  role: StatusRole,
  groups: Set<number>,
  handlers: StatusHandlers,
  logger: Logger,
): Promise<Result<StatusSocket, SocketError>> {
  const directory = join(root, role);
  const path = join(directory, "api.sock");
  let ready = false;
  const server = fusionListener(logger, async (request, _response, signal) => {
    const target = request.url ?? "";
    if (
      !ready ||
      !allowsStatusRead(role, request.method ?? "", target) ||
      request.headers.authorization !== undefined ||
      request.headers["transfer-encoding"] !== undefined ||
      Number(request.headers["content-length"] ?? 0) !== 0
    )
      return rejected(404);
    return statusRead(target, handlers, signal);
  });

  const opened = await listenUnix(server, path, groups);
  if (opened.kind === "error") return opened;
  ready = true;
  return ok({ server, path });
}
