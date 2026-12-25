"use client";
import { BrowserProvider, getAddress, type Eip1193Provider, type Signer } from "ethers";
import { useCallback, useEffect, useRef, useState } from "react";
import { ANVIL_CHAIN_ID, BASE_CHAIN_ID } from "../../config/constants";
import type { Address } from "./types";

const ACTIVE_ACCOUNT_KEY = "fusion.wallet.active";

type InjectedProvider = Eip1193Provider & {
  on?: (name: string, handler: (...args: unknown[]) => void) => void;
  removeListener?: (name: string, handler: (...args: unknown[]) => void) => void;
};
export class QuickBuyWalletChanged extends Error {
  constructor() {
    super("Wallet account or network changed. Select Buy again.");
  }
}
export interface WalletPort {
  account?: Address;
  chainId?: number;
  available: boolean;
  connected: boolean;
  wrongNetwork: boolean;
  accounts: Address[];
  selectAccount(address: Address): Promise<void>;
  requestAccounts(): Promise<void>;
  prepareQuickBuy(): Promise<{ account: Address; isCurrent(): boolean }>;
  connect(): Promise<void>;
  disconnect(): void;
  switchChain(addFirst?: boolean): Promise<void>;
  signer(): Promise<Signer>;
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
  const publishAccount = useCallback((value: unknown, preferred?: string) => {
    const authorized: Address[] = Array.isArray(value) ? value.map((a) => getAddress(a) as Address) : [];
    const address = authorized.find((a) => a === preferred) ?? authorized[0];
    try {
      if (address && address !== authorized[0])
        sessionStorage.setItem(ACTIVE_ACCOUNT_KEY, JSON.stringify([authorized[0], address]));
      else sessionStorage.removeItem(ACTIVE_ACCOUNT_KEY);
    } catch {
      /* Browser storage may be unavailable. */
    }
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
      if (active && !disconnected.current) publishAccount(value);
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
    ethereum.on?.("accountsChanged", accounts);
    ethereum.on?.("chainChanged", chain);
    ethereum.on?.("disconnect", disconnect);
    const initial = { ...versions.current };
    void ethereum
      .request({ method: "eth_accounts" })
      .then((value) => {
        if (!active || initial.accounts !== versions.current.accounts || disconnected.current) return;
        let preferred: string | undefined;
        try {
          const saved = JSON.parse(sessionStorage.getItem(ACTIVE_ACCOUNT_KEY) ?? "null");
          if (Array.isArray(value) && value[0] && Array.isArray(saved) && saved[0] === getAddress(value[0]))
            preferred = saved[1];
        } catch {
          /* Use the wallet’s current account. */
        }
        publishAccount(value, preferred);
      })
      .catch(() => {});
    void ethereum
      .request({ method: "eth_chainId" })
      .then((value) => {
        if (active && initial.chain === versions.current.chain) chain(value);
      })
      .catch(() => {});
    return () => {
      active = false;
      ethereum.removeListener?.("accountsChanged", accounts);
      ethereum.removeListener?.("chainChanged", chain);
      ethereum.removeListener?.("disconnect", disconnect);
    };
  }, [publishAccount, publishChain]);
  const connectAccount = useCallback(async () => {
    const ethereum = injected.current;
    if (!ethereum) throw new Error("Open this app in a wallet browser, or install an Ethereum wallet extension.");
    disconnected.current = false;
    const request = ++versions.current.accounts;
    const accounts = await ethereum.request({ method: "eth_requestAccounts" });
    if (request === versions.current.accounts && !disconnected.current) publishAccount(accounts);
    const chainVersion = versions.current.chain;
    const chain = await ethereum.request({ method: "eth_chainId" });
    if (chainVersion === versions.current.chain) publishChain(Number(chain));
    return Array.isArray(accounts) && accounts[0] ? getAddress(accounts[0]) : undefined;
  }, [publishAccount, publishChain]);
  const connect = useCallback(async () => {
    await connectAccount();
  }, [connectAccount]);
  const selectAccount = useCallback(
    async (address: Address) => {
      const ethereum = injected.current;
      if (!ethereum || disconnected.current) return;
      const revision = ++versions.current.accounts;
      const authorized = (await ethereum.request({ method: "eth_accounts" })) as string[];
      if (revision !== versions.current.accounts || disconnected.current) return;
      publishAccount(authorized, address);
      if (!authorized.some((a) => getAddress(a) === address))
        throw new Error("This account is no longer connected in your wallet.");
    },
    [publishAccount],
  );
  const requestAccounts = useCallback(async () => {
    const ethereum = injected.current;
    if (!ethereum || disconnected.current) return;
    try {
      await ethereum.request({ method: "wallet_requestPermissions", params: [{ eth_accounts: {} }] });
    } catch (error) {
      const code = (error as { code?: number }).code;
      if (code === 4001 || code === 4100) return;
      if (code === 4200 || code === -32601)
        throw new Error("Open your wallet and connect the account you want to use on this site.");
      throw error;
    }
    if (disconnected.current) return;
    const revision = ++versions.current.accounts;
    const authorized = await ethereum.request({ method: "eth_accounts" });
    if (revision === versions.current.accounts && !disconnected.current) publishAccount(authorized);
  }, [publishAccount]);
  const disconnect = useCallback(() => {
    disconnected.current = true;
    versions.current.accounts++;
    publishAccount([]);
  }, [publishAccount]);
  const switchChain = useCallback(
    async (addFirst = false) => {
      const ethereum = injected.current;
      if (!ethereum) throw new Error("Connect an Ethereum wallet first.");
      if (chainId !== ANVIL_CHAIN_ID) throw new Error("Expected the local Base fork.");
      const id = `0x${chainId.toString(16)}`;
      const switchNetwork = () => ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: id }] });
      const addNetwork = async () => {
        const network = localWalletRpc ? { chainName: "Local Base fork", rpcUrls: [localWalletRpc] } : undefined;
        if (!network)
          throw new Error(`Add chain ${chainId} to your wallet with your local node's RPC URL, then switch network.`);
        await ethereum.request({
          method: "wallet_addEthereumChain",
          params: [{ chainId: id, ...network, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 } }],
        });
      };
      if (addFirst) await addNetwork();
      try {
        await switchNetwork();
      } catch (error) {
        if (addFirst || (error as { code?: number }).code !== 4902) throw error;
        await addNetwork();
        await switchNetwork();
      }
      const chainVersion = versions.current.chain;
      const chain = await ethereum.request({ method: "eth_chainId" });
      if (chainVersion === versions.current.chain) publishChain(Number(chain));
    },
    [chainId, localWalletRpc, publishChain],
  );
  const prepareQuickBuy = useCallback(async () => {
    let account = accountRef.current;
    let revision = identity.current;
    if (!account) {
      const requested = await connectAccount();
      account = accountRef.current;
      if (!account) throw new Error("Connect a wallet to buy this token.");
      if (account !== requested || identity.current !== revision + 1) throw new QuickBuyWalletChanged();
      revision = identity.current;
    }
    if (network.current !== chainId) await switchChain();
    const networkRevision = versions.current.chain;
    const isCurrent = () =>
      accountRef.current === account &&
      identity.current === revision &&
      network.current === chainId &&
      networkRevision === versions.current.chain &&
      !disconnected.current;
    if (!isCurrent()) throw new QuickBuyWalletChanged();
    return { account, isCurrent };
  }, [chainId, connectAccount, switchChain]);
  const signer = useCallback(async () => {
    const ethereum = injected.current,
      expected = accountRef.current;
    if (!ethereum || !expected || disconnected.current) throw new Error("Connect your wallet before continuing.");
    if (Number(await ethereum.request({ method: "eth_chainId" })) !== chainId)
      throw new Error("Wallet is on the wrong network.");
    const accounts = (await ethereum.request({ method: "eth_accounts" })) as string[];
    if (expected !== accountRef.current || !accounts.some((address) => getAddress(address) === expected))
      throw new Error("Wallet account changed. Refresh and prepare again.");
    return new BrowserProvider(ethereum, "any", { cacheTimeout: -1 }).getSigner(expected);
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
