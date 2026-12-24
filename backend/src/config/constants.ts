/** Fixed values that are not settings. Settings are in `env.ts`. */

// Chains
/** Base mainnet: the chain that every listed asset and launch belongs to. */
export const BASE_CHAIN_ID = 8453 as const;
/** The local Anvil fork of Base, where the demo contracts are deployed. */
export const ANVIL_CHAIN_ID = 31337 as const;

// Gateway listeners and the loopback services behind them
/** Listens for the frontend's service requests. */
export const GATEWAY_SERVICE_PORT = 8080;
/** Listens for wallet RPC requests. */
export const GATEWAY_WALLET_PORT = 8546;
/** Limits the gateway's shutdown. It outlasts a catalog read, which may take 45 seconds. */
export const GATEWAY_SHUTDOWN_TIMEOUT_MS = 50_000;
/** The catalog server, as the gateway reaches it. */
export const CATALOG_UPSTREAM = "http://127.0.0.1:3001";
/** The Anvil node, as the gateway reaches it. */
export const RPC_UPSTREAM = "http://127.0.0.1:8545";

// Gateway authentication: the Vercel team whose deployments may call the service listener
export const VERCEL_OIDC_ISSUER = "https://oidc.vercel.com/gil7788s-projects";
export const VERCEL_OIDC_AUDIENCE = "https://vercel.com/gil7788s-projects";
/** The hosted block explorer, the only browser origin allowed to call the wallet listener. */
export const BLOCK_EXPLORER_ORIGIN = "https://explorer.ethui.dev";

// Local forks
/** The disposable fork that runs the strategy contracts. */
export const STRATEGY_RPC = "http://127.0.0.1:18546";

// External services
/** Clanker's public launch list. Callers add the query. */
export const CLANKER_TOKENS_URL = "https://www.clanker.world/api/tokens";
/** Coinbase's tokenized stock list. The checked-in manifest records it as its source. */
export const COINBASE_STOCKS_URL = "https://api.coinbase.com/v1/tokenized-stocks";
/** The only place a stock icon link may point to. */
export const COINBASE_STOCK_ICONS_URL = "https://api.coinbase.com/v1/tokenized-stocks/images/";
/** Base's public stock list. The checked-in listing records it as its source. */
export const BASE_STOCKS_PAGE = "https://www.base.org/markets/stocks";
/** DEX Screener's Base pairs. Callers add comma-separated pool addresses. */
export const DEX_SCREENER_PAIRS_URL = "https://api.dexscreener.com/latest/dex/pairs/base/";
/** The gateway that serves `ipfs://` images. Callers add the content path. */
export const IPFS_GATEWAY_URL = "https://ipfs.io/ipfs/";
