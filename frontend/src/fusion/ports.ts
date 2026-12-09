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
  token: Address;
  symbol: string;
  amount: string;
  slippage: string;
}
export interface QuickBuyPort {
  buy(intent: QuickBuyIntent): void;
  busy: boolean;
  feedback?: { token: Address; account?: Address; message: string; error?: boolean };
  confirmations: number;
  lastFill?: { token: Address; block: number };
}
export interface FusionRuntime {
  quickBuy?: QuickBuyPort;
  backend: Backend;
  liveBackend?: import("./live/backend").LiveBackend;
  indexClient?: import("./index/client").IndexClient;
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
