/**
 * Stop waiting at the deadline and resolve `fallback` instead. The operation is
 * not cancelled: adapters also receive the signal so they stop scheduling work.
 */
export function withinDeadline<T>(operation: Promise<T>, signal: AbortSignal, fallback: T): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const aborted = () => {
      signal.removeEventListener("abort", aborted);
      resolve(fallback);
    };
    signal.addEventListener("abort", aborted, { once: true });
    // Observe rejection even when the caller has already cancelled the wait.
    void operation.then(
      (value) => {
        signal.removeEventListener("abort", aborted);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", aborted);
        reject(error);
      },
    );
    if (signal.aborted) aborted();
  });
}

/**
 * Like `withinDeadline`, but owns its timer until the operation, the caller's
 * cancellation or the timeout settles. `AbortSignal.timeout` uses an
 * unreferenced timer and cannot keep a CLI or test process waiting.
 */
export function withinTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  fallback: T,
  signal?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const deadline = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  return withinDeadline(operation, deadline, fallback).finally(() => clearTimeout(timer));
}
