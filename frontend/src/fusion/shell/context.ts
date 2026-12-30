import type { CSSProperties } from "react";
import type { Address, Backend, Params, Snapshot } from "../core";
import type { DesignConfig } from "../design/config";
import type { TokenSnapshotIdentity } from "../live/hostReads";
import type { LaunchCapability } from "../combined/types";
import type { FusionRuntime } from "../ports";

export interface Format {
  price: (value: number) => string;
  qty: (value: number) => string;
  shares: (value: number) => string;
  pct: (value: number, signed?: boolean) => string;
  big: (value: number) => string;
  usd: (value: number) => string;
  int: (value: number) => string;
  /** A large headline amount: grouped, never abbreviated. */
  total: (value: number) => string;
  bps: (value: number) => string;
  duration: (seconds: number) => string;
}

export interface Ui {
  t: (key: string, params?: Params) => string;
  zh: boolean;
  f: Format;
  upText: string;
  downText: string;
  buyClass: string;
  sellClass: string;
  buyFill: CSSProperties;
  sellFill: CSSProperties;
}

export interface WalletView {
  accounts?: Address[];
  selectAccount?(address: Address): Promise<void>;
  requestAccounts?(): Promise<void>;
  localWalletRpc?: string;
  addLocalNetwork?(): Promise<void>;
  address?: Address;
  isConnected: boolean;
  isWrongNetwork: boolean;
}

interface Notify {
  success(message: string): void;
  error(message: string): void;
  warning(message: string): void;
  info(message: string): void;
}

export interface Ctx {
  ui: Ui;
  snap: Snapshot;
  backend: Backend;
  indexClient: FusionRuntime["indexClient"];
  /** Which launch flow this runtime supports; selects the wizard and detail renderers. */
  launch: LaunchCapability;
  indexSigner?: FusionRuntime["indexSigner"];
  indexSession?: FusionRuntime["indexSession"];
  wallet: WalletView;
  notify: Notify;
  now: number;
  refresh: () => Promise<void>;
  connect: () => void;
  switchNetwork: () => void;
  /** Opens a market detail. Unified rows pass their identity; other callers use the shell's chain. */
  open: (token: Address, identity?: TokenSnapshotIdentity) => void;
  /** Marks a market as just launched by this visitor, so its page greets them. */
  onLaunched: (token: Address) => void;
  quickBuy?: FusionRuntime["quickBuy"];
  navStyle: DesignConfig["navStyle"];
}

/** Public catalog reads need a configured deployment, never a fabricated chain or wallet snapshot.
 * Until a successful shell read the list has no trading or detail-opening capability. */
export type DiscoverContext =
  | Ctx
  | (Pick<Ctx, "ui" | "wallet" | "connect" | "now" | "indexClient" | "notify"> & {
      snap: null;
      open?: never;
      quickBuy?: never;
    });
