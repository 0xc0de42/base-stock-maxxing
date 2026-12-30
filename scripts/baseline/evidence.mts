import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  addressSchema,
  basketHistorySchema,
  decimalSchema,
  err,
  hashSchema,
  nonnegativeDecimalSchema,
  ok,
  optionSchema,
  timestampSchema,
  uint256Schema,
  type Result,
} from "@fusion/catalog-contracts";
import listing from "../../backend/src/catalog/cstockListing.json" with { type: "json" };

const id = addressSchema.regex(/^0x[0-9a-f]{40}$/);
const height = timestampSchema;
const block = z.strictObject({ number: height, hash: hashSchema.regex(/^0x[0-9a-f]{64}$/) });
const header = block.extend({ timestamp: timestampSchema });
export type Header = z.infer<typeof header>;

const stock = z.strictObject({
  address: id,
  symbol: z.string().regex(/^[A-Za-z0-9.]+$/),
  purchase: z.enum(["unverified", "route-unavailable"]),
});
const directory = new Map(listing.stocks.map((row) => [row.address.toLowerCase(), row.symbol]));
const stocks = z
  .strictObject({
    pages: z.tuple([z.literal(50), z.literal(50), z.literal(36)]),
    total: z.literal(136),
    rows: z.array(stock).length(136),
    search: z.strictObject({ unverified: id, unavailable: id }),
  })
  .refine(
    ({ rows, search }) =>
      new Set(rows.map((row) => row.address)).size === 136 &&
      rows.every((row) => directory.get(row.address) === row.symbol) &&
      rows.some((row) => row.address === search.unverified && row.purchase === "unverified") &&
      rows.some((row) => row.address === search.unavailable && row.purchase === "route-unavailable") &&
      rows.every((row, i) => i === 0 || row.purchase === "route-unavailable" || rows[i - 1].purchase === "unverified"),
  );

const change = z.discriminatedUnion("status", [
  z.strictObject({ status: z.enum(["available", "stale"]), amount: decimalSchema }),
  z.strictObject({
    status: z.literal("unavailable"),
    reason: z.enum([
      "integration-missing",
      "not-reported",
      "insufficient-history",
      "upstream-failure",
      "invalid-data",
      "incomplete-valuation",
      "zero-starting-value",
    ]),
  }),
  z.strictObject({ status: z.literal("inapplicable"), reason: z.literal("not-a-product-metric") }),
]);
// Exact backing uses unreduced products, which can exceed uint256 even when every input fits.
const ratio = z.strictObject({
  n: z.string().regex(/^(0|[1-9][0-9]*)$/),
  d: z.string().regex(/^[1-9][0-9]*$/),
});
const vault = z.strictObject({
  factory: id,
  address: id,
  supply: optionSchema(uint256Schema),
  holdings: z
    .array(
      z.strictObject({
        kind: z.enum(["child", "token", "cash"]),
        address: id,
        quantity: optionSchema(uint256Schema),
      }),
    )
    .min(1),
  mark: z.strictObject({
    block: block,
    method: z.literal("stored-route-spot-backing"),
    backing: optionSchema(ratio),
  }),
  volume24h: basketHistorySchema.shape.volume24h,
  points: basketHistorySchema.shape.points,
  returns: z.strictObject({
    "1h": change,
    "4h": change,
    "12h": change,
    "24h": change,
    "7d": change,
    sinceLaunch: change,
  }),
});

const clanker = z
  .strictObject({
    pin: header,
    cutoffExclusive: timestampSchema,
    sample: header,
    passed: z.strictObject({ exact: z.boolean(), text: z.boolean(), probes: height }),
    saleFailed: z.strictObject({ exact: z.boolean(), text: z.boolean(), probes: height }),
    outside: z.strictObject({ exact: z.boolean(), probes: height }),
  })
  .refine(({ pin, cutoffExclusive, sample }) => pin.timestamp - cutoffExclusive === 3600 && inWindow(sample, pin));

