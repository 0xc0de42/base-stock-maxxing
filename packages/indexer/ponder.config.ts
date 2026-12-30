import { createConfig, factory } from "ponder";
import { escrowEvents, executorEvents, factoryEvents, nativeEvents, vaultEvents } from "./src/events.js";
import { activeExecutor } from "./src/sources.js";
import { localTransport } from "./src/transport.js";
import { parseIndexerSettings } from "./settings.js";
import { verifySources } from "./src/deployment.js";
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

const verified = settings.mode === "local" ? await verifySources(settings) : undefined;
if (verified?.kind === "error") {
  console.error(verified.error.code);
  process.exit(1);
}
export const bindingHead = verified?.value;

const bounds = {
  startBlock: settings.startBlock,
  ...(settings.endBlock.kind === "some" ? { endBlock: settings.endBlock.value } : {}),
};
const sources = settings.mode === "local" ? settings.sources : [];
const deposits = sources.filter((item) => item.issuanceModel !== "native");
const addresses = settings.mode === "local" ? deposits.map((item) => item.contracts.factory) : [settings.factory];
const depositBounds = {
  ...bounds,
  startBlock: deposits.length ? Math.min(...deposits.map((item) => item.deploymentBlock)) : bounds.startBlock,
};
const v5 = deposits.filter((item) => item.executionVersion === 5);
const native = sources.find((item) => item.issuanceModel === "native");
export const executor = activeExecutor(sources);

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
      rpc: localTransport(settings),
      cacheRpcRequests: false,
      reorgWindow: 180,
    },
  },
  contracts: {
    FusionFactory: {
      chain: "local",
      abi: factoryEvents,
      address: addresses,
      includeTransactionReceipts: settings.mode === "fixture",
      ...depositBounds,
    },
    // Empty per-chain maps omit disabled filters entirely.
    Vault: {
      chain: settings.mode === "local" ? "local" : {},
      abi: vaultEvents,
      address: factory({ address: addresses, event: factoryEvents[0], parameter: "vault", ...depositBounds }),
      ...depositBounds,
    },
    Escrow: {
      chain: v5.length ? { local: { ...bounds, startBlock: Math.min(...v5.map((item) => item.deploymentBlock)) } } : {},
      abi: escrowEvents,
    },
    NativeFactory: {
      chain: native
        ? { local: { ...bounds, address: native.contracts.factory, startBlock: native.deploymentBlock } }
        : {},
      abi: nativeEvents,
    },
    LocalExecutor: {
      chain: executor ? { local: { ...bounds, address: executor.executor, startBlock: executor.deploymentBlock } } : {},
      abi: executorEvents,
    },
  },
  blocks: { Local: { chain: "local", interval: 1, ...bounds } },
});
