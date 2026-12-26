import type { Address, Backend, Params } from "./core";
import type { WalletAnswer, WalletSession } from "./live/walletFailure";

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
  quickBuy?: QuickBuyPort;
  backend: Backend;
  indexClient: import("./index/client").IndexClient;
  /** Earlier portfolios retain their original settlement client. Launches use indexClient. */
  previousIndexClient?: import("./index/client").IndexClient;
  previousVaultClients?: readonly import("./index/client").IndexClient[];
  /** Plan B combined launch and portfolio reads. Absent in A3 runtimes. */
  combined?: import("./combined/types").CombinedPort;
  indexSigner?: () => Promise<WalletAnswer<import("ethers").Signer>>;
  indexSession?: () => Promise<WalletAnswer<WalletSession>>;
  wallet: Wallet;
  i18n: { locale?: string; t(key: string, fallback?: string, params?: Params): string };
  notify: {
    success(message: string): void;
    error(message: string): void;
    warning(message: string): void;
    info(message: string): void;
  };
}
