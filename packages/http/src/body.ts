import { err, ok, type Result } from "@fusion/catalog-contracts";

export type BodyError = { code: "BODY_TOO_LARGE" } | { code: "UNREADABLE"; cause: unknown };
export type JsonError = { code: "INVALID_BODY"; cause: unknown };

/** Reads the body of a request or a reply and stops once it is over `maxBytes`. A missing body has no bytes. */
export async function readBytes(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<Result<Uint8Array<ArrayBuffer>, BodyError>> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    const reader = body?.getReader();
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        return err({ code: "BODY_TOO_LARGE" });
      }
      chunks.push(value);
    }
  } catch (cause) {
    return err({ code: "UNREADABLE", cause });
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return ok(bytes);
}

/** Decodes JSON. Bytes that are not UTF-8 are refused too. */
export function parseJson(bytes: Uint8Array): Result<unknown, JsonError> {
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return ok(value);
  } catch (cause) {
    return err({ code: "INVALID_BODY", cause });
  }
}

/** Frees the connection of a reply that nobody reads. */
export async function discard(body: ReadableStream<Uint8Array> | null): Promise<void> {
  // expected: a stream that already failed has no connection left to free
  await body?.cancel().catch(() => {});
}
