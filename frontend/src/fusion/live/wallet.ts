"use client";
import { ok } from "@fusion/catalog-contracts";
import { BrowserProvider, getAddress, type Signer } from "ethers";
import { useCallback, useEffect, useRef, useState } from "react";
import { BASE_CHAIN_ID, BASE_PUBLIC_RPC_URL, BLOCK_EXPLORER_URL } from "../../config/constants";
import { logger } from "../../config/logger";
import {
  announcedAccounts,
  askWallet,
  authorizedAccounts,
  hasWalletCode,
  offersAccount,
  readWallet,
  WALLET_CODE,
  watchWallet,
  type InjectedProvider,
} from "./injectedWallet";
import type { Address } from "./types";
import { refuseWallet, requestFailed, type WalletAnswer, type WalletSession } from "./walletFailure";

const ACTIVE_ACCOUNT_KEY = "fusion.wallet.active";

const walletChanged = () => refuseWallet("WALLET_CHANGED", "Wallet account or network changed. Select Buy again.");

export interface WalletPort {
  account?: Address;
  chainId?: number;
  available: boolean;
  connected: boolean;
  wrongNetwork: boolean;
  accounts: Address[];
  selectAccount(address: Address): Promise<WalletAnswer<void>>;
  requestAccounts(): Promise<WalletAnswer<void>>;
  prepareQuickBuy(): Promise<WalletAnswer<WalletSession>>;
  connect(): Promise<WalletAnswer<void>>;
  disconnect(): void;
  switchChain(addFirst?: boolean): Promise<WalletAnswer<void>>;
  /** Asks the wallet for its network and accounts again, right before something is signed. */
  signer(): Promise<WalletAnswer<Signer>>;
}
/** What a wallet needs to add the app's chain. A fork has no public node, so without its RPC there is nothing to add. */
export function walletNetwork(chainId: number, localWalletRpc?: string) {
  if (chainId === BASE_CHAIN_ID)
    return { chainName: "Base", rpcUrls: [BASE_PUBLIC_RPC_URL], blockExplorerUrls: [BLOCK_EXPLORER_URL] };
  return localWalletRpc ? { chainName: "Local Base fork", rpcUrls: [localWalletRpc] } : undefined;
}

