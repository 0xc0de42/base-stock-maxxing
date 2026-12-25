"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { JsonRpcProvider } from "ethers";
import { ANVIL_CHAIN_ID } from "../config/constants";
import { logger } from "../config/logger";
import { FusionView, type MarketScope } from "./FusionView";
import { LiveBackend } from "./live/backend";
import { venueAdapter } from "./live/selectedVenue";
import { originalHost } from "./live/originalHost";
import { QuickBuyAlerts, useListQuickBuy } from "./live/QuickBuyAlerts";
import { useWallet } from "./live/wallet";
import { errorMessage } from "./live/units";
import type { DeploymentConfiguration, Venue } from "./live/types";
import { IndexClient } from "./index/client";
import { parseIndexDeployment, type IndexDeployment } from "./index/types";
import { combinedIndexHost } from "./index/combinedHost";
import { indexOriginalHost } from "./index/originalHost";
import { indexDeploymentHost } from "./index/deployments";
import type { FusionRuntime } from "./ports";
import { AppLoaderPage } from "./shell/AppLoader";
import { startupStatusKey } from "./shell/navigation";
import { PageBoundary } from "./shell/PageFailure";
import { RetryButton } from "./ui/RetryButton";
import messages from "./i18n.json";

/** Configuration is a small same-origin read; past this it has failed. */
const CONFIGURATION_TIMEOUT_MS = 20_000;

export default function StandaloneApp() {
  return (
    <PageBoundary section="app">
      <StartedApp />
    </PageBoundary>
  );
}

/** Loads the deployment configuration, then the app for it. */
function StartedApp() {
  const [configuration, setConfiguration] = useState<
    (DeploymentConfiguration | { index: IndexDeployment }) & { localWalletRpc?: string }
  >();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setError("");
    const loadConfiguration = async () => {
      const response = await fetch("/api/config", {
        cache: "no-store",
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(CONFIGURATION_TIMEOUT_MS)]),
      });
      if (!response.ok) throw new Error("Unable to load deployment configuration.");
      const config = await response.json();
      if (!config.configured || !config.manifest)
        throw new Error(config.message || "Deployment configuration is missing.");
      if (config.manifest.issuanceModel === "deposit" || config.manifest.issuanceModel === "clanker-vault")
        return {
          index: parseIndexDeployment(config.manifest),
          localWalletRpc: config.localWalletRpc as string | undefined,
        };
      return {
        schemaVersion: 2 as const,
        defaultVenue: (config.defaultVenue ?? config.manifest.venue) as Venue,
        deployments: config.deployments ?? { [config.manifest.venue]: config.manifest },
        indexDeployment: config.indexDeployment ? parseIndexDeployment(config.indexDeployment) : undefined,
        localWalletRpc: config.localWalletRpc as string | undefined,
      };
    };
    void loadConfiguration()
      .then((deployment) => {
        if (!controller.signal.aborted) setConfiguration(deployment);
      })
      .catch((cause) => {
        if (controller.signal.aborted) return;
        // The cause is for operators. A visitor can only check the connection and try again.
        logger.error("config.failed", { reason: errorMessage(cause) });
        setError(messages.en["load.startFailed"]);
      });
    return () => controller.abort();
  }, [attempt]);
  if (configuration && "index" in configuration)
    return <ConfiguredIndexApp manifest={configuration.index} localWalletRpc={configuration.localWalletRpc} />;
  if (configuration) return <ConfiguredApp {...configuration} />;
  return (
    <main>
      {error ? (
        <AppLoaderPage
          name={messages.en["app.name"]}
          state="failed"
          message={error}
          action={<RetryButton label={messages.en["load.retry"]} onClick={() => setAttempt((value) => value + 1)} />}
        />
      ) : (
        <StartupLoader key={attempt} onRetry={() => setAttempt((value) => value + 1)} />
      )}
    </main>
  );
}

/** Configuration, provider and shell reads share one loader, so startup shows no blank frame or second design. */
function StartupLoader({ onRetry }: { onRetry?: () => void }) {
  // The server renders every address with the same document, so the page's own status follows after hydration.
  const [status, setStatus] = useState<keyof typeof messages.en>("load.starting");
  useEffect(() => setStatus(startupStatusKey(window.location.pathname)), []);
  return (
    <AppLoaderPage
      name={messages.en["app.name"]}
      state="loading"
      status={messages.en[status]}
      slow={{
        status: messages.en["load.slow"],
        action: onRetry && <RetryButton label={messages.en["load.retry"]} onClick={onRetry} />,
      }}
    />
  );
}