export function inWindow(candidate: Header, pin: Header): boolean {
  return (
    candidate.timestamp > pin.timestamp - 3600 &&
    candidate.timestamp <= pin.timestamp &&
    candidate.number <= pin.number &&
    (candidate.number !== pin.number || (candidate.hash === pin.hash && candidate.timestamp === pin.timestamp))
  );
}

// Whitelist observations. Never take environment, operator identities, upstream payloads, cursors or free-form errors.
export const catalogSchema = z.strictObject({
  stocks,
  health: z.strictObject({
    status: z.literal(200),
    body: z.strictObject({
      status: z.literal("ok"),
      catalogProtocolVersion: z.literal(1),
    }),
  }),
  errors: z.strictObject({
    offline: z.strictObject({
      status: z.literal(503),
      body: z.strictObject({
        status: z.literal("unavailable"),
        code: z.literal("FORK_UNAVAILABLE"),
      }),
    }),
    invalid: z.strictObject({ status: z.literal(400), body: z.strictObject({ code: z.literal("INVALID_QUERY") }) }),
    stale: z.strictObject({ status: z.literal(409), body: z.strictObject({ code: z.literal("STALE_CURSOR") }) }),
  }),
});
const evidence = catalogSchema
  .extend({
    scope: z.strictObject({
      chainId: z.literal(31337),
      upstreamChainId: z.literal(8453),
      pin: block,
      head: header,
      factories: z.array(z.strictObject({ address: id, start: block })).min(1),
    }),
    clanker,
    funderSettlementRaw: optionSchema(uint256Schema),
    platformVolume24hUsdc: optionSchema(nonnegativeDecimalSchema),
    vaults: z.array(vault).min(1),
  })
  .refine(
    ({ scope: { pin, head, factories }, vaults }) =>
      factories.every(
        ({ start, address }) =>
          start.number > pin.number && start.number <= head.number && vaults.some((vault) => vault.factory === address),
      ) &&
      new Set(factories.map((f) => f.address)).size === factories.length &&
      new Set(vaults.map((v) => v.address)).size === vaults.length &&
      vaults.every(
        (v) =>
          factories.some((f) => f.address === v.factory) &&
          v.mark.block.hash === head.hash &&
          v.mark.block.number === head.number &&
          v.points.every(
            (p) =>
              p.block.hash === head.hash && p.block.number === String(head.number) && p.atMs === head.timestamp * 1000,
          ),
      ),
  );

const ms = z.number().finite().nonnegative();
export const warmRequests = 20;
const report = z.strictObject({
  version: z.literal(1),
  source: z.literal("offline-fixture"),
  evidence,
  metrics: z.strictObject({
    stockLoad: z.strictObject({ coldMs: ms, warmMs: z.array(ms).length(warmRequests) }),
    providerCalls: z.strictObject({
      getNetwork: height,
      getBlock: height,
      getLogs: height,
      call: height,
      send: height,
    }),
  }),
});
export type Report = z.infer<typeof report>;
export type CaptureError = {
  code:
    | "INVALID_EVIDENCE"
    | "SOURCE_UNAVAILABLE"
    | "HEAD_CHANGED"
    | "CAPTURE_FAILED"
    | "READ_FAILED"
    | "PARITY_MISMATCH"
    | "USAGE";
};
export type Capture<T> = Result<T, CaptureError>;

export function parseReport(input: unknown): Capture<Report> {
  const parsed = report.safeParse(input);
  return parsed.success ? ok(parsed.data) : err({ code: "INVALID_EVIDENCE" });
}

export function compare(reference: Report, current: Report): Capture<void> {
  return isDeepStrictEqual(reference.evidence, current.evidence) ? ok(undefined) : err({ code: "PARITY_MISMATCH" });
}

export function latency({
  metrics: {
    stockLoad: { coldMs, warmMs },
  },
}: Report) {
  const sorted = warmMs.toSorted((a, b) => a - b);
  return {
    coldMs,
    warmP50Ms: sorted[Math.ceil(sorted.length * 0.5) - 1],
    warmP95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1],
  };
}
