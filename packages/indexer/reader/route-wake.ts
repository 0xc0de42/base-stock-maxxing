import { Client } from "pg";

// LISTEN is a hint. Reconcile the durable queue after subscribing, after a
// disconnect and on a bounded timer even if a notification was lost.
export function routeWake(
  databaseUrl: string,
  signal: AbortSignal,
  onError: () => void,
  channel: "route_work" | "review_work" = "route_work",
) {
  let client: Client | undefined;
  let resolveWait: (() => void) | undefined;
  let pending = false;
  function wake() {
    pending = true;
    resolveWait?.();
  }
  async function subscribe() {
    if (client || signal.aborted) return;
    const connection = new Client({
      connectionString: databaseUrl,
      connectionTimeoutMillis: 3000,
      statement_timeout: 3000,
    });
    function disconnected() {
      if (client !== connection) return;
      client = undefined;
      if (!signal.aborted) {
        onError();
        wake();
      }
    }
    connection.on("error", disconnected);
    connection.on("end", disconnected);
    connection.on("notification", wake);
    try {
      await connection.connect();
      await connection.query(channel === "route_work" ? "LISTEN route_work" : "LISTEN review_work");
      client = connection;
      wake();
    } catch (cause) {
      await connection.end();
      if (!(cause instanceof Error) || cause instanceof TypeError || cause instanceof ReferenceError) throw cause;
      onError();
    }
  }
  async function wait(ms: number) {
    if (!pending && !signal.aborted && ms > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, ms);
        function done() {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          resolveWait = undefined;
          resolve();
        }
        resolveWait = done;
        signal.addEventListener("abort", done, { once: true });
      });
    }
    pending = false;
  }
  async function close() {
    const connection = client;
    client = undefined;
    await connection?.end();
  }
  return { subscribe, wait, close, wake };
}