/** The same Fusion shell and navigation, with deposit-driven transaction services. */
function ConfiguredIndexApp({ manifest, localWalletRpc }: { manifest: IndexDeployment; localWalletRpc?: string }) {
  const wallet = useWallet(manifest.chainId, localWalletRpc);
  const marketScope = useRef<MarketScope>("all");
  const [notice, setNotice] = useState("");
  const [provider, setProvider] = useState<JsonRpcProvider>();
  useEffect(() => {
    const rpc = new JsonRpcProvider(new URL("/api/rpc", window.location.origin).href, undefined, {
      batchMaxCount: 50,
      cacheTimeout: -1,
    });
    setProvider(rpc);
    return () => rpc.destroy();
  }, []);
  const scope = [
    manifest.chainId,
    manifest.contracts.factory.toLowerCase(),
    wallet.account?.toLowerCase() || "public",
    wallet.chainId ?? "unknown",
  ].join(":");
  const client = useMemo(() => (provider ? new IndexClient(manifest, provider) : undefined), [manifest, provider]);
  const previousIndexClient = useMemo(
    () =>
      provider && manifest.executionVersion !== 2 && manifest.previousIndexDeployment
        ? new IndexClient(manifest.previousIndexDeployment, provider)
        : undefined,
    [manifest, provider],
  );
  const previousVaultClients = useMemo(
    () =>
      provider
        ? (manifest.executionVersion !== 2 ? (manifest.previousVaultDeployments ?? []) : []).map(
            (deployment) => new IndexClient(deployment, provider),
          )
        : [],
    [manifest, provider],
  );
  const backend = useMemo(
    () => (client ? indexDeploymentHost(client, scope, previousIndexClient, ...previousVaultClients) : undefined),
    [client, scope, previousIndexClient, previousVaultClients],
  );
  const { quickBuy, alerts, dismiss } = useListQuickBuy(manifest, provider, wallet, localWalletRpc, [], client, [
    previousIndexClient,
    ...previousVaultClients,
  ]);
  if (!backend || !client) return <StartupLoader />;
  const act = async (action: () => Promise<void>) => {
    try {
      await action();
    } catch (e) {
      setNotice(errorMessage(e));
    }
  };
  const runtime: FusionRuntime = {
    backend,
    quickBuy,
    indexClient: client,
    indexSigner: wallet.signer,
    indexSession: wallet.prepareQuickBuy,
    previousIndexClient,
    previousVaultClients,
    wallet: {
      localWalletRpc,
      available: wallet.available,
      address: wallet.account,
      isConnected: wallet.connected,
      isWrongNetwork: wallet.wrongNetwork,
      accounts: wallet.accounts,
      selectAccount: (address) => act(() => wallet.selectAccount(address)),
      requestAccounts: () => act(wallet.requestAccounts),
      addLocalNetwork:
        manifest.chainId === ANVIL_CHAIN_ID && localWalletRpc && wallet.available
          ? () => act(() => wallet.switchChain(true))
          : undefined,
      connect: () => act(wallet.connect),
      switchChain: () => act(wallet.switchChain),
    },
    i18n: {
      locale: "en",
      t: (key, fallback, params) => {
        const dictionary: Record<string, string> = messages.en;
        const copy = dictionary[key] ?? fallback ?? key;
        return Object.entries(params ?? {}).reduce(
          (text, [name, value]) => text.replaceAll(`{${name}}`, String(value)),
          copy,
        );
      },
    },
    notify: { success: setNotice, error: setNotice, warning: setNotice, info: setNotice },
  };
  return (
    <>
      <PageBoundary section="shell">
        <FusionView
          key={manifest.chainId + ":" + manifest.contracts.factory}
          walletScope={scope}
          runtime={runtime}
          marketScope={marketScope}
        />
      </PageBoundary>
      <QuickBuyAlerts alerts={alerts} dismiss={dismiss} />
      {notice && (
        <div
          role="status"
          className="fixed bottom-24 right-4 z-[100] max-w-sm rounded-lg border border-white/20 bg-neutral-900 p-4 text-sm text-white"
        >
          {notice}
          <button aria-label="Dismiss notification" onClick={() => setNotice("")} className="ml-4">
            ×
          </button>
        </div>
      )}
    </>
  );
}

