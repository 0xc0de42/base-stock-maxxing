import { ok } from "@fusion/catalog-contracts";
import { bootstrap } from "../bootstrap";
import { loadGatewayEnv } from "../config/env";
import { gatewayService } from "./service";

bootstrap("gateway", loadGatewayEnv(process.env), async (config, logger) => ok(gatewayService(config, logger)));
