import type { IncomingMessage, ServerResponse } from "node:http";
import {
  assertNever,
  nestedActionSchema,
  nestedCatalogRequestSchema,
  ok,
  routeCheckSchema,
  routeRequestSchema,
  type Option,
  type Result,
  type RouteRequest,
  type RouteStatus,
} from "@fusion/catalog-contracts";
import type { JWTVerifyGetKey } from "jose";
import type { StageRemoval } from "../../../../packages/catalog-contracts/src/fork-operations";
import { MAX_IDENTITY_BYTES } from "../../../../packages/fusion-read/src/identityDocument";
import type { PublicRuntime } from "../../../../packages/fusion-read/src/publicRuntime";
import type { FusionHttpSettings } from "../../config/fusion";
import type { Logger } from "../../config/logger";
import { parseJson } from "../../decode";
import { identityHandler } from "../../identity";
import type { IndexedStatus, Unavailable } from "../../indexing/health";
import type { UnexpectedError } from "../../unexpected";
import { serviceAuth } from "../auth";
import { LOAD_BODY_LIMIT, readBounded } from "../body";

type WebHandler = (request: Request) => Promise<Response>;

type Reply = Result<Response, UnexpectedError>;
type ApprovalError = "NO_EVIDENCE" | "UNVERIFIED" | "UNAVAILABLE";

export interface StatusHandlers {
  /** Independent of wallet ingress and launcher availability. */
  status(signal: AbortSignal, detail: "runtime" | "health"): Promise<Result<IndexedStatus, Unavailable>>;
}

export interface FusionHandlers extends StatusHandlers {
  catalog: WebHandler;
  load: WebHandler;
  trending: WebHandler;
  nested(
    operation: "catalog" | "simulate",
    input: unknown,
    signal: AbortSignal,
  ): Promise<{ status: number; body: unknown }>;
  check(request: RouteRequest, signal: AbortSignal): Promise<RouteStatus>;
  /** Return a fresh, deployment-bound capability only after checking launcher readiness. */
  registration?(runtime: PublicRuntime, signal: AbortSignal): Promise<Option<RegisterSelection>>;
  approval?(hash: string, runtime: PublicRuntime, signal: AbortSignal): Promise<Result<StageRemoval, ApprovalError>>;
}

type RegisterSelection = (request: RouteRequest, signal: AbortSignal) => Promise<RouteStatus>;

const identityPath = "/api/v1/identity";
const registerPath = "/api/v1/assets/route-register";
const checkPath = "/api/v1/assets/route-check";
const postPaths = new Set([
  "/api/v1/load",
  "/api/v1/assets/trending",
  "/api/v1/nested/catalog",
  "/api/v1/nested/simulate",
  identityPath,
  checkPath,
]);

export function rejected(status: number, code = "SERVICE_REJECTED"): Reply {
  return ok(Response.json({ code }, { status }));
}

export async function statusRead(target: string, handlers: StatusHandlers, signal: AbortSignal): Promise<Reply> {
  if (target !== "/api/v1/runtime" && target !== "/api/v1/health") return rejected(404);
  const health = target === "/api/v1/health";
  const current = await handlers.status(signal, health ? "health" : "runtime");
  if (current.kind === "error")
    return ok(Response.json({ status: "unavailable", network: "fork", ...current.error }, { status: 503 }));
  // Explicit projection keeps the private deployment evidence out of both status listeners.
  const { runtime, indexGeneration, coverage, capabilities, jobs, routes } = current.value;
  const common = {
    version: runtime.version,
    generation: runtime.generation,
    network: "fork",
    indexGeneration,
    coverage,
    capabilities,
  };
  return ok(
    Response.json(
      health ? { ...common, status: "ok", catalogProtocolVersion: 1, jobs, routes } : { ...runtime, ...common },
    ),
  );
}

async function withRuntime(
  handlers: StatusHandlers,
  signal: AbortSignal,
  handle: (runtime: PublicRuntime) => Promise<Reply>,
): Promise<Reply> {
  const result = await handlers.status(signal, "runtime");
  if (result.kind === "error") return rejected(503, result.error.code);
  return handle(result.value.runtime);
}

async function route(target: string, input: unknown, handlers: FusionHandlers, signal: AbortSignal): Promise<Reply> {
  if (target === checkPath) {
    const check = routeCheckSchema.safeParse(input);
    if (!check.success) return rejected(400, "INVALID_QUERY");
    const { readOnly: _readOnly, ...request } = check.data;
    return ok(Response.json(await handlers.check(request, signal)));
  }
  const parsed = routeRequestSchema.safeParse(input);
  if (!parsed.success) return rejected(400, "INVALID_QUERY");
  const request = parsed.data;
  const { registration } = handlers;
  if (target !== registerPath || !registration) return rejected(404);
  return withRuntime(handlers, signal, async (runtime) => {
    const { manifest } = runtime;
    if (manifest.chainId !== 31337 || manifest.executionVersion !== 5 || manifest.routePolicyVersion === undefined)
      return rejected(404);
    if (
      request.factory.toLowerCase() !== manifest.contracts.factory.toLowerCase() ||
      request.executor.toLowerCase() !== manifest.contracts.executor.toLowerCase() ||
      /^0x0+$/.test(request.token)
    )
      return rejected(400, "INVALID_QUERY");
    const operation = await registration(runtime, signal);
    if (operation.kind === "none") return rejected(404);
    if (signal.aborted) return rejected(503);
    return ok(Response.json(await operation.value(request, signal)));
  });
}

