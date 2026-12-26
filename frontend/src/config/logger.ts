export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];
type LogWriter = (line: string, level: LogLevel) => void;
/** Never put a secret, a signature or a setting's value in a field. The logger owns the three reserved names. */
type LogFields = Record<string, unknown> & { time?: never; level?: never; event?: never };
type Log = (event: string, fields?: LogFields) => void;
export type Logger = Record<LogLevel, Log>;

/** Leaves out addresses, and hex longer than a hash: a signature, a signed transaction or call data. */
function withoutPrivateParts(text: string): string {
  return text.replace(/\b(?:https?|wss?):\/\/\S+/gi, "[address]").replace(/0x[\da-f]{65,}/gi, "[data]");
}

/** An ethers error repeats its request in `message` and `stack`. `shortMessage` leaves it out. */
function describeError(error: { message: string }) {
  const short = "shortMessage" in error && typeof error.shortMessage === "string" ? error.shortMessage : error.message;
  const message = withoutPrivateParts(short);
  return {
    name: "name" in error && typeof error.name === "string" ? error.name : undefined,
    message,
    // The other lines of a stack are the places in the code, and in a browser those are addresses too.
    stack:
      "stack" in error && typeof error.stack === "string"
        ? error.stack.replace(error.message, () => message)
        : undefined,
  };
}

function hasMessage(value: unknown): value is { message: string } {
  return typeof value === "object" && value !== null && "message" in value && typeof value.message === "string";
}

/**
 * A wallet rejects with a plain object, so anything with a message counts as an error. Another object is only named
 * by its type, because it could hold a signature.
 */
function printable(value: unknown): unknown {
  if (typeof value === "string") return withoutPrivateParts(value);
  if (value === null || ["number", "boolean", "undefined"].includes(typeof value)) return value;
  if (typeof value === "bigint") return `${value}n`;
  return hasMessage(value) ? describeError(value) : Object.prototype.toString.call(value);
}

/** An object from a wallet extension can throw when it is read. Logging it must not. */
function printed(value: unknown): unknown {
  try {
    return printable(value); // expected: Avoid recursion if inspecting a diagnostic value itself fails.
  } catch {
    return "[unreadable]";
  }
}

/** Writes one JSON line per event at `level` or above. */
export function createLogger({ level = "info", write }: { level?: LogLevel; write: LogWriter }): Logger {
  const lowest = LOG_LEVELS.indexOf(level);
  const at = (own: LogLevel): Log => {
    if (LOG_LEVELS.indexOf(own) < lowest) return () => {};
    return (event, fields = {}) => {
      const described = Object.entries(fields).map(([name, value]) => [name, printed(value)]);
      const line = { time: new Date().toISOString(), level: own, event, ...Object.fromEntries(described) };
      write(JSON.stringify(line), own);
    };
  };
  return { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") };
}

/** Writes to the console at the line's level. In Node.js that sends warnings and errors to stderr, the rest to stdout. */
export const consoleWriter: LogWriter = (line, level) => console[level](line);

/** For modules that run in the browser. The server's own logger is `serverLogger` in `startup.ts`. */
export const logger: Logger = createLogger({ write: consoleWriter });
