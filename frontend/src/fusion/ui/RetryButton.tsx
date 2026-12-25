"use client";
import { RefreshCw } from "lucide-react";
import { Button } from "./Button";

export function RetryButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <Button data-fusion-btn="secondary" variant="outline" onClick={onClick} className="w-full sm:w-auto">
      <RefreshCw aria-hidden="true" className="h-4 w-4" />
      {label}
    </Button>
  );
}
