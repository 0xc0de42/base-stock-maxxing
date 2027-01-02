import { lstat } from "node:fs/promises";
import { request, type IncomingMessage, type RequestOptions } from "node:http";
import { dirname } from "node:path";
import { err, ok, type Result } from "@fusion/catalog-contracts";

type TransportError = "UPSTREAM_UNAVAILABLE" | "UPSTREAM_BUSY" | "UPSTREAM_TIMEOUT";
export type RuntimeFailure = "STATUS_UNAVAILABLE" | "INDEXING" | "INDEX_UNAVAILABLE" | "FORK_UNAVAILABLE";
interface JsonReply {
  body: Buffer;
  parsed: unknown;
}

export async function readWalletBody(
  stream: IncomingMessage,
  limit: number,
): Promise<Result<JsonReply, "BODY_TOO_LARGE" | "INVALID_JSON">> {
  const parts: Buffer[] = [];
  let size = 0;
  try {
    // Leave the request alive long enough to send a 413 for chunked uploads.
    for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
      if (!Buffer.isBuffer(chunk)) return err("INVALID_JSON");
      size += chunk.length;
      if (size > limit) return err("BODY_TOO_LARGE");
      parts.push(chunk);
    }
    const body = Buffer.concat(parts, size);
    const parsed: unknown = JSON.parse(body.toString("utf8"));
    return ok({ body, parsed });
  } catch {
    return err("INVALID_JSON");
  }
}

// One HTTP exchange. A lost write response is ambiguous and must never
// cause another send. No redirects, connection reuse or forwarded headers.
function exchange(
  options: RequestOptions,
  signal: AbortSignal,
  limit: number,
  body?: string,
): Promise<Result<JsonReply, TransportError | RuntimeFailure>> {
  return new Promise((resolve) => {
    const failed = () => resolve(err(signal.aborted ? "UPSTREAM_TIMEOUT" : "UPSTREAM_UNAVAILABLE"));
    const req = request({ ...options, agent: false, signal }, async (response) => {
      if (response.statusCode === 503 && options.socketPath) {
        // Only recognize the private API's closed set of readiness failures.
        // A non-200 response can never become a valid deployment.
        const failure = await readWalletBody(response, limit);
        const value = failure.kind === "ok" ? failure.value.parsed : undefined;
        if (value && typeof value === "object" && "status" in value && value.status === "unavailable" && "code" in value &&
            (value.code === "INDEXING" || value.code === "INDEX_UNAVAILABLE" || value.code === "FORK_UNAVAILABLE"))
          return resolve(err(value.code));
        response.destroy();
        return resolve(err("STATUS_UNAVAILABLE"));
      }
      if (response.statusCode !== 200) {
        response.destroy();
        resolve(err(response.statusCode === 429 ? "UPSTREAM_BUSY" : "UPSTREAM_UNAVAILABLE"));
        return;
      }
      const reply = await readWalletBody(response, limit);
      if (reply.kind === "error") {
        response.destroy();
        failed();
      } else resolve(reply);
    });
    req.on("error", failed);
    req.end(body);
  });
}

export async function queuedRpc(port: number, body: string, signal: AbortSignal): Promise<Result<JsonReply, TransportError>> {
  const result = await exchange(
    {
      host: "127.0.0.1",
      port,
      path: "/",
      method: "POST",
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
    },
    signal,
    8_000_000,
    body,
  );
  if (result.kind === "ok") return result;
  const code = result.error;
  return err(code === "UPSTREAM_BUSY" || code === "UPSTREAM_TIMEOUT" ? code : "UPSTREAM_UNAVAILABLE");
}

export type ForkProfile = "demo" | "dev" | "stage";
type StatusRole = "runtime" | "health";
export function statusSocket(profile: ForkProfile, role: StatusRole): string {
  return `/run/fusion/${profile}/${role}/api.sock`;
}

async function status(
  role: StatusRole,
  socketPath: string,
  signal: AbortSignal,
): Promise<Result<unknown, RuntimeFailure>> {
  try {
    const [directory, socket] = await Promise.all([lstat(dirname(socketPath)), lstat(socketPath)]);
    if (
      !directory.isDirectory() ||
      !socket.isSocket() ||
      socket.uid !== directory.uid ||
      socket.gid !== directory.gid ||
      (directory.mode & 0o7777) !== 0o750 ||
      (socket.mode & 0o7777) !== 0o660
    )
      return err("STATUS_UNAVAILABLE");
    const result = await exchange({ socketPath, method: "GET", path: "/api/v1/" + role }, signal, 1_048_576);
    if (result.kind === "ok") return ok(result.value.parsed);
    const code = result.error;
    return err(code === "INDEXING" || code === "INDEX_UNAVAILABLE" || code === "FORK_UNAVAILABLE" ? code : "STATUS_UNAVAILABLE");
  } catch {
    return err("STATUS_UNAVAILABLE");
  }
}

export function readRuntime(socketPath: string, signal: AbortSignal) {
  return status("runtime", socketPath, signal);
}

export async function checkBackendHealth(socketPath: string): Promise<Result<void, "STATUS_UNAVAILABLE">> {
  const result = await status("health", socketPath, AbortSignal.timeout(5000));
  if (result.kind === "error") return err("STATUS_UNAVAILABLE");
  const body = result.value;
  return body && typeof body === "object" && "status" in body && body.status === "ok"
    ? ok(undefined)
    : err("STATUS_UNAVAILABLE");
}
