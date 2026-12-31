import { request, type ServerResponse } from "node:http";
import { err, none, ok, some, type Option, type Result } from "@fusion/catalog-contracts";

/**
 * Closes the public wallet listener to new submissions while a private writer populates the fork.
 *
 * The writer holds one open request on the private queue server. The gate therefore lasts exactly as
 * long as that connection: the kernel closes it when the writer exits, however it exits, and no file
 * or timer can keep submissions closed after that. Reads and private writes never pass the gate.
 */
export const walletGateRequest = { method: "PUT", path: "/wallet-gate" } as const;

export interface WalletGate {
  /** Call the returned function once the submission has settled. None while a writer holds the gate. */
  admit(): Option<() => void>;
  /** Refuse new submissions now, and answer once the admitted ones have settled. */
  hold(response: ServerResponse): void;
  /** Drop every holder, so that the server they are connected to can close. */
  disconnect(): void;
}

export function createWalletGate(): WalletGate {
  const holders = new Set<ServerResponse>();
  let submissions = 0;

  function grant() {
    if (submissions > 0) return;
    for (const response of holders) {
      if (response.headersSent) continue;
      response.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" });
      response.flushHeaders();
    }
  }

  return {
    admit() {
      if (holders.size > 0) return none();
      submissions++;
      let settled = false;
      return some(() => {
        if (settled) return;
        settled = true;
        submissions--;
        grant();
      });
    },
    hold(response) {
      holders.add(response);
      response.once("close", () => holders.delete(response));
      grant();
    },
    disconnect() {
      for (const response of holders) response.destroy();
    },
  };
}

export interface WalletGateHold {
  /** Aborted when the connection is lost: submissions may be open again. */
  signal: AbortSignal;
  release(): void;
}

/** UNAVAILABLE: no gate answered in time, or this Anvil was started by a version without one. */
export type WalletGateError = "STOPPED" | "UNAVAILABLE";

/** An admitted submission settles within 85 seconds: 25 to reach the node and 60 for its reply. */
const drainTimeoutMs = 120_000;

/** Close public submissions on the Anvil behind `rpcUrl`. `stop` only cancels the wait, never a held gate. */
export function holdWalletGate(
  rpcUrl: string,
  stop: AbortSignal,
  timeoutMs = drainTimeoutMs,
): Promise<Result<WalletGateHold, WalletGateError>> {
  if (stop.aborted) return Promise.resolve(err("STOPPED"));
  return new Promise((resolve) => {
    const lost = new AbortController();
    const connection = request(new URL(walletGateRequest.path, rpcUrl), {
      method: walletGateRequest.method,
      agent: false,
      headers: { "content-length": 0 },
    });
    function settle(result: Result<WalletGateHold, WalletGateError>) {
      clearTimeout(timer);
      stop.removeEventListener("abort", stopped);
      if (result.kind === "error") connection.destroy();
      resolve(result);
    }
    const stopped = () => settle(err("STOPPED"));
    const timer = setTimeout(() => settle(err("UNAVAILABLE")), timeoutMs);
    stop.addEventListener("abort", stopped, { once: true });
    // Also reports a refused connection. Once the gate is held, losing it aborts `lost`.
    connection.on("error", () => settle(err("UNAVAILABLE")));
    connection.once("close", () => lost.abort());
    connection.once("response", (response) => {
      response.on("error", () => connection.destroy());
      response.resume();
      if (response.statusCode !== 200) return settle(err("UNAVAILABLE"));
      settle(ok({ signal: lost.signal, release: () => { connection.destroy(); } }));
    });
    connection.end();
  });
}
