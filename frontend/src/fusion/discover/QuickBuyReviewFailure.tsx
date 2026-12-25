"use client";
import type { Ui } from "../shell/context";
import { Button } from "../ui/Button";
import { RetryButton } from "../ui/RetryButton";
import { StateNotice } from "../ui/StateNotice";

/** Takes the place of a review that can't be shown. The buy waits for an answer, so this can still cancel it. */
export function QuickBuyReviewFailure({
  ui,
  onRetry,
  onCancel,
}: {
  ui: Ui;
  onRetry: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="fixed inset-0 z-[90] flex items-end justify-center bg-black/70 p-4 sm:items-center">
      <div role="dialog" aria-modal="true" aria-label="Quick Buy review" className="w-full sm:max-w-[520px]">
        <StateNotice
          tone="danger"
          live="assertive"
          title={ui.t("load.sectionFailed")}
          action={
            <div className="flex flex-wrap gap-2">
              <Button data-fusion-btn="secondary" variant="outline" autoFocus onClick={onCancel}>
                {ui.t("common.cancel")}
              </Button>
              <RetryButton label={ui.t("load.retry")} onClick={onRetry} />
            </div>
          }
        />
      </div>
    </div>
  );
}
