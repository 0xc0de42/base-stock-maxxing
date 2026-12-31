// APIs deliberately injected by Playwright fixtures. These are not application globals.
export interface TransactionEnvelope {
  from: string;
  to: string;
  chainId?: string;
  data?: string;
  value?: string;
  gas?: string;
  gasPrice?: string;
  nonce?: string;
}
export type WalletRequest =
  | { method: "eth_sendTransaction"; params: [TransactionEnvelope] }
  | {
      method: "wallet_switchEthereumChain" | "wallet_addEthereumChain";
      params: [{ chainId: string }];
    }
  | {
      method:
        | "wallet_requestPermissions"
        | "eth_accounts"
        | "eth_requestAccounts"
        | "eth_chainId"
        | "eth_blockNumber"
        | "eth_call"
        | "eth_estimateGas"
        | "eth_feeHistory"
        | "eth_gasPrice"
        | "eth_maxPriorityFeePerGas"
        | `eth_get${string}`;
      params?: unknown[];
    };
export type WalletListener = (value: unknown) => void;
export interface FixtureWallet {
  request(request: WalletRequest): Promise<unknown>;
  on?(event: string, listener: WalletListener): unknown;
  removeListener?(event: string, listener: WalletListener): unknown;
}
export interface ScrollObservation {
  startY: number;
  minY: number;
  maxY: number;
  endY: number;
  clicks: number;
  loaderAppearances: number;
  detached: boolean;
  displayedBlock?: string;
}
declare global {
  interface RequestInit {
    duplex?: "half";
  }
  interface Window {
    ethereum: FixtureWallet;
    hydrated: boolean;
    indexChangeAccount(account: string): void;
    originalChangeAccount(account: string): void;
    __switchTestAccount(): void;
    __switchTestChain(): void;
    selectAccount(index: number): void;
    selectChain(chain: string): void;
    disconnectTestWallet(): void;
    changeAccount(account: string): void;
    changeWallet(event: string, value: unknown): number;
    walletMethods: string[];
    /** The wallet RPC address of a test deployment (discover-rpc.browser.mts). */
    testDeploymentRpc?: string;
    requests: WalletRequest[];
    quickBuyRequests: string[];
    indexWallet(request: WalletRequest): Promise<unknown>;
    originalWallet(request: WalletRequest): Promise<unknown>;
    requestLocalWallet(request: WalletRequest): Promise<unknown>;
    localWallet(request: WalletRequest): Promise<unknown>;
    __localRpc(method: string, params: unknown[]): Promise<unknown>;
    m1Wallet(request: WalletRequest): Promise<unknown>;
    testWallet(request: WalletRequest): Promise<unknown>;
    w3Wallet(request: WalletRequest): Promise<unknown>;
    t2Wallet(request: WalletRequest): Promise<unknown>;
    t3Wallet(request: WalletRequest): Promise<unknown>;
    forkWalletRequest(request: WalletRequest): Promise<unknown>;
    w1Observation(): ScrollObservation;
    x1ActivityStates: string[];
    calls: number;
    runIndexQuickBuy: typeof import("../../frontend/src/fusion/index/quickBuy").runIndexQuickBuy;
    buy(): Promise<unknown>;
    buyWith(amount: string, slippage: string): void;
    confirmApproval(value?: unknown): void;
    replace(value?: unknown): void;
    revokeSecond(): void;
    __mxRow: HTMLElement;
  }
}
