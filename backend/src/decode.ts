import { none, some, type Option } from "@fusion/catalog-contracts";

/**
 * Run a decoder that throws on malformed input, such as `JSON.parse` or an ethers ABI decoder. Untrusted data that
 * doesn't decode is absence. Pass only the decoding: a defect in any other work would look like malformed input.
 * Read the ethers values you need inside `decode`, because ethers throws for a malformed value when it is read.
 */
export function tryDecode<T>(decode: () => Option<T>): Option<T> {
  try {
    return decode();
    // expected: untrusted input may be malformed, and the caller answers for its absence
  } catch {
    return none();
  }
}

/** Parse untrusted JSON text. Malformed input is absence, never an exception. */
export function parseJson(text: string): Option<unknown> {
  return tryDecode(() => some(JSON.parse(text) as unknown));
}
