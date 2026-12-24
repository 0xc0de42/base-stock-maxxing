import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { defaultHistorySize } from "../../frontend/src/fusion/live/demoPopulation";
import { batchEndpoint } from "./batch/endpoints";
import { releaseNaming, type Naming } from "./batch/naming";

export interface PopulateRun {
  kind: "run";
  workflow: "seed" | "e2e";
  state: string;
  history: number;
  /** Infinity keeps launching until the bot is stopped. */
  live: number;
  uri: string;
  images: string | undefined;
  origin: URL;
  rpcUrl: URL;
  /** The wallet RPC the app must advertise when it does not run beside the bot. */
  remoteWallet: string | undefined;
  /** Release batch: tagged identities, and only launches after `since` belong to its journal. */
  batch: { naming: Naming; since: number; walletRpc: string } | undefined;
}
export type PopulateRequest =
  | { kind: "help" }
  | { kind: "preview"; history: number; uri: string }
  | PopulateRun;
export interface PopulateRequestError { code: "INVALID_POPULATE_REQUEST"; detail: string }

const invalid = (detail: string) => err<PopulateRequestError>({ code: "INVALID_POPULATE_REQUEST", detail });

function integer(value: string, min: number, max: number): Result<number, PopulateRequestError> {
  const n = Number(value);
  return !/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < min || n > max
    ? invalid(`Expected an integer from ${min} to ${max}, received ${value}.`) : ok(n);
}

function loopback(value: string): Result<URL, PopulateRequestError> {
  const url = URL.canParse(value) ? new URL(value) : undefined;
  return url?.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && url.href === url.origin + "/"
    ? ok(url) : invalid("Use a bare loopback HTTP origin.");
}

function parse(argv: readonly string[]) {
  return parseArgs({
    args: [...argv],
    options: {
      run: { type: "boolean" },
      seed: { type: "boolean" },
      history: { type: "string" },
      "live-count": { type: "string" },
      "metadata-uri": { type: "string" },
      images: { type: "string" },
      state: { type: "string" },
      batch: { type: "string" },
      since: { type: "string" },
      help: { type: "boolean" },
    },
  }).values;
}

/** Everything the bot decides from its arguments and environment before it contacts the app or the chain. */
export function populateRequest(argv: readonly string[], env: Readonly<Record<string, string | undefined>>):
  Result<PopulateRequest, PopulateRequestError> {
  let values: ReturnType<typeof parse>;
  try { values = parse(argv); }
  catch (error) { return invalid(error instanceof Error ? error.message : "Unreadable arguments."); }
  if (values.help) return ok({ kind: "help" });
  const history = integer(values.history ?? String(defaultHistorySize), 2, 1000);
  if (history.kind === "error") return history;
  const live = values["live-count"] === undefined ? ok(Infinity) : integer(values["live-count"], 0, 1_000_000);
  if (live.kind === "error") return live;
  const uri = values["metadata-uri"] ?? "";
  if (!values.run) return ok({ kind: "preview", history: history.value, uri });
  if (!values.state) return invalid("--run requires --state.");
  if (!env.FRONTEND_URL || !env.RPC_URL) return invalid("Missing demo URLs");
  if (values.seed && live.value !== 0) return invalid("Direct population seeds history only. Pass --live-count 0.");
  if ((values.batch === undefined) !== (values.since === undefined) || (values.batch !== undefined && !values.seed))
    return invalid("A batch requires --seed, --batch SHA and --since BLOCK.");
  const rpcUrl = loopback(env.RPC_URL);
  if (rpcUrl.kind === "error") return rpcUrl;
  const run = { kind: "run", workflow: values.seed ? "seed" : "e2e", state: resolve(values.state), history: history.value,
    live: live.value, uri, images: values.images, rpcUrl: rpcUrl.value } as const;
  if (values.batch !== undefined) {
    // A release batch appends tagged launches to an existing fork through a validated app endpoint.
    const endpoint = batchEndpoint(env);
    if (endpoint.kind === "error") return invalid(endpoint.error);
    const naming = releaseNaming(values.batch, history.value);
    if (naming.kind === "error") return invalid(naming.error);
    const since = integer(values.since ?? "", 0, Number.MAX_SAFE_INTEGER);
    if (since.kind === "error") return since;
    const { origin, wallet } = endpoint.value;
    return ok({ ...run, origin, remoteWallet: wallet, batch: { naming: naming.value, since: since.value, walletRpc: wallet } });
  }
  if (env.APP_ENV === "dev" && env.FRONTEND_URL === "http://frontend:3000")
    return ok({ ...run, origin: new URL(env.FRONTEND_URL), remoteWallet: "http://127.0.0.1:8546", batch: undefined });
  const origin = loopback(env.FRONTEND_URL);
  if (origin.kind === "error") return origin;
  return ok({ ...run, origin: origin.value, remoteWallet: undefined, batch: undefined });
}
