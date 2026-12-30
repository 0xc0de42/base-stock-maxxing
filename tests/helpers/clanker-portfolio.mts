import assert from "node:assert/strict";
import {
  BASE_CLANKER_DEPLOYMENTS,
  decodeAssetLoadResponseV2,
  matchesAssetRequest,
  type AssetLoadRequestV2,
} from "@fusion/catalog-contracts";
import { z } from "zod";
import type { Eligibility } from "../../frontend/src/fusion/index/basketEligibility.js";
import { blockHash, contractAddress } from "../../packages/indexer/src/sources.js";
import { addressValue } from "./assert-values.cts";

export const portfolioFixture = z
  .strictObject({
    pin: z.strictObject({ chainId: z.literal(8453), blockNumber: z.int().positive(), blockHash }),
    factory: contractAddress,
    deploymentHash: blockHash,
    launch: z.strictObject({
      token: contractAddress,
      factory: contractAddress.refine((value) =>
        BASE_CLANKER_DEPLOYMENTS.some((item) => item.factory.toLowerCase() === value),
      ),
      txHash: blockHash,
    }),
    stocks: z.tuple([contractAddress, contractAddress]),
  })
  .refine(({ launch, stocks }) => new Set([launch.token, ...stocks]).size === 3, "Expected three distinct assets");
type Fixture = z.output<typeof portfolioFixture>;

export function portfolioLookup({
  pin,
  factory,
  launch,
  stocks,
}: Fixture): Extract<AssetLoadRequestV2, { kind: "lookup" }> {
  return {
    version: 2,
    kind: "lookup",
    scope: { chainId: pin.chainId, deploymentId: factory },
    addresses: [launch.token, ...stocks],
  };
}

/** Match the verified lookup by identity. A partial page must never silently change the basket. */
export function portfolioPicks(fixture: Fixture, pinTimestamp: number, response: unknown) {
  const decoded = decodeAssetLoadResponseV2(response);
  assert(decoded.kind === "ok" && decoded.value.kind === "lookup", "Invalid portfolio lookup");
  const lookup = decoded.value;
  assert(matchesAssetRequest(portfolioLookup(fixture), lookup), "Unexpected portfolio scope or assets");
  const { launch, stocks, pin, factory, deploymentHash } = fixture;
  assert.deepEqual(
    lookup.execution,
    {
      kind: "fork",
      chainId: 31337,
      sourceChainId: pin.chainId,
      instanceId: factory + ":" + deploymentHash,
      forkBlock: { number: String(pin.blockNumber), hash: pin.blockHash },
    },
    "Portfolio lookup belongs to a different fork",
  );
  const hints = lookup.launchHints?.map(({ token, factory, txHash }) => ({
    token: token.toLowerCase(),
    factory: factory.toLowerCase(),
    txHash: txHash.toLowerCase(),
  }));
  assert.deepEqual(hints, [launch], "Expected the fixture launch transaction");

  function pick(address: string, source: "clanker" | "stocks") {
    const row = lookup.rows.find((item) => item.identity.address.toLowerCase() === address);
    assert(row, "Missing fixture asset " + address);
    assert.deepEqual(row.provenance, [source]);
    assert.equal(row.classification, source === "clanker" ? "token" : "stock-token");
    const { capabilities } = row;
    assert(
      capabilities.status === "unverified" ||
        (source === "stocks" && capabilities.status === "verified" && capabilities.funding && capabilities.redemption),
      "Disabled asset or already registered launch " + address,
    );
    return { row, address: addressValue(address), symbol: row.metadata.symbol };
  }

  const token = pick(launch.token, "clanker");
  const created = token.row.metadata.createdAtMs;
  assert(
    created.kind === "some" && created.value > (pinTimestamp - 3600) * 1000 && created.value <= pinTimestamp * 1000,
    "Expected a launch in the final hour through the fork pin",
  );
  return [token, pick(stocks[0], "stocks"), pick(stocks[1], "stocks")] as const;
}

type Probe = (pick: ReturnType<typeof portfolioPicks>[number]) => Promise<Eligibility>;

/** All probes are read-only. Only a single picker event can register the exact launch. */
export async function selectPortfolio(picks: ReturnType<typeof portfolioPicks>, check: Probe, select: Probe) {
  const [token, ...stocks] = picks;
  for (const stock of stocks) {
    const result = await check(stock);
    assert.equal(
      result.status,
      "available",
      stock.symbol + ": " + ("reason" in result ? result.reason : result.status),
    );
  }
  const preview = await check(token);
  assert.equal(preview.status, "registration_required", "reason" in preview ? preview.reason : preview.status);
  const selected = await select(token);
  assert.equal(selected.status, "available", "reason" in selected ? selected.reason : selected.status);
}

export function pageFetch(origin: URL, send: typeof fetch): typeof fetch {
  return (input, init) => {
    if (typeof input !== "string" || !input.startsWith("/")) return send(input, init);
    const url = new URL(input, origin);
    assert.equal(url.origin, origin.origin);
    const headers = new Headers(init?.headers);
    if (init?.method === "POST") headers.set("origin", origin.origin);
    return send(url, { ...init, headers });
  };
}