function ConfiguredApp({
  deployments,
  defaultVenue,
  indexDeployment,
  localWalletRpc,
}: DeploymentConfiguration & { localWalletRpc?: string }) {
  const manifests = useMemo(() => Object.values(deployments), [deployments]);
  const manifest = deployments[defaultVenue]!;
  const wallet = useWallet(manifest.chainId, localWalletRpc);
  const [locale] = useState<"en" | "zh">("en");
  const marketScope = useRef<MarketScope>("all");
  const [notice, setNotice] = useState("");
  const [provider, setProvider] = useState<JsonRpcProvider>();
  useEffect(() => {
    const rpc = new JsonRpcProvider(new URL("/api/rpc", window.location.origin).href, undefined, {
      batchMaxCount: 50,
      cacheTimeout: -1,
    });
    setProvider(rpc);
    return () => rpc.destroy();
  }, []);
  const scope = [
    manifest.chainId,
    manifests
      .map((m) => m.contracts.factory.toLowerCase())
      .sort()
      .join(","),
    wallet.account?.toLowerCase() || "public",
    wallet.chainId ?? "unknown",
  ].join(":");
  const { signer } = wallet;
  const session = useMemo(() => ({ scope }), [scope]);
  const currentSession = useRef<typeof session | null>(session);
  currentSession.current = session;
  useEffect(() => {
    currentSession.current = session;
    return () => {
      if (currentSession.current === session) currentSession.current = null;
    };
  }, [session]);
  const backends = useMemo(() => {
    if (!provider) return [];
    const checkSession = () => {
      if (currentSession.current !== session) throw new Error("Wallet context changed. Prepare the action again.");
    };
    return manifests.map(
      (deployment) =>
        new LiveBackend(
          deployment,
          provider,
          async () => {
            checkSession();
            const result = await signer();
            checkSession();
            return result;
          },
          venueAdapter(deployment.venue),
          manifests,
        ),
    );
  }, [manifests, provider, session, signer]);
  const liveBackend = backends.find((b) => b.manifest.venue === defaultVenue);
  const indexClient = useMemo(
    () => (provider && indexDeployment ? new IndexClient(indexDeployment, provider) : undefined),
    [provider, indexDeployment],
  );
  const backend = useMemo(() => {
    if (!liveBackend) return undefined;
    const legacy = originalHost(liveBackend, scope, backends);
    return indexClient ? combinedIndexHost(legacy, indexOriginalHost(indexClient, scope, backends)) : legacy;
  }, [liveBackend, scope, backends, indexClient]);
  const { quickBuy, alerts, dismiss } = useListQuickBuy(
    manifest,
    provider,
    wallet,
    localWalletRpc,
    manifests,
    indexClient,
  );
  if (!backend) return <StartupLoader />;
  const act = async (action: () => Promise<void>) => {
    try {
      await action();
    } catch (cause) {
      setNotice(errorMessage(cause));
    }
  };
  const runtime: FusionRuntime = {
    backend,
    liveBackend,
    quickBuy,
    indexClient,
    indexSigner: wallet.signer,
    indexSession: wallet.prepareQuickBuy,
    resolveMarket: (market, snapshot) => {
      const owner = backends.find((b) => b.manifest.venue === market.venue);
      const owned = snapshot.deployments?.[market.venue] ?? (snapshot.venue === market.venue ? snapshot : undefined);
      if (
        !owner ||
        !owned ||
        owned.chainId !== owner.manifest.chainId ||
        !owned.markets.some(
          (row) =>
            row.token.address.toLowerCase() === market.token.address.toLowerCase() &&
            row.vault.toLowerCase() === market.vault.toLowerCase(),
        ) ||
        owned.factory.toLowerCase() !== owner.manifest.contracts.factory.toLowerCase() ||
        (market.factory && market.factory.toLowerCase() !== owned.factory.toLowerCase())
      )
        return undefined;
      return { backend: owner, snapshot: owned };
    },
    wallet: {
      available: wallet.available,
      address: wallet.account,
      isConnected: wallet.connected,
      isWrongNetwork: wallet.wrongNetwork,
      accounts: wallet.accounts,
      selectAccount: (address) => act(() => wallet.selectAccount(address)),
      requestAccounts: () => act(wallet.requestAccounts),
      addLocalNetwork:
        manifest.chainId === ANVIL_CHAIN_ID && localWalletRpc && wallet.available
          ? () =>
              act(async () => {
                await wallet.switchChain(true);
                setNotice(
                  `Local Base fork selected. If this network was already saved, verify its active RPC is ${localWalletRpc}.`,
                );
              })
          : undefined,
      connect: () => act(wallet.connect),
      switchChain: () => act(wallet.switchChain),
    },
    i18n: {
      locale,
      t: (key, fallback, params) => {
        const dictionary: Record<string, string> = messages[locale];
        return Object.entries(params ?? {}).reduce(
          (text, [name, value]) => text.replaceAll(`{${name}}`, String(value)),
          dictionary[key] ?? fallback ?? key,
        );
      },
    },
    notify: { success: setNotice, error: setNotice, warning: setNotice, info: setNotice },
  };
  return (
    <>
      <PageBoundary section="shell">
        <FusionView
          key={
            manifest.chainId +
            ":" +
            manifests
              .map((m) => m.contracts.factory)
              .sort()
              .join(":")
          }
          walletScope={scope}
          runtime={runtime}
          marketScope={marketScope}
        />
      </PageBoundary>
      <QuickBuyAlerts alerts={alerts} dismiss={dismiss} />
      {notice && (
        <div
          role="status"
          className="fixed bottom-24 right-4 z-[100] max-w-sm rounded-lg border border-white/20 bg-neutral-900 p-4 text-sm text-white"
        >
          {notice}
          <button aria-label="Dismiss notification" onClick={() => setNotice("")} className="ml-4">
            ×
          </button>
        </div>
      )}
    </>
  );
}
