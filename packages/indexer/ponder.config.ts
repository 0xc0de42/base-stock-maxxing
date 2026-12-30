import { createConfig } from "ponder";
import { parseAbi } from "viem";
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
      rpc: settings.rpcUrl,
      cacheRpcRequests: false,
      reorgWindow: 180,
    },
  },
  contracts: {
    FusionFactory: {
      chain: "local",
      abi: parseAbi([
        "event PortfolioCreated(address indexed creator, address indexed vault, address indexed token, uint256 shares, uint256 spent)",
      ]),
      address: settings.factory,
      includeTransactionReceipts: true,
      ...bounds,
    },
  },
  blocks: { Local: { chain: "local", interval: 1, ...bounds } },
});
