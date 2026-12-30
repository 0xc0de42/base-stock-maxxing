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

// Server routes: the largest body a route reads, from the browser and from the service behind it
/** A query of the asset lists, or a request about nested indexes. */
export const CATALOG_REQUEST_MAX_BYTES = 16_384;
/** A route check, which names three addresses, and the answer to it. */
export const ROUTE_CHECK_UPSTREAM_MAX_BYTES = 1_024;
/** Asset lists, and nested indexes with their simulation. */
export const ASSET_UPSTREAM_MAX_BYTES = 8_000_000;
/** The older catalog and the health check. */
export const CATALOG_UPSTREAM_MAX_BYTES = 2_000_000;
/** The deployment that the catalog server runs with. */
export const RUNTIME_UPSTREAM_MAX_BYTES = 1_000_000;
/** An index's name and picture. The gateway stores at most 5 MiB and passes on at most 8 MB. */
export const IDENTITY_UPSTREAM_MAX_BYTES = 8_000_000;
/** The answer to an upload: the address of the stored identity, about 150 bytes. */
export const IDENTITY_STORED_UPSTREAM_MAX_BYTES = 16_384;
/** The proof that an approval was removed, about 700 bytes. */
export const APPROVAL_PROOF_UPSTREAM_MAX_BYTES = 16_384;
/** A batch of chain reads. The gateway passes on at most 8 MB, and the local app's node has no limit of its own. */
export const RPC_UPSTREAM_MAX_BYTES = 32_000_000;

// Page requests: how long the browser waits. The first three outlast `CATALOG_UPSTREAM_TIMEOUT_MS`, so that the
// route's own answer arrives before the page gives up.
/** Asset data from `/api/v1/load`. */
export const ASSET_LOAD_TIMEOUT_MS = 46_000;
/** The nested index catalog and its simulation. */
export const NESTED_REQUEST_TIMEOUT_MS = 47_000;
/** Whether a basket's asset can be traded. */
export const ROUTE_CHECK_TIMEOUT_MS = 47_000;
/** The approval proof on the hosted demo. */
export const STAGE_REPAIR_TIMEOUT_MS = 15_000;
/** The approval proof on a local fork. */
export const LOCAL_REPAIR_TIMEOUT_MS = 5_000;
/** Storing an index's name and picture. The route waits up to 50 seconds for its two requests to the gateway, and the
 * rest is for sending up to 5 MiB over a slow connection. */
export const IDENTITY_UPLOAD_TIMEOUT_MS = 300_000;
/** The deployment that the page starts with. */
export const APP_CONFIGURATION_TIMEOUT_MS = 20_000;

// Page requests: the largest reply the browser reads, well above what the app's own routes send
/** Asset data. The route reads at most 8 MB from the service behind it. */
export const ASSET_LOAD_MAX_BYTES = 16_000_000;
/** The nested index catalog and its simulation. The route reads at most 8 MB here too. */
export const NESTED_REPLY_MAX_BYTES = 16_000_000;
/** The route check: a status with a block or a reason, about 100 bytes. */
export const ROUTE_CHECK_MAX_BYTES = 16_000;
/** The approval proof, about 700 bytes. The route reads at most 16,384 bytes from the gateway. */
export const APPROVAL_PROOF_MAX_BYTES = 64_000;
/** The answer to an upload: the address of the stored identity, about 150 bytes, or the reason it was refused. */
export const IDENTITY_STORED_MAX_BYTES = 64_000;
/** The deployment that the page starts with. The route reads at most 1 MB from the gateway. */
export const APP_CONFIGURATION_MAX_BYTES = 2_000_000;

// Polling: how often the page reads again
/** Transactions that were sent and still have no result. */
export const TRANSACTION_RECOVERY_POLL_MS = 15_000;
/** The clock behind the ages and countdowns on screen. */
export const CLOCK_TICK_MS = 1_000;

// Local forks

// External services
/** Base's public node. Only for a wallet that does not know Base yet: the app reads through its own server. */
export const BASE_PUBLIC_RPC_URL = "https://mainnet.base.org";
/** Base's block explorer. Callers add `/address/` or `/tx/` and the hash. */
export const BLOCK_EXPLORER_URL = "https://basescan.org";
/** A token's page at Clanker. Callers add the token's address. Only for links: the backend alone requests Clanker. */
export const CLANKER_TOKEN_PAGE_URL = "https://www.clanker.world/clanker/";
/** Opens a prepared post on X. Callers add the text and link. */
export const X_POST_URL = "https://x.com/intent/post";
/** The gateway that serves `ipfs://` files. Callers add the content path. */
export const IPFS_GATEWAY_URL = "https://ipfs.io/ipfs/";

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