async function approvalRead(
  hash: string,
  approval: NonNullable<FusionHandlers["approval"]>,
  runtime: PublicRuntime,
  signal: AbortSignal,
): Promise<Reply> {
  const proof = await approval(hash, runtime, signal);
  if (proof.kind === "error") {
    switch (proof.error) {
      case "NO_EVIDENCE":
        return rejected(404);
      case "UNVERIFIED":
        return rejected(409);
      case "UNAVAILABLE":
        return rejected(503);
      default:
        return assertNever(proof.error);
    }
  }
  const { manifest } = runtime;
  if (
    proof.value.hash !== hash ||
    proof.value.chainId !== manifest.chainId ||
    proof.value.deploymentBlock !== manifest.deploymentBlock ||
    proof.value.target !== manifest.settlementToken
  )
    return rejected(409);
  return ok(Response.json(proof.value));
}

async function productPost(
  request: IncomingMessage,
  target: string,
  handlers: FusionHandlers,
  signal: AbortSignal,
): Promise<Reply> {
  const body = await readBounded(request.iterator({ destroyOnReturn: false }), LOAD_BODY_LIMIT);
  if (body.kind === "error") return rejected(413);
  if (target === "/api/v1/load" || target === "/api/v1/assets/trending") {
    const handler = target === "/api/v1/load" ? handlers.load : handlers.trending;
    return ok(
      await handler(new Request("http://catalog.local" + target, { method: "POST", body: body.value, signal })),
    );
  }
  const input = parseJson(body.value.toString("utf8"));
  if (input.kind === "none") return rejected(400, "INVALID_QUERY");
  if (target === checkPath || target === registerPath) return route(target, input.value, handlers, signal);
  const operation = target === "/api/v1/nested/catalog" ? "catalog" : "simulate";
  const schema = operation === "catalog" ? nestedCatalogRequestSchema : nestedActionSchema;
  const parsed = schema.safeParse(input.value);
  if (!parsed.success) return rejected(400, "INVALID_QUERY");
  const reply = await handlers.nested(operation, parsed.data, signal);
  return ok(Response.json(reply.body, { status: reply.status }));
}

/** Only match raw, origin-form targets. Never forward URL authority, credentials or browser headers. */
export function productRoutes(
  config: FusionHttpSettings,
  handlers: FusionHandlers,
  logger: Logger,
  keys?: JWTVerifyGetKey,
) {
  const authorized = serviceAuth(config, logger, keys);
  const identity = identityHandler(config.FUSION_IDENTITY_DIRECTORY, config.PUBLIC_APP_ORIGIN, logger);
  return async (request: IncomingMessage, response: ServerResponse, signal: AbortSignal): Promise<Reply> => {
    const { headers, method, url: target = "" } = request;
    if (request.headersDistinct.authorization?.length !== 1 || !(await authorized(headers.authorization)))
      return rejected(401);
    if (signal.aborted) return rejected(503);
    if (
      headers["sec-fetch-site"] === "cross-site" ||
      (headers.origin !== undefined && headers.origin !== config.PUBLIC_APP_ORIGIN)
    )
      return rejected(403, "INVALID_ORIGIN");

    if (method === "GET") {
      if (/^\/api\/v1\/assets(?:\?[^#]*)?$/.test(target))
        return ok(await handlers.catalog(new Request("http://catalog.local" + target, { signal })));
      if (/^\/api\/v1\/identity\/[0-9a-f]{64}$/.test(target))
        return withRuntime(handlers, signal, async () => ok(await identity(request, target)));
      const removal = /^\/api\/v1\/approval-removal\/(0x[0-9a-f]{64})$/.exec(target);
      const { approval } = handlers;
      if (config.APP_ENV === "stage" && removal && approval)
        return withRuntime(handlers, signal, (runtime) => approvalRead(removal[1], approval, runtime, signal));
      return statusRead(target, handlers, signal);
    }

    const registration = target === registerPath && handlers.registration;
    if (method !== "POST" || (!postPaths.has(target) && !registration)) return rejected(404);
    if ((target === identityPath || registration) && headers.origin !== config.PUBLIC_APP_ORIGIN)
      return rejected(403, "INVALID_ORIGIN");
    if (headers["content-type"]?.split(";")[0].trim() !== "application/json") return rejected(415);
    const limit = target === identityPath ? MAX_IDENTITY_BYTES : LOAD_BODY_LIMIT;
    if (Number(headers["content-length"]) > limit) return rejected(413);
    if (headers.expect) response.writeContinue();
    if (target === identityPath) return withRuntime(handlers, signal, async () => ok(await identity(request, target)));
    return productPost(request, target, handlers, signal);
  };
}
