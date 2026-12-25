"use client";
import { DocumentFailure } from "@/src/fusion/shell/PageFailure";
import "./globals.css";

/** Next.js shows this when the layout itself fails, so it brings its own document and styles. */
export default function LayoutError({ error }: { error: Error & { digest?: string } }) {
  return (
    <html lang="en">
      <body>
        <DocumentFailure section="layout" error={error} />
      </body>
    </html>
  );
}
