import { err, ok, type Result } from "@fusion/catalog-contracts";
import { logger } from "../../config/logger";

type ImageReadError = { code: "IMAGE_UNREADABLE"; message: string };

/** Reads a picked image as a data URL for its preview. The browser refuses a file that was moved or changed since. */
export function readImagePreview(file: File): Promise<Result<string, ImageReadError>> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(ok(String(reader.result)));
    reader.onerror = () => {
      logger.warn("launch.image.unreadable", { error: reader.error });
      resolve(err({ code: "IMAGE_UNREADABLE", message: "The image could not be read." }));
    };
    reader.readAsDataURL(file);
  });
}

/**
 * Starts the work for a picked image, where nobody waits for it. The form shows an expected failure itself, so only a
 * defect arrives here. `onDefect` then ends the upload on screen.
 */
export function startImagePick(pick: () => Promise<void>, onDefect: () => void): void {
  pick().catch((error: unknown) => {
    logger.error("launch.image.defect", { error });
    onDefect();
  });
}
