"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { err, type Result } from "@fusion/catalog-contracts";
import { JsonRpcProvider } from "ethers";
import { ANVIL_CHAIN_ID } from "../config/constants";
import { logger } from "../config/logger";
import { FusionView, type MarketScope } from "./FusionView";
import { QuickBuyAlerts, useListQuickBuy } from "./live/QuickBuyAlerts";
import { useWallet } from "./live/wallet";
import { errorMessage } from "./live/units";
import { IndexClient } from "./index/client";
import { indexDeploymentHost } from "./index/deployments";
import type { FusionRuntime } from "./ports";
import { readAppConfiguration, type AppConfiguration, type AppConfigurationError } from "./shell/appConfiguration";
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
  const [configuration, setConfiguration] = useState<AppConfiguration>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setError("");
    const loadConfiguration = async (): Promise<Result<AppConfiguration, AppConfigurationError>> => {
      const response = await fetch("/api/config", {
        cache: "no-store",
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(CONFIGURATION_TIMEOUT_MS)]),
      });
      if (!response.ok) return err({ code: "CONFIG_UNAVAILABLE", message: "Unable to load deployment configuration." });
      return readAppConfiguration(await response.json());
    };
    // The cause is for operators. A visitor can only check the connection and try again.
    const failed = (cause: unknown) => {
      logger.error("config.failed", { reason: errorMessage(cause) });
      setError(messages.en["load.startFailed"]);
    };
    void loadConfiguration()
      .then((loaded) => {
        if (controller.signal.aborted) return;
        if (loaded.kind === "ok") setConfiguration(loaded.value);
        else failed(loaded.error);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) failed(cause);
      });
    return () => controller.abort();
  }, [attempt]);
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

/** The Fusion shell for the configured deployment, with its provider, wallet and transaction services. */
function ConfiguredApp({ manifest, localWalletRpc }: AppConfiguration) {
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
  const { quickBuy, alerts, dismiss } = useListQuickBuy(manifest, provider, wallet, localWalletRpc, client, [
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
