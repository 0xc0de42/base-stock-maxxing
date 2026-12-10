/**
 * Deliberately partial runtime doubles for class-based dependencies. Tests supply
 * only the methods exercised by their scenario; an unexpected call still fails.
 * Keep this at provider/signer/backend injection boundaries, never for domain data.
 */
export function testDouble<T>(implementation: object): T {
  return implementation as T;
}
