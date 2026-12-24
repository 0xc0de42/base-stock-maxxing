import { err, none, ok, some, type Option, type Result } from "@fusion/catalog-contracts";

export interface BodyTooLarge {
  code: "BODY_TOO_LARGE";
}

/**
 * Collect a request or response body, stopping as soon as it grows past
 * `limitBytes`. This also bounds chunked bodies that send no Content-Length.
 * Leaving the loop early cancels a web stream and destroys a Node stream, so
 * an oversized body is never read to its end.
 */
export async function readBounded(
  body: AsyncIterable<Uint8Array | string>,
  limitBytes: number,
): Promise<Result<Buffer<ArrayBuffer>, BodyTooLarge>> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body) {
    const part = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    size += part.byteLength;
    if (size > limitBytes) return err({ code: "BODY_TOO_LARGE" });
    parts.push(part);
  }
  return ok(Buffer.concat(parts, size));
}

/** Parse untrusted JSON text. Malformed input is absence, never an exception. */
export function parseJson(text: string): Option<unknown> {
  try {
    return some(JSON.parse(text) as unknown);
  } catch {
    return none();
  }
}
