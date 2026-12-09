import type { Address, Backend, Params } from "./core";

/** Host services required by the view; no chain SDK or provider types cross this boundary. */
export interface Wallet {
  address?: Address;
  isConnected: boolean;
  isWrongNetwork: boolean;
  connect(): unknown;
  switchChain(): Promise<unknown>;
}
export interface FusionRuntime {
  backend: Backend;
  liveBackend?: import("./live/backend").LiveBackend;
  wallet: Wallet;
  i18n: { locale?: string; t(key: string, fallback?: string, params?: Params): string };
  notify: {
    success(message: string): void;
    error(message: string): void;
    warning(message: string): void;
    info(message: string): void;
  };
}
