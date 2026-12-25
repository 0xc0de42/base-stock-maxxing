import { logger } from "./logger";

/**
 * Logs what nobody caught in the page: an error in an event handler or a timer, and a rejected promise. The page stays
 * as it is, and the browser still reports the error itself. An error boundary logs its own as `section.failed`.
 */
export function reportUncaught(page: Pick<Window, "addEventListener">): void {
  page.addEventListener("error", ({ error, message }) => {
    // The browser hides the error of a script from another origin and only gives a message.
    logger.error("page.fatal", { source: "error", error: error ?? message });
  });
  page.addEventListener("unhandledrejection", ({ reason }) => {
    logger.error("page.fatal", { source: "unhandledrejection", error: reason });
  });
}
