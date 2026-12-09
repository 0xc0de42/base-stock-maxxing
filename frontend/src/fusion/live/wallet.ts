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
export function useWallet(chainId = 8453): WalletPort {
  const [account, setAccount] = useState<Address>();
  const [connectedChain, setConnectedChain] = useState<number>();
  const [available, setAvailable] = useState(false);
  const injected = useRef<InjectedProvider | undefined>(undefined);
  const accountRef = useRef<Address | undefined>(undefined);
  accountRef.current = account;
  const disconnected = useRef(false);
  useEffect(() => {
    const ethereum = (window as unknown as { ethereum?: InjectedProvider }).ethereum;
    injected.current = ethereum;
    setAvailable(!!ethereum);
    if (!ethereum) return;
    let active = true;
    const accounts = (...args: unknown[]) => {
      if (!active || disconnected.current) return;
      const list = args[0] as string[];
      setAccount(list?.[0] ? getAddress(list[0]) as Address : undefined);
    };
    const chain = (...args: unknown[]) => { if (active) setConnectedChain(Number(args[0])); };
    const disconnect = () => { if (active) { setAccount(undefined); setConnectedChain(undefined); } };
    void Promise.all([ethereum.request({ method: "eth_accounts" }), ethereum.request({ method: "eth_chainId" })])
      .then(([a, c]) => { accounts(a); chain(c); }).catch(disconnect);
    ethereum.on?.("accountsChanged", accounts); ethereum.on?.("chainChanged", chain); ethereum.on?.("disconnect", disconnect);
    return () => { active = false; ethereum.removeListener?.("accountsChanged", accounts); ethereum.removeListener?.("chainChanged", chain); ethereum.removeListener?.("disconnect", disconnect); };
  }, []);
  const connect = useCallback(async () => {
    const ethereum = injected.current;
    if (!ethereum) throw new Error("Open this app in a wallet browser, or install an Ethereum wallet extension.");
    disconnected.current = false;
    const accounts = await ethereum.request({ method: "eth_requestAccounts" }) as string[];
    const chain = await ethereum.request({ method: "eth_chainId" });
    setConnectedChain(Number(chain)); setAccount(accounts[0] ? getAddress(accounts[0]) as Address : undefined);
  }, []);
  const disconnect = useCallback(() => { disconnected.current = true; accountRef.current = undefined; setAccount(undefined); }, []);
  const switchChain = useCallback(async () => {
    const ethereum = injected.current;
    if (!ethereum) throw new Error("Connect an Ethereum wallet first.");
    try { await ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: `0x${chainId.toString(16)}` }] }); }
    catch (error) {
      if (chainId !== 8453 || (error as { code?: number }).code !== 4902) throw error;
      await ethereum.request({ method: "wallet_addEthereumChain", params: [{ chainId: "0x2105", chainName: "Base", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: ["https://mainnet.base.org"], blockExplorerUrls: ["https://basescan.org"] }] });
      await ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x2105" }] });
    }
    setConnectedChain(Number(await ethereum.request({ method: "eth_chainId" })));
  }, [chainId]);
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
