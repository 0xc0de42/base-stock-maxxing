"use client";
import { BrowserProvider, getAddress, type Eip1193Provider, type Signer } from "ethers";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Address } from "./types";

type InjectedProvider = Eip1193Provider & {
  on?: (name: string, handler: (...args: unknown[]) => void) => void;
  removeListener?: (name: string, handler: (...args: unknown[]) => void) => void;
};
export interface WalletPort {
  account?: Address; chainId?: number; available: boolean; connected: boolean; wrongNetwork: boolean;
  connect(): Promise<void>; disconnect(): void; switchChain(): Promise<void>; signer(): Promise<Signer>;
}
export function useWallet(chainId = 8453, localWalletRpc?: string): WalletPort {
  const [account, setAccount] = useState<Address>();
  const [connectedChain, setConnectedChain] = useState<number>();
  const [available, setAvailable] = useState(false);
  const injected = useRef<InjectedProvider | undefined>(undefined);
  const accountRef = useRef<Address | undefined>(undefined);
  const versions = useRef({ accounts: 0, chain: 0 });
  const disconnected = useRef(false);
  const publishAccount = useCallback((value: unknown) => {
    const address = Array.isArray(value) && value[0] ? getAddress(value[0]) as Address : undefined;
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
      if (active) setConnectedChain(Number(value));
    };
    const disconnect = () => {
      versions.current.accounts++; versions.current.chain++;
      if (active) { publishAccount([]); setConnectedChain(undefined); }
    };
    ethereum.on?.("accountsChanged", accounts); ethereum.on?.("chainChanged", chain); ethereum.on?.("disconnect", disconnect);
    const initial = { ...versions.current };
    void ethereum.request({ method: "eth_accounts" }).then(value => {
      if (active && initial.accounts === versions.current.accounts) accounts(value);
    }).catch(() => {});
    void ethereum.request({ method: "eth_chainId" }).then(value => {
      if (active && initial.chain === versions.current.chain) chain(value);
    }).catch(() => {});
    return () => { active = false; ethereum.removeListener?.("accountsChanged", accounts); ethereum.removeListener?.("chainChanged", chain); ethereum.removeListener?.("disconnect", disconnect); };
  }, [publishAccount]);
  const connect = useCallback(async () => {
    const ethereum = injected.current;
    if (!ethereum) throw new Error("Open this app in a wallet browser, or install an Ethereum wallet extension.");
    disconnected.current = false;
    const request = ++versions.current.accounts;
    const accounts = await ethereum.request({ method: "eth_requestAccounts" });
    if (request === versions.current.accounts && !disconnected.current) publishAccount(accounts);
    const chainVersion = versions.current.chain;
    const chain = await ethereum.request({ method: "eth_chainId" });
    if (chainVersion === versions.current.chain) setConnectedChain(Number(chain));
  }, [publishAccount]);
  const disconnect = useCallback(() => {
    disconnected.current = true; versions.current.accounts++; publishAccount([]);
  }, [publishAccount]);
  const switchChain = useCallback(async () => {
    const ethereum = injected.current;
    if (!ethereum) throw new Error("Connect an Ethereum wallet first.");
    try { await ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: `0x${chainId.toString(16)}` }] }); }
    catch (error) {
      if ((error as { code?: number }).code !== 4902) throw error;
      const id = `0x${chainId.toString(16)}`;
      const network = chainId === 8453 ? { chainName: "Base", rpcUrls: ["https://mainnet.base.org"], blockExplorerUrls: ["https://basescan.org"] }
        : chainId === 31337 && localWalletRpc ? { chainName: "Local Base fork", rpcUrls: [localWalletRpc] } : undefined;
      if (!network) throw new Error(`Add chain ${chainId} to your wallet with your local node's RPC URL, then switch network.`);
      await ethereum.request({ method: "wallet_addEthereumChain", params: [{ chainId: id, ...network, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 } }] });
      await ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: id }] });
    }
    const chainVersion = versions.current.chain;
    const chain = await ethereum.request({ method: "eth_chainId" });
    if (chainVersion === versions.current.chain) setConnectedChain(Number(chain));
  }, [chainId, localWalletRpc]);
  const signer = useCallback(async () => {
    const ethereum = injected.current, expected = accountRef.current;
    if (!ethereum || !expected || disconnected.current) throw new Error("Connect your wallet before continuing.");
    if (Number(await ethereum.request({ method: "eth_chainId" })) !== chainId) throw new Error("Wallet is on the wrong network.");
    const accounts = await ethereum.request({ method: "eth_accounts" }) as string[];
    if (!accounts[0] || getAddress(accounts[0]) !== getAddress(expected)) throw new Error("Wallet account changed. Refresh and prepare again.");
    return new BrowserProvider(ethereum, "any").getSigner(expected);
  }, [chainId]);
  return { account, chainId: connectedChain, available, connected: !!account, wrongNetwork: !!account && connectedChain !== chainId, connect, disconnect, switchChain, signer };
}
