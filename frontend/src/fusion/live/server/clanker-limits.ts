/** Per-process bounded admission. Add an edge limit when deploying multiple instances. */
export class ClankerLimitError extends Error {
  constructor(
    message: string,
    readonly status = 429,
    readonly retryAfter = 5,
  ) {
    super(message);
  }
}
export function createClankerLimiter() {
  let busy = false;
  let windowStart = 0;
  let total = 0;
  const clients = new Map<string, { start: number; count: number }>();
  return {
    acquire(client: string, now = Date.now()): () => void {
      if (now - windowStart >= 60_000) {
        windowStart = now;
        total = 0;
      }
      if (busy) throw new ClankerLimitError("A launch preparation is running. Retry shortly.");
      if (total >= 24) throw new ClankerLimitError("Preparation service rate limit reached.", 429, 60);
      for (const [key, entry] of clients) if (now - entry.start >= 60_000) clients.delete(key);
      const key = client.slice(0, 100);
      const entry = clients.get(key) ?? { start: now, count: 0 };
      if (entry.count >= 8) throw new ClankerLimitError("Too many launch preparations. Wait before retrying.", 429, 60);
      if (!clients.has(key) && clients.size >= 256)
        throw new ClankerLimitError("Preparation service is at capacity.", 429, 60);
      clients.set(key, { start: entry.start, count: entry.count + 1 });
      total++;
      busy = true;
      let released = false;
      return () => {
        if (!released) {
          released = true;
          busy = false;
        }
      };
    },
  };
}

/** Read a bounded body with a deadline, including stalled streams. Refuses a browser on another site than `publicOrigin`. */
export async function readClankerJson(
  request: Request,
  publicOrigin: string,
  maximum = 65_536,
  timeoutMs = 5_000,
): Promise<unknown> {
  try {
    checkOrigin(request, publicOrigin);
  } catch {
    throw new ClankerLimitError("Cross-origin requests are not accepted.", 403, 0);
  }
  if (!request.headers.get("content-type")?.includes("application/json"))
    throw new ClankerLimitError("Expected application/json.", 415, 0);
  if (Number(request.headers.get("content-length") || 0) > maximum)
    throw new ClankerLimitError("Request is too large.", 413, 0);
  const reader = request.body?.getReader();
  if (!reader) throw new ClankerLimitError("Request body is missing.", 400, 0);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let size = 0;
  const parts: Uint8Array[] = [];
  const read = async () => {
    while (true) {
      if (request.signal.aborted) throw new ClankerLimitError("Request was cancelled.", 408, 0);
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maximum) throw new ClankerLimitError("Request is too large.", 413, 0);
      parts.push(value);
    }
    const data = new Uint8Array(size);
    let offset = 0;
    for (const part of parts) {
      data.set(part, offset);
      offset += part.length;
    }
    try {
      return JSON.parse(new TextDecoder().decode(data)) as unknown;
    } catch {
      throw new ClankerLimitError("Invalid JSON body.", 400, 0);
    }
  };
  try {
    return await Promise.race([
      read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ClankerLimitError("Request body timed out.", 408, 0)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    await reader.cancel().catch(() => undefined);
  }
}

const processState = globalThis as typeof globalThis & {
  __fusionClankerLimiter?: ReturnType<typeof createClankerLimiter>;
};
export const clankerLimiter = (processState.__fusionClankerLimiter ??= createClankerLimiter());
import { checkOrigin } from "./http";
