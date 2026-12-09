"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { JsonRpcProvider } from "ethers";
import { preloadClankerAssets } from "./useClankerAssets";
import { FusionLoader, FUSION_MOTION_CSS } from "./Brand";
import { FusionView, type MarketScope } from "./FusionView";
import { LiveBackend } from "./live/backend";
import { selectedVenueAdapter } from "./live/selectedVenue";
import { originalHost } from "./live/originalHost";
import { QuickBuyAlerts, useListQuickBuy } from "./live/QuickBuyAlerts";
import { useWallet } from "./live/wallet";
import { errorMessage } from "./live/units";
import type { DeploymentManifest } from "./live/types";
import type { FusionRuntime } from "./ports";
import messages from "./i18n.json";
import { IndexClient } from "./index/client";
import { parseIndexDeployment, type IndexDeployment } from "./index/types";
import { indexOriginalHost } from "./index/originalHost";

export default function StandaloneApp() {
  const [configuration, setConfiguration] = useState<{ manifest: DeploymentManifest | IndexDeployment; localWalletRpc?: string }>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setError("");
    const loadConfiguration = async () => {
      const response = await fetch("/api/config", { cache: "no-store", signal: controller.signal });
      if (!response.ok) throw new Error("Unable to load deployment configuration.");
      const config = await response.json();
      if (!config.configured || !config.manifest) throw new Error(config.message || "Deployment configuration is missing.");
      return { manifest: config.manifest.issuanceModel === "deposit" ? parseIndexDeployment(config.manifest) : config.manifest as DeploymentManifest,
        localWalletRpc: config.localWalletRpc as string | undefined };
    };
    void Promise.all([loadConfiguration(), preloadClankerAssets()]).then(([deployment]) => {
      if (!controller.signal.aborted) setConfiguration(deployment);
    }).catch(cause => { if (!controller.signal.aborted) setError(errorMessage(cause)); });
    return () => controller.abort();
  }, [attempt]);
  if (configuration) return "issuanceModel" in configuration.manifest
    ? <ConfiguredIndexApp manifest={configuration.manifest} localWalletRpc={configuration.localWalletRpc} />
    : <ConfiguredApp manifest={configuration.manifest} localWalletRpc={configuration.localWalletRpc} />;
  return <main className="grid min-h-screen place-items-center bg-[#070808] p-6 text-white">
    <style>{FUSION_MOTION_CSS}</style>
    <div className="flex max-w-md flex-col items-center gap-5 text-center">
      <FusionLoader className="h-36 w-36" />
      {error ? <><p role="alert">{error}</p><button type="button" onClick={() => setAttempt(value => value + 1)} className="border border-white/30 px-5 py-2">Retry loading</button></>
        : <p role="status">Loading deployment and token lists…</p>}
    </div>
  </main>;
}

/** The same Fusion shell and navigation, with deposit-driven transaction services. */
function ConfiguredIndexApp({ manifest, localWalletRpc }: { manifest: IndexDeployment; localWalletRpc?: string }) {
  const wallet = useWallet(manifest.chainId, localWalletRpc);
  const marketScope = useRef<MarketScope>("all");
  const [notice, setNotice] = useState("");
  const [provider, setProvider] = useState<JsonRpcProvider>();
  useEffect(() => {
    const rpc = new JsonRpcProvider(new URL("/api/rpc", window.location.origin).href, undefined, { batchMaxCount: 50, cacheTimeout: -1 });
    setProvider(rpc);
    return () => rpc.destroy();
  }, []);
  const scope = [manifest.chainId, manifest.contracts.factory.toLowerCase(), wallet.account?.toLowerCase() || "public", wallet.chainId ?? "unknown"].join(":");
  const client = useMemo(() => provider ? new IndexClient(manifest, provider) : undefined, [manifest, provider]);
  const backend = useMemo(() => client ? indexOriginalHost(client, scope) : undefined, [client, scope]);
  if (!backend || !client) return null;
  const act = async (action: () => Promise<void>) => { try { await action(); } catch (e) { setNotice(errorMessage(e)); } };
  const runtime: FusionRuntime = {
    backend, indexClient: client, indexSigner: wallet.signer, indexSession: wallet.prepareQuickBuy,
    wallet: { localWalletRpc, available: wallet.available, address: wallet.account, isConnected: wallet.connected, isWrongNetwork: wallet.wrongNetwork,
      accounts: wallet.accounts, selectAccount: address => act(() => wallet.selectAccount(address)), requestAccounts: () => act(wallet.requestAccounts),
      addLocalNetwork: manifest.chainId === 31337 && localWalletRpc && wallet.available ? () => act(() => wallet.switchChain(true)) : undefined,
      connect: () => act(wallet.connect), switchChain: () => act(wallet.switchChain) },
    i18n: { locale: "en", t: (key, fallback, params) => {
      const dictionary: Record<string, string> = messages.en;
      const copy = key === "hero.body" ? "Bring assets together in a shared vault. Choose your basket and fund it with USDC. Deposits mint proportional shares; redemptions return their backing." : dictionary[key] ?? fallback ?? key;
      return Object.entries(params ?? {}).reduce((text, [name, value]) => text.replaceAll(`{${name}}`, String(value)), copy);
    } },
    notify: { success: setNotice, error: setNotice, warning: setNotice, info: setNotice },
  };
  return <>
    <FusionView key={manifest.chainId + ":" + manifest.contracts.factory} walletScope={scope} runtime={runtime} marketScope={marketScope} />
    {notice && <div role="status" className="fixed bottom-24 right-4 z-[100] max-w-sm rounded-lg border border-white/20 bg-neutral-900 p-4 text-sm text-white">{notice}<button aria-label="Dismiss notification" onClick={() => setNotice("")} className="ml-4">×</button></div>}
  </>;
}

