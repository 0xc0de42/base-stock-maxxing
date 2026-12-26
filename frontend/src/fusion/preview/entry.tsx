"use client";
import { useRef, useState, type MouseEvent } from "react";
import { createRoot } from "react-dom/client";
import { FusionView, type MarketScope } from "../FusionView";
import messages from "../i18n.json";
import { QuickBuyAlerts, useListQuickBuy } from "../live/QuickBuyAlerts";
import type { FusionRuntime } from "../ports";
import { createPreviewFetch } from "./network";
import { createPreview } from "./runtime";

const { market, client, backend, wallet, scope } = createPreview();
// The app's own API calls are answered in this page. Nothing below reaches a server, a chain or a real wallet.
globalThis.fetch = createPreviewFetch(market, window.location.origin);

/** The app's own screens over the in-memory market. */
function PreviewApp() {
  const [notice, setNotice] = useState("");
  const marketScope = useRef<MarketScope>("all");
  const { quickBuy, alerts, dismiss } = useListQuickBuy({
    manifest: client.manifest,
    provider: client.provider,
    wallet,
    localWalletRpc: undefined,
    indexClient: client,
  });
  const runtime: FusionRuntime = {
    backend,
    quickBuy,
    indexClient: client,
    indexSigner: wallet.signer,
    indexSession: wallet.prepareQuickBuy,
    wallet: {
      available: true,
      address: wallet.account,
      isConnected: true,
      isWrongNetwork: false,
      accounts: wallet.accounts,
      connect: wallet.connect,
      switchChain: wallet.switchChain,
    },
    i18n: {
      locale: "en",
      t(key, fallback, params) {
        const dictionary: Record<string, string> = messages.en;
        return Object.entries(params ?? {}).reduce(
          (copy, [name, value]) => copy.replaceAll(`{${name}}`, String(value)),
          dictionary[key] ?? fallback ?? key,
        );
      },
    },
    notify: { success: setNotice, error: setNotice, warning: setNotice, info: setNotice },
  };
  // Sample tokens have no page on other sites, so links that leave the preview stay closed.
  const keepInside = (event: MouseEvent) => {
    const link = event.target instanceof Element ? event.target.closest("a") : null;
    if (!link || new URL(link.href, window.location.href).origin === window.location.origin) return;
    event.preventDefault();
    setNotice("Links to other sites are off in this preview.");
  };
  return (
    <div onClickCapture={keepInside}>
      <p className="bg-[#050606] px-3 py-2 text-center text-xs text-[#9BA19A]">
        Preview with sample tokens and a sample wallet. Nothing here uses real money. Reloading starts again.
      </p>
      <FusionView walletScope={scope} runtime={runtime} marketScope={marketScope} />
      <QuickBuyAlerts alerts={alerts} dismiss={dismiss} />
      {notice && (
        <div
          role="status"
          className="fixed bottom-24 right-4 z-[100] max-w-sm rounded-lg border border-white/20 bg-neutral-900 p-4 text-sm text-white"
        >
          {notice}
          <button type="button" aria-label="Dismiss notification" onClick={() => setNotice("")} className="ml-4">
            ×
          </button>
        </div>
      )}
    </div>
  );
}

const container = document.getElementById("fusion-preview-root");
if (!container) throw new Error("The Fusion preview mount is missing.");
createRoot(container).render(<PreviewApp />);
