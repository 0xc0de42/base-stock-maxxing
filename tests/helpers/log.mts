import { createLogger, type Logger } from "../../backend/src/config/logger.ts";

/** For tests that don't look at the log. */
export const silentLogger: Logger = createLogger({ level: "error", write: () => {} });

/** Keeps every line, from debug up, as the parsed object without its time. */
export function recordedLog(): { logger: Logger; lines: Record<string, unknown>[] } {
  const lines: Record<string, unknown>[] = [];
  const write = (line: string) => {
    const { time: _time, ...rest } = JSON.parse(line);
    lines.push(rest);
  };
  return { logger: createLogger({ level: "debug", write }), lines };
}
