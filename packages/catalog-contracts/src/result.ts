/** Shared application values. Wire absence is also explicit, never null/undefined. */
export type Option<T> = { kind: "some"; value: T } | { kind: "none" };
export type Result<T, E> = { kind: "ok"; value: T } | { kind: "error"; error: E };
export const some = <T>(value: T): Option<T> => ({ kind: "some", value });
export const none = <T = never>(): Option<T> => ({ kind: "none" });
export const ok = <T>(value: T): Result<T, never> => ({ kind: "ok", value });
export const err = <E>(error: E): Result<never, E> => ({ kind: "error", error });
/** Only for programming defects after exhaustive handling, never input validation. */
export function assertNever(value: never): never {
  throw new Error(`Unhandled contract variant: ${String(value)}`);
}
