import { requiredEnv } from "../../scripts/lib/values.cts";
import { mkdir, writeFile } from "node:fs/promises";
import { JsonRpcProvider, formatUnits, parseUnits } from "ethers";
import { LiveBackend } from "../../frontend/src/fusion/live/backend";
import { demoPortfolio } from "../../frontend/src/fusion/live/demoPopulation";
import { prepareOriginalLaunch } from "../../frontend/src/fusion/live/originalLaunch";
import { quoteLaunchBudget } from "../../frontend/src/fusion/live/launchQuote";
import { clankerVenue } from "../../frontend/src/fusion/live/venues/clanker";
import type {
  DeploymentManifest,
  VenueAdapter,
} from "../../frontend/src/fusion/live/types";
import { asAddress } from "../../frontend/src/fusion/live/units";

interface Measurement {
  creatorAllocationBasis: string;
  additionalBackingCapacityUsdc: string;
  reserveShares: string;
  reservePercent: string;
  outstandingShares: string;
  backingPerShareUsdc: string;
  creatorShares: string;
  creatorBackingUsdc: string;
  purchaseTarget: string;
  nativePurchaseUsdc?: string;
  totalWith850BackingUsdc?: string;
  error?: string;
}
async function main() {
  const origin = new URL(process.env.FRONTEND_URL ?? "http://127.0.0.1:3276");
  const endpoint = new URL(
    requiredEnv("RPC_URL"),
  );
  for (const u of [origin, endpoint])
    if (u.protocol !== "http:" || u.hostname !== "127.0.0.1")
      throw new Error("Local fork only.");
  const config = (await (
    await fetch(new URL("/api/config", origin))
  ).json()) as { configured: boolean; manifest: DeploymentManifest };
  if (!config.configured || config.manifest.chainId !== 31337)
    throw new Error("Configured local fork required.");
  const provider = new JsonRpcProvider(endpoint.href, undefined, {
    cacheTimeout: -1,
  });
  const dir = process.env.EVIDENCE_DIR ?? "../test-results/launch-economics";
  await mkdir(dir, { recursive: true });
  try {
    if ((await provider.getNetwork()).chainId !== 31337n)
      throw new Error("Local fork required.");
    const venue: VenueAdapter = {
      ...clankerVenue,
      prepareLaunch: (context, draft) =>
        clankerVenue.prepareLaunch(
          context,
          draft,
          new URL("/api/clanker/prepare", origin).href,
        ),
    };
    const backend = new LiveBackend(
      config.manifest,
      provider,
      () => provider.getSigner(2),
      venue,
    );
    const account = asAddress(await (await provider.getSigner(2)).getAddress());
    const defaults = demoPortfolio(0, 2, "ipfs://local-economics/{symbol}");
    // Only the native launch purchase is measured. A tiny basket prepares identical native
    // tax/liquidity parameters without pretending to quote an unknown AX1 collateral pool.
    const form = {
      ...defaults.form,
      name: "Launch Economics",
      symbol: "ECON",
      creatorShares: "5",
      dividends: "10",
      acc: "60",
      ret: "0",
      minStrategy: "10",
      minHold: "0.001",
      slippage: "1",
      picks: [
        {
          asset: asAddress("0xc6113b61cCf7184C44C12016E6739ac40f48CcCC"),
          weight: "100",
        },
      ],
    };
    const review = await prepareOriginalLaunch(backend, account, form, {
      ...defaults.funding,
      reserveBudget: "0.000001",
      minimumCreatorShares: "4.95",
    });
    const cap = BigInt(config.manifest.maxSupply),
      wad = 10n ** 18n,
      backing = 850n * wad;
    const reserves = [
      "0",
      "1000",
      "10000",
      "100000",
      "1000000",
      "10000000",
      "50000000",
      "100000000",
      "250000000",
      "500000000",
      "750000000",
      "900000000",
      "990000000",
      "999000000",
      "999999150",
    ];
    const rows: Measurement[] = [];
    const result = {
      assumptions: {
        backingUsdc: "850",
        fixedSupply: formatUnits(cap, 18),
        buyTaxPercent: "2",
        sellTaxPercent: "2",
        holderAllocationPercent: "10",
        antiSnipe: false,
        method:
          "Read-only eth_call of native createLaunchAndBuy using temporary balance/allowance overrides; same native configuration, varying net purchase target. Upper quote bound within 0.01%; excludes basket execution fees/impact, gas and extra slippage cushion. No broadcast.",
        limitation:
          "850 USDC is a backing-value assumption, not an executable AX1 basket quote. Reserve is future share issuance capacity, not additional currently backed value.",
      },
      block: review.plan.nativePlan!.block,
      manifest: config.manifest,
      rows,
    };
    const save = () =>
      writeFile(
        `${dir}/measurements.json`,
        JSON.stringify(result, null, 2) + "\n",
      );
    const scenarios = [
      ...reserves.map((reserve) => ({
        reserve,
        creatorBasis: "5 tokens",
        creatorBacking: undefined as bigint | undefined,
      })),
      ...["0", "10000000", "50000000", "100000000", "500000000"].flatMap(
        (reserve) =>
          [5n, 425n].map((value) => ({
            reserve,
            creatorBasis: `${value} USDC of backing`,
            creatorBacking: value * wad,
          })),
      ),
    ];
    for (const scenario of scenarios) {
      const { reserve, creatorBasis, creatorBacking } = scenario;
      const r = parseUnits(reserve, 18),
        outstanding = cap - r;
      const creator =
        creatorBacking === undefined
          ? 5n * wad
          : (outstanding * creatorBacking) / backing;
      const row: Measurement = {
        creatorAllocationBasis: creatorBasis,
        additionalBackingCapacityUsdc: formatUnits(
          (backing * r) / outstanding,
          18,
        ),
        reserveShares: reserve,
        reservePercent: formatUnits((r * 100n * wad) / cap, 18),
        outstandingShares: formatUnits(outstanding, 18),
        backingPerShareUsdc: formatUnits((backing * wad) / outstanding, 18),
        creatorShares: formatUnits(creator, 18),
        creatorBackingUsdc: formatUnits((backing * creator) / outstanding, 18),
        purchaseTarget: formatUnits(r + creator, 18),
      };
      try {
        const cost = await quoteLaunchBudget(backend, review.plan, r + creator);
        row.nativePurchaseUsdc = formatUnits(cost, 6);
        row.totalWith850BackingUsdc = formatUnits(cost + 850000000n, 6);
      } catch (e) {
        row.error = e instanceof Error ? e.message : String(e);
      }
      rows.push(row);
      await save();
      console.log(JSON.stringify(row));
    }
    if (
      (await provider.getBlock(review.block.number))?.hash !== review.block.hash
    )
      throw new Error("Measurement block changed.");
  } finally {
    provider.destroy();
  }
}
main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exitCode = 1;
});
