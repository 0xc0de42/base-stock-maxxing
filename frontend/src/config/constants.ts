/** Fixed values that are not settings, and that the browser may see. Settings are in `env.ts` and `publicEnv.ts`. */

// Chains
/** Base mainnet: the chain that every listed asset and launch belongs to. */
export const BASE_CHAIN_ID = 8453;
/** The local Anvil fork of Base, where the demo contracts are deployed. */
export const ANVIL_CHAIN_ID = 31337;
/** The chains a deployment may be on. */
export const SUPPORTED_CHAIN_IDS: readonly number[] = [BASE_CHAIN_ID, ANVIL_CHAIN_ID];

// Server routes: how long a route waits for the service behind it
/** Catalog, asset, nested index and route check reads. The gateway gives up on them after 45 seconds too. */
export const CATALOG_UPSTREAM_TIMEOUT_MS = 45_000;
/** The deployment that the catalog server runs with. */
export const RUNTIME_UPSTREAM_TIMEOUT_MS = 25_000;
/** Reading or storing an index's name and picture. */
export const IDENTITY_UPSTREAM_TIMEOUT_MS = 25_000;
/** The proof that an approval was removed. The page waits `STAGE_REPAIR_TIMEOUT_MS`, one second longer. */
export const APPROVAL_PROOF_UPSTREAM_TIMEOUT_MS = 14_000;
/** Pinning launch metadata at Pinata. */
export const METADATA_PIN_TIMEOUT_MS = 30_000;

// Page requests: how long the browser waits. The first three outlast `CATALOG_UPSTREAM_TIMEOUT_MS`, so that the
// route's own answer arrives before the page gives up.
/** Asset data from `/api/v1/load`. */
export const ASSET_LOAD_TIMEOUT_MS = 46_000;
/** The nested index catalog and its simulation. */
export const NESTED_REQUEST_TIMEOUT_MS = 47_000;
/** Whether a basket's asset can be traded. */
export const ROUTE_CHECK_TIMEOUT_MS = 47_000;
/** Preparing a Clanker launch. */
export const LAUNCH_PREPARE_TIMEOUT_MS = 55_000;
/** The approval proof on the hosted demo. */
export const STAGE_REPAIR_TIMEOUT_MS = 15_000;
/** The approval proof on a local fork. */
export const LOCAL_REPAIR_TIMEOUT_MS = 5_000;
/** One token's metadata file, for its picture in the portfolio. */
export const TOKEN_METADATA_TIMEOUT_MS = 5_000;

// Polling: how often the page reads again
/** The full market snapshot, used when unified asset data is off. */
export const MARKET_SNAPSHOT_POLL_MS = 15_000;
/** The live backend's snapshot. */
export const LIVE_SNAPSHOT_POLL_MS = 60_000;
/** Prices and volumes that are read from the chain. */
export const MARKET_STATS_POLL_MS = 10_000;
/** Transactions that were sent and still have no result. */
export const TRANSACTION_RECOVERY_POLL_MS = 15_000;
/** The clock behind the ages and countdowns on screen. */
export const CLOCK_TICK_MS = 1_000;

// Local forks
/** The disposable fork that runs the strategy contracts. Browser fixtures may use no other. */
export const STRATEGY_RPC = "http://127.0.0.1:18546";

// External services
/** Base's block explorer. Callers add `/address/` or `/tx/` and the hash. */
export const BLOCK_EXPLORER_URL = "https://basescan.org";
/** A token's page at Clanker. Callers add the token's address. Only for links: the backend alone requests Clanker. */
export const CLANKER_TOKEN_PAGE_URL = "https://www.clanker.world/clanker/";
/** The gateway that serves `ipfs://` files. Callers add the content path. */
export const IPFS_GATEWAY_URL = "https://ipfs.io/ipfs/";
/** Where the metadata route pins a launch's metadata. */
export const METADATA_PIN_URL = "https://api.pinata.cloud/pinning/pinJSONToIPFS";

// Launch form
/** The example in each link field. Visitors see this text. */
export const LAUNCH_LINK_EXAMPLES = {
  website: "https://",
  twitter: "https://x.com/…",
  telegram: "https://t.me/…",
  github: "https://github.com/…",
  youtube: "https://youtube.com/…",
  debox: "https://debox.pro/…",
};
