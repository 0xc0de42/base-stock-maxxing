import type { OutgoingHttpHeaders, ServerResponse } from "node:http";

/** Every catalog JSON reply opts out of downstream HTTP caches. */
export const JSON_NO_STORE: OutgoingHttpHeaders = { "content-type": "application/json", "cache-control": "no-store" };

/** Write a serialized body with exactly the given headers. */
export function send(
  response: ServerResponse,
  status: number,
  body: string,
  headers: OutgoingHttpHeaders = JSON_NO_STORE,
): void {
  response.writeHead(status, headers);
  response.end(body);
}

export function sendJson(
  response: ServerResponse,
  status: number,
  value: unknown,
  headers: OutgoingHttpHeaders = JSON_NO_STORE,
): void {
  send(response, status, JSON.stringify(value), headers);
}

/**
 * End a request whose handling failed. Once the headers are sent the status can't change, so the connection is
 * closed instead: the client then sees a broken response, not a complete one with an error body added to it.
 */
export function sendFailure(
  response: ServerResponse,
  status: number,
  value: unknown,
  headers: OutgoingHttpHeaders = JSON_NO_STORE,
): void {
  if (response.headersSent) response.destroy();
  else sendJson(response, status, value, headers);
}

export function sendEmpty(response: ServerResponse, status: number, headers: OutgoingHttpHeaders): void {
  response.writeHead(status, headers);
  response.end();
}

/**
 * Relay the status and body of a web `Response` from a contract handler. The
 * handler's own headers are replaced so every route sends the same set.
 */
export async function relay(
  response: ServerResponse,
  result: Response,
  headers: OutgoingHttpHeaders = JSON_NO_STORE,
): Promise<void> {
  send(response, result.status, await result.text(), headers);
}
