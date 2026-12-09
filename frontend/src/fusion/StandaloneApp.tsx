"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { JsonRpcProvider } from "ethers";
import { preloadClankerAssets } from "./useClankerAssets";
import { FusionLoader, FUSION_MOTION_CSS } from "./Brand";
import { FusionView } from "./FusionView";
import { LiveBackend } from "./live/backend";
import { selectedVenueAdapter } from "./live/selectedVenue";
import { originalHost } from "./live/originalHost";
import { useWallet } from "./live/wallet";
import { errorMessage } from "./live/units";
import type { DeploymentManifest } from "./live/types";
import type { FusionRuntime } from "./ports";
import messages from "./i18n.json";

export default function StandaloneApp() {
  const [configuration, setConfiguration] = useState<{ manifest: DeploymentManifest; localWalletRpc?: string }>();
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
      return { manifest: config.manifest as DeploymentManifest, localWalletRpc: config.localWalletRpc as string | undefined };
    };
    void Promise.all([loadConfiguration(), preloadClankerAssets()]).then(([deployment]) => {
      if (!controller.signal.aborted) setConfiguration(deployment);
    }).catch(cause => { if (!controller.signal.aborted) setError(errorMessage(cause)); });
    return () => controller.abort();
  }, [attempt]);
  if (configuration) return <ConfiguredApp {...configuration} />;
  return <main className="grid min-h-screen place-items-center bg-[#070808] p-6 text-white">
    <style>{FUSION_MOTION_CSS}</style>
    <div className="flex max-w-md flex-col items-center gap-5 text-center">
      <FusionLoader className="h-36 w-36" />
      {error ? <><p role="alert">{error}</p><button type="button" onClick={() => setAttempt(value => value + 1)} className="border border-white/30 px-5 py-2">Retry loading</button></>
        : <p role="status">Loading deployment and token lists…</p>}
    </div>
  </main>;
}

function ConfiguredApp({ manifest, localWalletRpc }: { manifest: DeploymentManifest; localWalletRpc?: string }) {
  const wallet = useWallet(manifest.chainId, localWalletRpc);
  const [locale, setLocale] = useState<"en" | "zh">("en");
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
  if (!backend) return null;
  const act = async (action: () => Promise<void>) => {
    try { await action(); } catch (cause) { setNotice(errorMessage(cause)); }
  };
  const runtime: FusionRuntime = {
    backend, liveBackend, wallet: {address: wallet.account, isConnected: wallet.connected, isWrongNetwork: wallet.wrongNetwork,
      connect: () => act(wallet.connect), switchChain: () => act(wallet.switchChain)},
    i18n: {locale, t: (key, fallback, params) => {
      const dictionary: Record<string,string> = messages[locale];
      return Object.entries(params ?? {}).reduce((text, [name,value]) => text.replaceAll(`{${name}}`, String(value)), dictionary[key] ?? fallback ?? key);
    }},
    notify: {success:setNotice, error:setNotice, warning:setNotice, info:setNotice},
  };
  return <>
    <select aria-label="Language" value={locale} onChange={event => setLocale(event.target.value as "en"|"zh")} className="bg-neutral-900 p-1"><option value="en">English</option><option value="zh">中文</option></select>
    <FusionView key={scope} runtime={runtime}/>
    {notice && <div role="status" className="fixed bottom-24 right-4 z-[100] max-w-sm rounded-lg border border-white/20 bg-neutral-900 p-4 text-sm text-white">{notice}<button aria-label="Dismiss notification" onClick={() => setNotice("")} className="ml-4">×</button></div>}
  </>;
}
