/** Fixed public catalog readers. No credentials, user-selected URLs or transaction requests. */
const cache = new Map<string, { until: number; value: Promise<unknown> }>();
export async function readCatalogJson(url: string, ttl = 10_000): Promise<unknown> {
  const parsed = new URL(url);
  if (parsed.origin !== "https://api.bankr.bot") throw new Error("Unsupported catalog origin");
  const prior = cache.get(url);
  if (prior && prior.until > Date.now()) return prior.value;
  if (cache.size >= 128) cache.delete(cache.keys().next().value!);
  const value = (async () => {
    const response = await fetch(url, { headers: { accept: "application/json" }, credentials: "omit", redirect: "error", signal: AbortSignal.timeout(10_000) });
    if (response.status === 429) throw new Error("The public index is rate limited. Retry shortly.");
    if (!response.ok) throw new Error("The public index is unavailable. Other catalog sources remain available.");
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Empty catalog response");
    let length = 0; const chunks: Uint8Array[] = [];
    try {
      while (true) {
        const { value: chunk, done } = await reader.read();
        if (done) break;
        length += chunk.byteLength;
        if (length > 1_000_000) throw new Error("Catalog response is too large");
        chunks.push(chunk);
      }
    } finally { await reader.cancel().catch(() => undefined); }
    const bytes = new Uint8Array(length); let at = 0;
    for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.length; }
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  })();
  cache.set(url, { until: Date.now() + ttl, value });
  try { return await value; }
  catch (error) { if (cache.get(url)?.value === value) cache.delete(url); throw error; }
}
