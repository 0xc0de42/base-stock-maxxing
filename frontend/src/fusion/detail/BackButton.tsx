"use client";
import { ArrowLeft } from "lucide-react";
import { Button } from "../ui/Button";

/** The one way back to the list, identical while a market loads, fails and is open. */
export function BackButton({ onBack }: { onBack: () => void }) {
  return (
    <Button
      data-fusion-btn="secondary"
      variant="outline"
      onClick={onBack}
      aria-label="Markets"
      className="min-h-[52px] px-4"
    >
      <ArrowLeft aria-hidden="true" className="h-4 w-4" />
      Back<span className="font-semibold normal-case tracking-normal text-[#9BA19A]">· Markets</span>
    </Button>
  );
}
