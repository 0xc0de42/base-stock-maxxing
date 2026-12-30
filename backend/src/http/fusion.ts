import { once } from "node:events";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import type { Server } from "node:http";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import type { JWTVerifyGetKey } from "jose";
import type { FusionHttpSettings } from "../config/fusion";
import type { Logger } from "../config/logger";
import { closeListeners, fusionListener } from "./listener";
import { productRoutes, type FusionHandlers } from "./routes/product";
import { openStatusSocket, statusRoles, type StatusRole } from "./statusSockets";

export type { FusionHandlers };

export interface RunningFusion {
  publicServer: Server;
  sockets: ReadonlyMap<StatusRole, string>;
  stop(): Promise<void>;
}

interface FusionOptions {
  /** A per-profile directory. Defaults to the provisioned mounts in the Fusion container. */
  socketRoot?: string;
  keys?: JWTVerifyGetKey;
}

type StartError = { code: "IDENTITY_UNAVAILABLE" | "API_LISTEN_FAILED" };

/** Start the direct product API with injected, indexed reads. Each private capability fails independently. */
export async function startFusion(
  config: FusionHttpSettings,
  handlers: FusionHandlers,
  logger: Logger,
  options: FusionOptions = {},
): Promise<Result<RunningFusion, StartError>> {
  try {
    await access(config.FUSION_IDENTITY_DIRECTORY, constants.R_OK | constants.W_OK | constants.X_OK);
  } catch (cause) {
    if (cause instanceof Error && "code" in cause) return err({ code: "IDENTITY_UNAVAILABLE" });
    throw cause;
  }

  const root = options.socketRoot ?? "/run/fusion/" + config.APP_ENV;
  const sockets = new Map<StatusRole, string>();
  const groups = new Set<number>();
  const publicServer = fusionListener(logger, productRoutes(config, handlers, logger, options.keys));
  const servers = [publicServer];
  let closing: Promise<void> | undefined;
  const stop = () => (closing ??= closeListeners(servers, config.CATALOG_SHUTDOWN_TIMEOUT_MS));
  try {
    for (const role of statusRoles) {
      const opened = await openStatusSocket(root, role, groups, handlers, logger);
      if (opened.kind === "error") {
        logger.warn("fusion.status.disabled", { role, code: opened.error });
        continue;
      }
      servers.push(opened.value.server);
      sockets.set(role, opened.value.path);
    }
    publicServer.listen(config.CATALOG_PORT, config.CATALOG_HOST);
    await once(publicServer, "listening");
    return ok({ publicServer, sockets, stop });
  } catch (cause) {
    await stop();
    if (cause instanceof Error && "code" in cause) return err({ code: "API_LISTEN_FAILED" });
    throw cause;
  }
}
