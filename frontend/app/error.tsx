"use client";
import { DocumentFailure } from "@/src/fusion/shell/PageFailure";

/** Next.js shows this when the page fails outside `StandaloneApp`, which has its own boundaries. */
export default function PageError({ error }: { error: Error & { digest?: string } }) {
  return <DocumentFailure section="page" error={error} />;
}
