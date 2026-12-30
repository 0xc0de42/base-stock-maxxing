import { assetDestinationQuery, err, none, ok, type ExecutionContext } from "@fusion/catalog-contracts";
import { createAssetLoadService } from "../../backend/src/assets/load.ts";
import { decodeClankerLaunch, quantity } from "../../backend/src/catalog/indexer/events.ts";
import { openClankerIndex } from "../../backend/src/catalog/indexer/storage.ts";
import { startRouteSweep } from "../../backend/src/catalog/trading-routes/sweep.ts";
import events from "../../tests/unit/catalog/fixtures/clanker-logs.json" with { type: "json" };
import { inWindow, type Capture, type Header, type Report } from "./evidence.mts";

type Scope = Report["evidence"]["scope"];
const failed = err({ code: "SOURCE_UNAVAILABLE" as const });

// This sample has a recorded event timestamp, label and hash. Keep its Base pin independent
// from the fork fixture, whose pin is later and has no recorded one-hour launch evidence.
export async function captureClanker({ head, factories }: Scope): Promise<Capture<Report["evidence"]["clanker"]>> {
  const sample = events.find((event) => event.version === "v4");
  const previous = events.find((event) => event.version === "v3.1");
  if (!sample || !previous) return failed;
  const scoped = decodeClankerLaunch(sample.log);
  const older = decodeClankerLaunch(previous.log);
  const time = quantity.safeParse(sample.log.blockTimestamp);
  const prior = quantity.safeParse(previous.log.blockTimestamp);
  if (scoped.kind === "error" || older.kind === "error" || !time.success || !prior.success) return failed;
  const launch = scoped.value;
  const outsideToken = older.value.token;
  if (launch.symbol.kind === "none") return failed;
  const ticker = launch.symbol.value;
  const pin: Header = { number: launch.blockNumber, hash: launch.blockHash, timestamp: time.data };
  const candidates = [
    { launch, timestamp: time.data },
    { launch: older.value, timestamp: prior.data },
  ];
  const eligible = candidates.filter(({ launch, timestamp }) =>
    inWindow({ number: launch.blockNumber, hash: launch.blockHash, timestamp }, pin),
  );
  const index = openClankerIndex(":memory:", Math.min(...eligible.map((row) => row.launch.blockNumber)));
  if (index.kind === "error") return failed;
  const store = index.value;
  const scope = { chainId: 8453, deploymentId: factories[0].address };
  const execution: ExecutionContext = {
    kind: "fork",
    chainId: 31337,
    sourceChainId: 8453,
    instanceId: "offline",
    forkBlock: { number: String(pin.number), hash: pin.hash },
  };
  async function exercise(sale: boolean) {
    let probes = 0;
    let unavailable = false;
    const sweep = startRouteSweep(store.reader, {
      onError: () => {
        unavailable = true;
      },
      reads: {
        forkBlock: pin.number,
        busy: () => false,
        head: async () => ok(head),
        onChain: async () => ok(true),
        registered: async () => ok(new Set()),
        probe: async () => {
          probes++;
          return sale ? ok(undefined) : err({ status: "unavailable", reason: "SALE_FAILED" });
        },
      },
    });
    try {
      const service = createAssetLoadService(
        async () =>
          ok({
            execution,
            rows: [],
            dataRevision: "fixture",
            createdAtMs: pin.timestamp * 1000,
            sources: [
              {
                source: "clanker",
                status: "healthy",
                enumeration: "partial",
                reason: none(),
                refresh: "idle",
                fetchedAtMs: none(),
              },
            ],
          }),
        () => pin.timestamp * 1000,
        {
          ...store.reader,
          eligibleRoutes: (_, hints) => sweep.current(hints),
        },
      );
      const query = assetDestinationQuery(scope, "clanker");
      async function search(search: string): Promise<boolean> {
        const response = await service({ kind: "initial", query: { ...query, filters: { ...query.filters, search } } });
        if (response.status !== 200) {
          unavailable = true;
          return false;
        }
        const hits = response.body.pages.flatMap((page) => page.rows);
        if (hits.some((row) => row.identity.address.toLowerCase() !== launch.token)) unavailable = true;
        return hits.length === 1;
      }
      const outside = { exact: await search(outsideToken), probes };
      const result = { exact: await search(launch.token), text: await search(ticker), probes: probes - outside.probes };
      return unavailable ? failed : ok({ outside, result });
    } finally {
      await sweep.stop();
    }
  }

  let result: Capture<Report["evidence"]["clanker"]>;
  try {
    if (eligible.length !== 1 || store.record(eligible.map((row) => row.launch)).kind === "error") return failed;
    const passed = await exercise(true);
    const denied = await exercise(false);
    if (passed.kind === "error" || denied.kind === "error") return failed;
    result = ok({
      pin,
      sample: pin,
      cutoffExclusive: pin.timestamp - 3600,
      passed: passed.value.result,
      saleFailed: denied.value.result,
      outside: passed.value.outside,
    });
  } finally {
    if (store.close().kind === "error") result = failed;
  }
  return result;
}
