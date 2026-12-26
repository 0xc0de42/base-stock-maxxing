/** Why a server route can't go on. It has its own message, or the cause that a parser or the connection gave. */
export type RouteFailure<Code extends string> = { code: Code; message: string } | { code: Code; cause: unknown };

/** The text for an answer that says what went wrong. `fallback` is for a cause that is no error. */
export function failureText(failure: RouteFailure<string>, fallback: string): string {
  if ("message" in failure) return failure.message;
  return failure.cause instanceof Error ? failure.cause.message : fallback;
}
