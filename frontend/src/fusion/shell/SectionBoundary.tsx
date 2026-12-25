"use client";
import type { ReactNode } from "react";
import { RetryButton } from "../ui/RetryButton";
import { StateNotice } from "../ui/StateNotice";
import type { Ui } from "./context";
import { ErrorBoundary } from "./ErrorBoundary";

/** One section of a page. If it throws, a message and a retry take its place and the rest of the page keeps working. */
export function SectionBoundary({
  t,
  section,
  resetKey,
  inset = false,
  children,
}: {
  t: Ui["t"];
  section: string;
  resetKey?: unknown;
  /** Keeps the message off the edges of a panel. */
  inset?: boolean;
  children: ReactNode;
}) {
  const failure = (retry: () => void) => {
    const notice = (
      <StateNotice
        tone="danger"
        live="assertive"
        title={t("load.sectionFailed")}
        action={<RetryButton label={t("load.retry")} onClick={retry} />}
      />
    );
    return inset ? <div className="p-4">{notice}</div> : notice;
  };
  return (
    <ErrorBoundary section={section} resetKey={resetKey} fallback={failure}>
      {children}
    </ErrorBoundary>
  );
}
