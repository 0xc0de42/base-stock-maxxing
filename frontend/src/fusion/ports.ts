import type { Address, Backend, Params } from "./core";

/** Host services required by the view; no chain SDK or provider types cross this boundary. */
export interface Wallet {
  available?: boolean;
  address?: Address;
  isConnected: boolean;
  isWrongNetwork: boolean;
  accounts?: Address[];
  selectAccount?(address: Address): Promise<void>;
  requestAccounts?(): Promise<void>;
  localWalletRpc?: string;
  addLocalNetwork?(): Promise<void>;
  connect(): unknown;
  switchChain(): Promise<unknown>;
}
export interface QuickBuyIntent {
  factory?: Address;
  token: Address;
  symbol: string;
  amount: string;
  slippage: string;
}
export interface QuickBuyReview {
  intent: QuickBuyIntent;
  quote: import("./index/types").IndexQuote;
  confirm(): void;
  cancel(): void;
}
export interface QuickBuyPort {
  review?: QuickBuyReview;
  supports(factory: Address | undefined): boolean;
  buy(intent: QuickBuyIntent): void;
  busy: boolean;
  feedback?: { token: Address; account?: Address; message: string; error?: boolean };
  confirmations: number;
  lastFill?: { token: Address; block: number };
}
export interface FusionRuntime {
  /** Read-only hosts expose a reason before the view offers wallet or write actions. */
  interaction?: {
    kind: "readonly";
    reason: string;
    /** Valid detail-link scopes for a display-only host; these do not configure data clients. */
    portfolioScopes?: readonly import("./assets/views").AssetDeploymentScope[];
  };
  launchpads?: {
    selected: import("./live/types").Venue;
    options: Array<{ venue: import("./live/types").Venue; label: string; available: boolean; reason?: string }>;
    select(venue: import("./live/types").Venue): void;
  };
  resolveMarket?(market: import("./live/types").LiveMarket, snapshot: import("./live/types").LiveSnapshot):
    { backend: import("./live/backend").LiveBackend; snapshot: import("./live/types").LiveSnapshot } | undefined;
  quickBuy?: QuickBuyPort;
  backend: Backend;
  liveBackend?: import("./live/backend").LiveBackend;
  indexClient?: import("./index/client").IndexClient;
  /** Earlier portfolios retain their original settlement client. Launches use indexClient. */
  previousIndexClient?: import("./index/client").IndexClient;
  previousVaultClients?: readonly import("./index/client").IndexClient[];
  /** Plan B combined launch and portfolio reads. Absent in A3 runtimes. */
  combined?: import("./combined/types").CombinedPort;
  indexSigner?: () => Promise<import("ethers").Signer>;
  indexSession?: () => Promise<{ account: Address; isCurrent(): boolean }>;
  wallet: Wallet;
  i18n: { locale?: string; t(key: string, fallback?: string, params?: Params): string };
  notify: {
    success(message: string): void;
    error(message: string): void;
    warning(message: string): void;
    info(message: string): void;
  };
}

