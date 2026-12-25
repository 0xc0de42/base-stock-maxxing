/** Publish only bounded result/receipt fields. Raw RPC logs, traces and environment files stay private. */
export interface PublicReceipt {
  hash: string;
  block: number;
  blockHash?: string;
  status?: 0 | 1;
}
export interface PublicEvidence {
  status: "passed" | "failed" | "blocked" | "pending" | "verified" | "unavailable";
  code?: string;
  receipts: PublicReceipt[];
}

const hash = /^0x[0-9a-f]{64}$/i;
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function blockNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function publicEvidence(value: unknown): PublicEvidence {
  const status = object(value) ? value.status : undefined;
  const result: PublicEvidence = {
    status: status === "passed" || status === "failed" || status === "blocked" ||
      status === "pending" || status === "verified" ? status : "unavailable",
    receipts: [],
  };
  if (object(value) && typeof value.code === "string" && /^[A-Z][A-Z0-9_]{2,79}$/.test(value.code))
    result.code = value.code;
  const visited = new Set<object>();
  const seen = new Set<string>();
  function visit(item: unknown, depth: number) {
    if (depth > 16 || result.receipts.length >= 5000 || !item || typeof item !== "object" || visited.has(item))
      return;
    visited.add(item);
    if (Array.isArray(item)) {
      for (const child of item) visit(child, depth + 1);
      return;
    }
    if (!object(item)) return;
    const block = blockNumber(item.blockNumber) ? item.blockNumber : item.block;
    if (typeof item.hash === "string" && hash.test(item.hash) && blockNumber(block)) {
      const key = item.hash.toLowerCase() + ":" + block;
      if (!seen.has(key)) {
        seen.add(key);
        result.receipts.push({
          hash: item.hash, block,
          ...(typeof item.blockHash === "string" && hash.test(item.blockHash) ? { blockHash: item.blockHash } : {}),
          ...(item.status === 0 || item.status === 1 ? { status: item.status } : {}),
        });
      }
    }
    for (const child of Object.values(item)) visit(child, depth + 1);
  }
  visit(value, 0);
  return result;
}

/** Extra defense for bounded failure diagnostics. Full/raw logs are never uploaded. */
export function redactedDiagnostic(text: string, upstream: string): string[] {
  const url = URL.parse(upstream);
  if (!url) return ["DIAGNOSTIC_UNAVAILABLE"];
  const parts = [
    upstream, url.href, url.username, url.password,
    ...url.pathname.split("/"), ...url.searchParams.values(),
    ...(url.username || url.password ? [Buffer.from(url.username + ":" + url.password).toString("base64")] : []),
  ].filter(Boolean);
  const secrets = new Set<string>();
  for (const part of parts) {
    let decoded = part;
    try { decoded = decodeURIComponent(part); } catch { /* A literal percent is still redacted below. */ }
    for (const value of [part, decoded]) {
      secrets.add(value);
      secrets.add(encodeURIComponent(value));
      secrets.add(encodeURI(value));
      secrets.add(value.replaceAll("/", "\\/"));
    }
  }
  let safe = text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    const escaped = secret.replace(/[.*+?^$\{\}()|[\]\\]/g, "\\$&");
    safe = safe.replace(new RegExp(escaped, "gi"), "[REDACTED]");
  }
  safe = safe.replace(/(?:https?|wss?):\/\/[^\s"'<>\\]+/gi, "[URL]");
  return safe.split(/\r?\n/).filter(line => line.trim()).slice(-12).map(line => line.slice(0, 500));
}