export function useWallet(chainId = BASE_CHAIN_ID, localWalletRpc?: string): WalletPort {
  const [accounts, setAccounts] = useState<Address[]>([]);
  const [account, setAccount] = useState<Address>();
  const [connectedChain, setConnectedChain] = useState<number>();
  const [available, setAvailable] = useState(false);
  const injected = useRef<InjectedProvider | undefined>(undefined);
  const accountRef = useRef<Address | undefined>(undefined);
  const versions = useRef({ accounts: 0, chain: 0 });
  const disconnected = useRef(false);
  const identity = useRef(0);
  const network = useRef<number | undefined>(undefined);
  const publishChain = useCallback((chain: number | undefined) => {
    network.current = chain;
    setConnectedChain(chain);
  }, []);
  const publishAccount = useCallback((authorized: Address[], preferred?: string) => {
    const address = authorized.find((a) => a === preferred) ?? authorized[0];
    try {
      if (address && address !== authorized[0])
        sessionStorage.setItem(ACTIVE_ACCOUNT_KEY, JSON.stringify([authorized[0], address]));
      else sessionStorage.removeItem(ACTIVE_ACCOUNT_KEY);
      // expected: storage is optional. Without it, a reload starts with the wallet's first account.
    } catch {}
    setAccounts(authorized);
    if (accountRef.current !== address) identity.current++;
    accountRef.current = address;
    setAccount(address);
  }, []);
  useEffect(() => {
    const ethereum = (window as unknown as { ethereum?: InjectedProvider }).ethereum;
    injected.current = ethereum;
    setAvailable(!!ethereum);
    if (!ethereum) return;
    let active = true;
    const accounts = (value: unknown) => {
      versions.current.accounts++;
      if (active && !disconnected.current) publishAccount(announcedAccounts(value));
    };
    const chain = (value: unknown) => {
      versions.current.chain++;
      if (active) publishChain(Number(value));
    };
    const disconnect = () => {
      versions.current.accounts++;
      versions.current.chain++;
      if (active) {
        publishAccount([]);
        publishChain(undefined);
      }
    };
    const stopWatching = watchWallet(ethereum, { accountsChanged: accounts, chainChanged: chain, disconnect });
    const initial = { ...versions.current };
    readWallet(ethereum, "eth_accounts", (value) => {
      if (!active || initial.accounts !== versions.current.accounts || disconnected.current) return;
      const authorized = authorizedAccounts(value);
      if (authorized.kind === "error") {
        logger.warn("wallet.read.failed", { method: "eth_accounts", error: authorized.error.cause });
        return;
      }
      let preferred: string | undefined;
      try {
        const saved = JSON.parse(sessionStorage.getItem(ACTIVE_ACCOUNT_KEY) ?? "null");
        if (Array.isArray(value) && value[0] && Array.isArray(saved) && saved[0] === getAddress(value[0]))
          preferred = saved[1];
        // expected: a saved choice that can't be read counts as none, and the wallet's first account is used.
      } catch {}
      publishAccount(authorized.value, preferred);
    });
    readWallet(ethereum, "eth_chainId", (value) => {
      if (active && initial.chain === versions.current.chain) chain(value);
    });
    return () => {
      active = false;
      stopWatching();
    };
  }, [publishAccount, publishChain]);
  /** Asks for the network, unless the wallet announces a newer one in the meantime. */
  const readChain = useCallback(
    async (ethereum: InjectedProvider): Promise<WalletAnswer<void>> => {
      const version = versions.current.chain;
      const chain = await askWallet(ethereum, "eth_chainId");
      if (chain.kind === "error") return chain;
      if (version === versions.current.chain) publishChain(Number(chain.value));
      return ok(undefined);
    },
    [publishChain],
  );
  /** The accounts that the visitor connected. An event during the request may have published others. */
  const connectAccounts = useCallback(async (): Promise<WalletAnswer<Address[]>> => {
    const ethereum = injected.current;
    if (!ethereum)
      return refuseWallet("NO_WALLET", "Open this app in a wallet browser, or install an Ethereum wallet extension.");
    disconnected.current = false;
    const request = ++versions.current.accounts;
    const answer = await askWallet(ethereum, "eth_requestAccounts");
    if (answer.kind === "error") return answer;
    const authorized = authorizedAccounts(answer.value);
    if (authorized.kind === "error") return authorized;
    if (request === versions.current.accounts && !disconnected.current) publishAccount(authorized.value);
    const chain = await readChain(ethereum);
    return chain.kind === "error" ? chain : authorized;
  }, [publishAccount, readChain]);
  const connect = useCallback(async (): Promise<WalletAnswer<void>> => {
    const connected = await connectAccounts();
    return connected.kind === "error" ? connected : ok(undefined);
  }, [connectAccounts]);
  const selectAccount = useCallback(
    async (address: Address): Promise<WalletAnswer<void>> => {
      const ethereum = injected.current;
      if (!ethereum || disconnected.current) return ok(undefined);
      const revision = ++versions.current.accounts;
      const answer = await askWallet(ethereum, "eth_accounts");
      if (answer.kind === "error") return answer;
      if (revision !== versions.current.accounts || disconnected.current) return ok(undefined);
      const authorized = authorizedAccounts(answer.value);
      if (authorized.kind === "error") return authorized;
      publishAccount(authorized.value, address);
      if (!authorized.value.includes(address))
        return refuseWallet("ACCOUNT_UNAVAILABLE", "This account is no longer connected in your wallet.");
      return ok(undefined);
    },
    [publishAccount],
  );
  const requestAccounts = useCallback(async (): Promise<WalletAnswer<void>> => {
    const ethereum = injected.current;
    if (!ethereum || disconnected.current) return ok(undefined);
    const permitted = await askWallet(ethereum, "wallet_requestPermissions", [{ eth_accounts: {} }]);
    if (permitted.kind === "error") {
      // A visitor who declines keeps the account they had.
      if (hasWalletCode(permitted.error, WALLET_CODE.rejectedByUser, WALLET_CODE.unauthorized)) return ok(undefined);
      if (hasWalletCode(permitted.error, WALLET_CODE.unsupportedMethod, WALLET_CODE.methodNotFound))
        return refuseWallet("UNSUPPORTED", "Open your wallet and connect the account you want to use on this site.");
      return permitted;
    }
    if (disconnected.current) return ok(undefined);
    const revision = ++versions.current.accounts;
    const answer = await askWallet(ethereum, "eth_accounts");
    if (answer.kind === "error") return answer;
    if (revision !== versions.current.accounts || disconnected.current) return ok(undefined);
    const authorized = authorizedAccounts(answer.value);
    if (authorized.kind === "error") return authorized;
    publishAccount(authorized.value);
    return ok(undefined);
  }, [publishAccount]);
  const disconnect = useCallback(() => {
    disconnected.current = true;
    versions.current.accounts++;
    publishAccount([]);
  }, [publishAccount]);
  const switchChain = useCallback(
    async (addFirst = false): Promise<WalletAnswer<void>> => {
      const ethereum = injected.current;
      if (!ethereum) return refuseWallet("NO_WALLET", "Connect an Ethereum wallet first.");
      const id = `0x${chainId.toString(16)}`;
      const switchNetwork = () => askWallet(ethereum, "wallet_switchEthereumChain", [{ chainId: id }]);
      const addNetwork = async (): Promise<WalletAnswer<unknown>> => {
        const network = walletNetwork(chainId, localWalletRpc);
        if (!network)
          return refuseWallet(
            "NETWORK_UNKNOWN",
            `Add chain ${chainId} to your wallet with your local node's RPC URL, then switch network.`,
          );
        return askWallet(ethereum, "wallet_addEthereumChain", [
          { chainId: id, ...network, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 } },
        ]);
      };
      if (addFirst) {
        const added = await addNetwork();
        if (added.kind === "error") return added;
      }
      let switched = await switchNetwork();
      if (switched.kind === "error" && !addFirst && hasWalletCode(switched.error, WALLET_CODE.unknownChain)) {
        const added = await addNetwork();
        if (added.kind === "error") return added;
        switched = await switchNetwork();
      }
      return switched.kind === "error" ? switched : readChain(ethereum);
    },
    [chainId, localWalletRpc, readChain],
  );
  const prepareQuickBuy = useCallback(async (): Promise<WalletAnswer<WalletSession>> => {
    let account = accountRef.current;
    let revision = identity.current;
    if (!account) {
      const requested = await connectAccounts();
      if (requested.kind === "error") return requested;
      account = accountRef.current;
      if (!account) return refuseWallet("NOT_CONNECTED", "Connect a wallet to buy this token.");
      if (account !== requested.value[0] || identity.current !== revision + 1) return walletChanged();
      revision = identity.current;
    }
    if (network.current !== chainId) {
      const switched = await switchChain();
      if (switched.kind === "error") return switched;
    }
    const networkRevision = versions.current.chain;
    const isCurrent = () =>
      accountRef.current === account &&
      identity.current === revision &&
      network.current === chainId &&
      networkRevision === versions.current.chain &&
      !disconnected.current;
    if (!isCurrent()) return walletChanged();
    return ok({ account, isCurrent });
  }, [chainId, connectAccounts, switchChain]);
  const signer = useCallback(async (): Promise<WalletAnswer<Signer>> => {
    const ethereum = injected.current,
      expected = accountRef.current;
    if (!ethereum || !expected || disconnected.current)
      return refuseWallet("NOT_CONNECTED", "Connect your wallet before continuing.");
    const chain = await askWallet(ethereum, "eth_chainId");
    if (chain.kind === "error") return chain;
    if (Number(chain.value) !== chainId) return refuseWallet("WRONG_NETWORK", "Wallet is on the wrong network.");
    const accounts = await askWallet(ethereum, "eth_accounts");
    if (accounts.kind === "error") return accounts;
    const offered = offersAccount(accounts.value, expected);
    if (expected !== accountRef.current || (offered.kind === "ok" && !offered.value))
      return refuseWallet("ACCOUNT_CHANGED", "Wallet account changed. Refresh and prepare again.");
    if (offered.kind === "error") return offered;
    try {
      return ok(await new BrowserProvider(ethereum, "any", { cacheTimeout: -1 }).getSigner(expected));
    } catch (error) {
      return requestFailed(error);
    }
  }, [chainId]);
  return {
    account,
    accounts,
    prepareQuickBuy,
    selectAccount,
    requestAccounts,
    chainId: connectedChain,
    available,
    connected: !!account,
    wrongNetwork: !!account && connectedChain !== chainId,
    connect,
    disconnect,
    switchChain,
    signer,
  };
}
