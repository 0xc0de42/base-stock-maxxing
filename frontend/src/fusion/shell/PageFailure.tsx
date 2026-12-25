"use client";
import { type ReactNode, useEffect } from "react";
import { logger } from "../../config/logger";
import messages from "../i18n.json";
import { RetryButton } from "../ui/RetryButton";
import { AppLoaderPage } from "./AppLoader";
import { ErrorBoundary } from "./ErrorBoundary";

/** The full-page failure screen, for a defect that leaves no page to show. */
function PageFailure({ onRetry }: { onRetry: () => void }) {
  return (
    <main>
      <AppLoaderPage
        name={messages.en["app.name"]}
        state="failed"
        message={messages.en["load.pageFailed"]}
        action={<RetryButton label={messages.en["load.retry"]} onClick={onRetry} />}
      />
    </main>
  );
}

/** Around the whole app or its shell. What must outlive the page, such as the transaction alerts, belongs outside. */
export function PageBoundary({ section, children }: { section: string; children: ReactNode }) {
  return (
    <ErrorBoundary section={section} fallback={(retry) => <PageFailure onRetry={retry} />}>
      {children}
    </ErrorBoundary>
  );
}

/** What the error files of Next.js show. The failure can come from the server, so the retry loads the document again. */
export function DocumentFailure({ section, error }: { section: string; error: Error & { digest?: string } }) {
  useEffect(() => logger.error("section.failed", { section, error, digest: error.digest }), [section, error]);
  return <PageFailure onRetry={() => window.location.reload()} />;
}
