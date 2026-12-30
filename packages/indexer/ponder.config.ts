import { createConfig } from "ponder";
import { factoryEvents } from "./src/creation.js";
import { factoryTransport } from "./src/transport.js";
import { parseIndexerSettings } from "./settings.js";
import { verifyAnchor } from "./anchor.js";

const parsed = parseIndexerSettings(process.env);
if (parsed.kind === "error") {
  console.error(parsed.error.code, parsed.error.fields.join(", "));
  process.exit(1);
}

export const settings = parsed.value;
const anchor = await verifyAnchor(settings);
if (anchor.kind === "error") {
  console.error(anchor.error.code);
  process.exit(1);
}

const bounds = {
  startBlock: settings.startBlock,
  ...(settings.endBlock.kind === "some" ? { endBlock: settings.endBlock.value } : {}),
};

export default createConfig({
  database: {
    kind: "postgres",
    connectionString: settings.databaseUrl,
    // Ponder reserves two internal connections and splits the rest between
    // indexing, sync and read-only queries.
    poolConfig: { max: 11, connectionTimeoutMillis: 5000 },
  },
  chains: {
    local: {
      id: 31337,
      rpc: factoryTransport(settings.rpcUrl, settings.factory),
      cacheRpcRequests: false,
      reorgWindow: 180,
    },
  },
  contracts: {
    FusionFactory: {
      chain: "local",
      abi: factoryEvents,
      address: settings.factory,
      includeTransactionReceipts: true,
      ...bounds,
    },
  },
  blocks: { Local: { chain: "local", interval: 1, ...bounds } },
});
