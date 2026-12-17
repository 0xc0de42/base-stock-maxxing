import { setTimeout as wait } from "node:timers/promises";
import { isError } from "ethers";

// This wrapper only accepts the read side of the client. Never repeat an
// approval, route registration or execute() after a transport failure.
export async function reviewRead<T>(read: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      const simulation = error instanceof Error && "simulationCode" in error ? error.simulationCode : undefined;
      const temporary = code === "UNAVAILABLE" || code === "TIMEOUT" || code === "NETWORK_ERROR"
        || simulation === "TIMEOUT" || simulation === "RPC_UNAVAILABLE" || simulation === "BUSY"
        || (isError(error, "CALL_EXCEPTION") && error.data === null && !error.revert);
      if (!temporary || attempt >= 2) throw error;
      console.warn("Read unavailable on the fork. Preparing a fresh review.");
      await wait(500 * (attempt + 1));
    }
  }
}
