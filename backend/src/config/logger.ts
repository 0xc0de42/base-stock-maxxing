import { inspect } from "node:util";

export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];
type LogStream = "stdout" | "stderr";
type LogWriter = (line: string, stream: LogStream) => void;
/** Never put a secret or a setting's value in a field. The logger owns the three reserved names. */
type LogFields = Record<string, unknown> & { time?: never; level?: never; event?: never };
type Log = (event: string, fields?: LogFields) => void;
export type Logger = Record<LogLevel, Log>;

/** An ethers error repeats its request, with the RPC URL, in `message` and `stack`. `shortMessage` leaves it out. */
function describeError(error: Error) {
  const { name, message, stack } = error;
  if (!("shortMessage" in error) || typeof error.shortMessage !== "string") return { name, message, stack };
  const { shortMessage } = error;
  return { name, message: shortMessage, stack: stack?.replace(message, () => shortMessage) };
}

/** Keeps every field on its line: an unusual value is described, so logging it cannot throw. */
function printable(value: unknown): unknown {
  if (value instanceof Error) return describeError(value);
  if (value === null || ["string", "number", "boolean", "undefined"].includes(typeof value)) return value;
  return inspect(value);
}

/** Writes one JSON line per event at `level` or above. Warnings and errors go to stderr, the rest to stdout. */
export function createLogger({ level = "info", write }: { level?: LogLevel; write: LogWriter }): Logger {
  const lowest = LOG_LEVELS.indexOf(level);
  const at = (own: LogLevel): Log => {
    if (LOG_LEVELS.indexOf(own) < lowest) return () => {};
    const stream = own === "warn" || own === "error" ? "stderr" : "stdout";
    return (event, fields = {}) => {
      const printed = Object.entries(fields).map(([name, value]) => [name, printable(value)]);
      const line = { time: new Date().toISOString(), level: own, event, ...Object.fromEntries(printed) };
      write(JSON.stringify(line), stream);
    };
  };
  return { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") };
}

/** Writes to the process's own streams. A closed log pipe must not stop the service, as with `console`. */
export function processWriter(): LogWriter {
  for (const stream of [process.stdout, process.stderr]) stream.on("error", () => {});
  return (line, stream) => {
    process[stream].write(line + "\n");
  };
}
