import type { Backend } from "../core";
import type { FusionRuntime } from "../ports";
import messages from "../i18n.json";
import { previewSnapshot } from "./fixtures";
import { PREVIEW_PORTFOLIO_SCOPE } from "./markets";

export const PREVIEW_REASON = "Preview uses sample data. Wallet connections and transactions are disabled.";

/** Existing Backend write methods reject promises; adapt the read-only policy at that boundary. */
export class PreviewReadOnlyError extends Error {
  readonly code = "PREVIEW_READ_ONLY";
  constructor() { super(PREVIEW_REASON); this.name = "PreviewReadOnlyError"; }
}

const refuseWrite = async (): Promise<never> => { throw new PreviewReadOnlyError(); };

export function createPreviewRuntime(notify: (message: string) => void): FusionRuntime {
  const backend: Backend = {
    mode: "demo",
    async load(_account, signal) {
      if (signal?.aborted) throw new DOMException("Preview load cancelled.", "AbortError");
      return previewSnapshot();
    },
    predictToken() { throw new PreviewReadOnlyError(); },
    mineSalt: refuseWrite,
    mint: refuseWrite, redeem: refuseWrite, poolTrade: refuseWrite,
    claim: refuseWrite, observe: refuseWrite, accumulate: refuseWrite,
    retire: refuseWrite, forward: refuseWrite, dispatch: refuseWrite, create: refuseWrite,
  };
  return {
    interaction: { kind: "readonly", reason: PREVIEW_REASON,
      portfolioScopes: [structuredClone(PREVIEW_PORTFOLIO_SCOPE)] },
    backend,
    wallet: {
      available: false, isConnected: false, isWrongNetwork: false,
      connect: () => notify(PREVIEW_REASON), switchChain: refuseWrite,
    },
    i18n: {
      locale: "en",
      t(key, fallback, params) {
        const dictionary: Record<string, string> = messages.en;
        const text = dictionary[key] ?? fallback ?? key;
        return Object.entries(params ?? {}).reduce((copy, [name, value]) => copy.replaceAll(`{${name}}`, String(value)), text);
      },
    },
    notify: { success: notify, error: notify, warning: notify, info: notify },
  };
}