function ConfiguredApp({ manifest, localWalletRpc }: { manifest: DeploymentManifest; localWalletRpc?: string }) {
  const wallet = useWallet(manifest.chainId, localWalletRpc);
  const [locale] = useState<"en" | "zh">("en");
  const marketScope = useRef<MarketScope>("all");
  const [notice, setNotice] = useState("");
  const [provider, setProvider] = useState<JsonRpcProvider>();
  useEffect(() => {
    const rpc = new JsonRpcProvider(new URL("/api/rpc", window.location.origin).href, undefined, { batchMaxCount: 50, cacheTimeout: -1 });
    setProvider(rpc);
    return () => rpc.destroy();
  }, []);
  const scope = [manifest.chainId, manifest.contracts.factory.toLowerCase(), wallet.account?.toLowerCase() || "public", wallet.chainId ?? "unknown"].join(":");
  const { signer } = wallet;
  const session = useMemo(() => ({ scope }), [scope]);
  const currentSession = useRef<typeof session | null>(session);
  currentSession.current = session;
  useEffect(() => {
    currentSession.current = session;
    return () => { if (currentSession.current === session) currentSession.current = null; };
  }, [session]);
  const liveBackend = useMemo(() => {
    if (!provider) return undefined;
    const checkSession = () => {
      if (currentSession.current !== session) throw new Error("Wallet context changed. Prepare the action again.");
    };
    return new LiveBackend(manifest, provider, async () => {
      checkSession();
      const result = await signer();
      checkSession();
      return result;
    }, selectedVenueAdapter);
  }, [manifest, provider, session, signer]);
  const backend = useMemo(() => liveBackend && originalHost(liveBackend, scope), [liveBackend, scope]);
  const { quickBuy, alerts, dismiss } = useListQuickBuy(manifest, provider, wallet, localWalletRpc);
  if (!backend) return null;
  const act = async (action: () => Promise<void>) => {
    try { await action(); } catch (cause) { setNotice(errorMessage(cause)); }
  };
  const runtime: FusionRuntime = {
    backend, liveBackend, quickBuy, wallet: {available: wallet.available, address: wallet.account, isConnected: wallet.connected, isWrongNetwork: wallet.wrongNetwork,
      accounts: wallet.accounts, selectAccount: address => act(() => wallet.selectAccount(address)),
      requestAccounts: () => act(wallet.requestAccounts),
      addLocalNetwork: manifest.chainId === 31337 && localWalletRpc && wallet.available ? () => act(async () => {
        await wallet.switchChain(true);
        setNotice(`Local Base fork selected. If this network was already saved, verify its active RPC is ${localWalletRpc}.`);
      }) : undefined,
      connect: () => act(wallet.connect), switchChain: () => act(wallet.switchChain)},
    i18n: {locale, t: (key, fallback, params) => {
      const dictionary: Record<string,string> = messages[locale];
      return Object.entries(params ?? {}).reduce((text, [name,value]) => text.replaceAll(`{${name}}`, String(value)), dictionary[key] ?? fallback ?? key);
    }},
    notify: {success:setNotice, error:setNotice, warning:setNotice, info:setNotice},
  };
  return <>
    <FusionView key={manifest.chainId + ":" + manifest.contracts.factory} walletScope={scope} runtime={runtime} marketScope={marketScope}/>
    <QuickBuyAlerts alerts={alerts} dismiss={dismiss}/>
    {notice && <div role="status" className="fixed bottom-24 right-4 z-[100] max-w-sm rounded-lg border border-white/20 bg-neutral-900 p-4 text-sm text-white">{notice}<button aria-label="Dismiss notification" onClick={() => setNotice("")} className="ml-4">×</button></div>}
  </>;
}
