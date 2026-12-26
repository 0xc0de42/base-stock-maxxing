"use client";
import { useRef, useState } from "react";
import type { FusionRuntime } from "../ports";
import type { Ui, WalletView } from "./context";
import { startWalletAction } from "./walletAction";

/** Fusion's community channels for the side menu. A channel without an account yet has no button. */
export function useWalletActions({ wallet, notify }: FusionRuntime, t: Ui["t"]) {
  const walletView: WalletView = {
    accounts: wallet.accounts,
    selectAccount: wallet.selectAccount,
    requestAccounts: wallet.requestAccounts,
    addLocalNetwork: wallet.addLocalNetwork,
    localWalletRpc: wallet.localWalletRpc,
    address: wallet.address,
    isConnected: wallet.isConnected,
    isWrongNetwork: wallet.isWrongNetwork,
  };
  const connectionPending = useRef(false);
  const [connecting, setConnecting] = useState(false);
  const connectWallet = async () => {
    if (connectionPending.current) return;
    connectionPending.current = true;
    setConnecting(true);
    try {
      await wallet.connect(); // expected: The wallet may reject connection. Show the localized warning without exposing wallet details.
    } catch {
      notify.warning(t("wallet.connectUnavailable"));
    } finally {
      connectionPending.current = false;
      setConnecting(false);
    }
  };
  const switchWalletNetwork = async () => {
    try {
      await wallet.switchChain(); // expected: The wallet may refuse the network switch. Keep the current network and show the warning.
    } catch {
      notify.warning(t("wallet.switchUnavailable"));
    }
  };
  const connect = () => startWalletAction("connect", connectWallet);
  const switchNetwork = () => startWalletAction("switch-network", switchWalletNetwork);
  return { walletView, connecting, connect, switchNetwork };
}
