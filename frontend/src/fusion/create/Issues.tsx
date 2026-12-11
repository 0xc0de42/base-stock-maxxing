"use client";
import { Alert } from "@/src/ui";
import type { Ui } from "../shell/context";

export function Issues({
  ui,
  codes,
  tone,
}: {
  ui: Ui;
  codes: string[];
  tone: "danger" | "warning";
}) {
  if (codes.length === 0) return null;
  return (
    <Alert tone={tone}>
      <ul className="space-y-1">
        {codes.map((code) => (
          <li key={code}>{ui.t(code)}</li>
        ))}
      </ul>
    </Alert>
  );
}
