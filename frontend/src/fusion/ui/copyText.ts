import { logger } from "../../config/logger";

type CopyOutcome = {
  onCopied: () => void;
  /** The browser refused, or the page has no clipboard because its address is not secure. */
  onRefused: () => void;
};

/** Copies text for a button, where nobody waits for it. Only a defect in one of the two outcomes is an error. */
export function copyText(text: string, { onCopied, onRefused }: CopyOutcome): void {
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
    } catch (error) {
      logger.warn("clipboard.write.failed", { error });
      onRefused();
      return;
    }
    onCopied();
  };
  copy().catch((error: unknown) => logger.error("clipboard.copy.defect", { error }));
}
