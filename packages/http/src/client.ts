import { err, none, ok, some, type Option, type Result } from "@fusion/catalog-contracts";
import { discard, parseJson, readBytes, type JsonError } from "./body";

/** `fetch`, or a function that adds something to each request, such as a service token. */
export type Fetcher = (url: string | URL, init: RequestInit) => Promise<Response>;

export type HttpRequest = {
  url: string | URL;
  /** The whole exchange, including the body of the reply. */
  timeoutMs: number;
  /** The largest reply the caller accepts. */
  maxBytes: number;
  /** Ends the request early, for example when the visitor leaves the page. */
  signal?: AbortSignal;
} & Pick<RequestInit, "method" | "headers" | "body" | "credentials" | "redirect" | "cache" | "mode">;

/** The bytes can be the body of a `Response`, which passes a reply on unchanged. */
export type HttpReply = { status: number; bytes: Uint8Array<ArrayBuffer> };

/** How far a failed exchange got: `request` is before the reply started, `body` is in the middle of it. */
export type ExchangePart = "request" | "body";

export type HttpError =
  | { code: "CANCELLED" }
  | { code: "TIMEOUT"; during: ExchangePart }
  | { code: "NETWORK"; during: ExchangePart; cause: unknown }
  | { code: "STATUS"; status: number; retryAtMs: Option<number> }
  | { code: "BODY_TOO_LARGE" }
  | JsonError;

/** What the client needs of a zod schema. */
export interface ReplySchema<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false; error: unknown };
}

export interface HttpClient {
  /** Any status with its body, for contracts that describe their errors in the body. */
  send(request: HttpRequest): Promise<Result<HttpReply, HttpError>>;
  /** A 2xx reply that matches the schema. Every other status is `STATUS`, and its body is not read. */
  read<T>(request: HttpRequest, schema: ReplySchema<T>): Promise<Result<T, HttpError>>;
}

/** When the service wants to be asked again: `Retry-After` holds seconds or a date. */
function retryTime(headers: Headers): Option<number> {
  const value = headers.get("retry-after");
  if (value === null) return none();
  const time = /^\d+$/.test(value) ? Date.now() + Number(value) * 1000 : Date.parse(value);
  return Number.isNaN(time) ? none() : some(time);
}

/** Sends requests and never throws or rejects. It sends each request once: it doesn't retry, cache or batch. */
export function createHttpClient({ fetcher }: { fetcher: Fetcher }): HttpClient {
  async function exchange(
    request: HttpRequest,
    accepts: (response: Response) => boolean,
  ): Promise<Result<HttpReply, HttpError>> {
    const { url, timeoutMs, maxBytes, signal, ...options } = request;
    if (signal?.aborted) return err({ code: "CANCELLED" });
    const deadline = AbortSignal.timeout(timeoutMs);
    const failure = (during: ExchangePart, cause: unknown): HttpError => {
      if (signal?.aborted) return { code: "CANCELLED" };
      return deadline.aborted ? { code: "TIMEOUT", during } : { code: "NETWORK", during, cause };
    };

    let response: Response;
    try {
      response = await fetcher(url, { ...options, signal: signal ? AbortSignal.any([signal, deadline]) : deadline });
    } catch (cause) {
      return err(failure("request", cause));
    }
    if (!accepts(response)) {
      await discard(response.body);
      return err({ code: "STATUS", status: response.status, retryAtMs: retryTime(response.headers) });
    }
    const body = await readBytes(response.body, maxBytes);
    if (body.kind === "error")
      return err(body.error.code === "UNREADABLE" ? failure("body", body.error.cause) : body.error);
    // A caller that gave up while the last bytes arrived must not act on them.
    if (signal?.aborted) return err({ code: "CANCELLED" });
    return ok({ status: response.status, bytes: body.value });
  }

  return {
    send: (request) => exchange(request, () => true),
    async read(request, schema) {
      const reply = await exchange(request, (response) => response.ok);
      if (reply.kind === "error") return reply;
      const json = parseJson(reply.value.bytes);
      if (json.kind === "error") return json;
      const parsed = schema.safeParse(json.value);
      return parsed.success ? ok(parsed.data) : err({ code: "INVALID_BODY", cause: parsed.error });
    },
  };
}
