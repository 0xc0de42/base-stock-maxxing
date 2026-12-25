import assert from "node:assert/strict";
import { test } from "node:test";
import { Interface, toBeHex, type AbstractProvider, type TransactionRequest } from "ethers";
import { assetDestinationQuery, decodeAssetLoadHttpResponseV2, err, none, ok, some } from "@fusion/catalog-contracts";
import { approvedVaultClankerAssets } from "../../../backend/src/assets/approvedVaultAssets.ts";
import { createAssetCollection } from "../../../backend/src/assets/collection.ts";
import { depositDeploymentSchema } from "../../../backend/src/assets/deployment.ts";
import { createAssetLoadServiceV2 } from "../../../backend/src/assets/loadV2.ts";
import { decodeCandidate, type ProviderRead } from "../../../backend/src/catalog/providers.ts";
import { BASE_CLANKER_DEPLOYMENTS } from "../../../packages/catalog-domain/src/clanker-deployments.ts";
import { INDEX_FACTORY_ABI, INDEX_ERC20_ABI } from "../../../packages/fusion-read/src/indexAbi.ts";
import { basePin } from "../../helpers/backend-settings.mts";
import { silentLogger } from "../../helpers/log.mts";
import { testDouble } from "../../helpers/test-double.cts";

const ranked = toBeHex(101, 20), extra = toBeHex(171, 20), wrongKind = toBeHex(102, 20), unregistered = toBeHex(103, 20);
const settlementToken = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const scope = { chainId: 8453, deploymentId: toBeHex(1, 20) } as const;
const execution = { kind: "fork", chainId: 31337, sourceChainId: 8453, instanceId: "test-vault",
  forkBlock: { number: "25", hash: toBeHex(25, 32) } } as const;
const now = Date.parse("2026-01-01T00:00:00Z");
const native = BASE_CLANKER_DEPLOYMENTS.find(entry => entry.version === "v5");
assert.ok(native);
const nativeFactory = native.factory;

const lum = "0x0fd7a301b51d0a83fcaf6718628174d527b373b6";
function vault(replaced = false, older: string[] = []) {
  const manifest = depositDeploymentSchema(basePin).parse({
    schemaVersion: 1, issuanceModel: "clanker-vault", executionVersion: 5, chainId: 31337,
    settlementToken, deploymentBlock: 25, contracts: { factory: scope.deploymentId, implementation: toBeHex(2, 20), executor: toBeHex(3, 20) },
    assets: [ranked, extra, wrongKind, unregistered, settlementToken, extra, ...older].map(address => ({ address })),
  });
  assert.equal(manifest.executionVersion, 5);
  const abi = new Interface([...INDEX_FACTORY_ABI, ...INDEX_ERC20_ABI,
    "function nativeFactory() view returns(address)", "function assetKind(address) view returns(uint8)",
    "function isLaunchToken(address) view returns(bool)"]);
  const checked: string[] = [];
  const provider = testDouble<AbstractProvider>({
    async getBlock(tag: string | number) {
      return { number: 30, hash: toBeHex(replaced && tag === 30 ? 31 : 30, 32) };
    },
    async call(tx: TransactionRequest) {
      assert.equal(tx.blockTag, 30);
      const parsed = abi.parseTransaction({ data: String(tx.data) });
      assert.ok(parsed);
      const asset = parsed.args.length ? String(parsed.args[0]).toLowerCase() : "";
      if (parsed.name === "assetKind") checked.push(asset);
      const values: Record<string, unknown> = {
        issuanceModel: "clanker-vault", executionVersion: 5n, executor: manifest.contracts.executor,
        settlementToken, nativeFactory, assetKind: older.includes(asset) ? 3n : asset === wrongKind ? 1n : 2n,
        isLaunchToken: asset !== unregistered, name: "On-chain identity", symbol: "CHAIN",
      };
      return abi.encodeFunctionResult(parsed.name, [values[parsed.name]]);
    },
  });
  return { checked, approvedClanker: approvedVaultClankerAssets(manifest, execution, provider) };
}

function catalog(read: ProviderRead) {
  const { approvedClanker, checked } = vault();
  const collection = createAssetCollection([{ ...scope, execution, approvedClanker,
    fusion: async () => err({ code: "RPC_UNAVAILABLE" }) }], read, { logger: silentLogger, now: () => now });
  const service = createAssetLoadServiceV2(collection, { logger: silentLogger, now: () => now });
  async function snapshot(destination: "clanker" | "trending") {
    const result = decodeAssetLoadHttpResponseV2(await service({ version: 2, kind: "query", query: assetDestinationQuery(scope, destination) }));
    assert.equal(result.kind, "ok");
    assert.equal(result.value.status, 200);
    assert.equal(result.value.body.kind, "query");
    return result.value.body.snapshot;
  }
  return { checked, collection, snapshot };
}

test("v5 vault discovery fills a Clanker gap without altering provider observations or Trending", async () => {
  const candidate = decodeCandidate("clanker", { chain_id: 8453, contract_address: ranked, name: "Ranked", symbol: "R",
    factory_address: nativeFactory, type: native.type,
    related: { market: { priceUsd: 2, volume24h: 0, marketDataUpdatedAt: new Date(now).toISOString() } } }, now);
  assert.equal(candidate.kind, "ok");
  const { snapshot } = catalog(async source => ok({ rows: source === "clanker" ? [candidate.value] : [], next: none(), fetchedAtMs: now }));
  const rows = (await snapshot("clanker")).pages[0].rows;
  assert.deepEqual(rows.map(row => row.identity.address).sort(), [ranked, extra]);
  const listed = rows.find(row => row.identity.address === ranked);
  assert.ok(listed);
  assert.equal(listed.metadata.name, "Ranked");
  assert.equal(listed.valuation.primary.status, "available");
  assert.equal(listed.valuation.primary.value.amount, "2");
  assert.equal(listed.volume24h.status, "available");
  assert.equal(listed.volume24h.value.amount, "0");
  assert.deepEqual((await snapshot("trending")).pages[0].rows, [listed]);
});

test("v5 exact lookup checks only the requested approved identity and never fabricates market data", async () => {
  const { collection, checked } = catalog(async () => ok({ rows: [], next: none(), fetchedAtMs: now }));
  const result = await collection({ scope, sources: ["clanker"], addresses: [extra.replace("ab", "AB"), toBeHex(999, 20)] });
  assert.equal(result.kind, "ok");
  assert.deepEqual(checked, [extra]);
  assert.equal(result.value.rows.length, 1);
  const [row] = result.value.rows;
  assert.deepEqual(row.identity, { chainId: 8453, address: extra });
  assert.deepEqual(row.execution, execution);
  assert.equal(row.metadata.symbol, "CHAIN");
  assert.deepEqual(row.capabilities, { status: "unverified", deploymentId: scope.deploymentId });
  assert.deepEqual(row.valuation.primary, { status: "unavailable", reason: "not-reported" });
  assert.deepEqual(result.value.clankerRanking, []);
});

test("v5 vault discovery excludes non-Clanker routes, unregistered tokens and replaced blocks", async () => {
  const { approvedClanker } = vault();
  assert.deepEqual((await approvedClanker()).map(row => row.identity.address), [ranked, extra]);
  assert.deepEqual(await vault(true).approvedClanker(), []);
  const legacy = vault(false, [lum, toBeHex(999, 20)]);
  assert.deepEqual((await legacy.approvedClanker()).map(row => row.identity.address), [ranked, extra, lum]);
});

test("v5 approved identities remain available with partial coverage during a Clanker outage", async () => {
  const { snapshot } = catalog(async source => err({ source, code: "SOURCE_UNAVAILABLE", retryAtMs: none() }));
  const result = await snapshot("clanker");
  assert.deepEqual(result.pages[0].rows.map(row => row.identity.address).sort(), [ranked, extra]);
  assert.deepEqual(result.total, none());
  assert.equal(result.sources[0].enumeration, "partial");
  assert.equal(result.sources[0].status, "stale");
  assert.deepEqual(result.sources[0].reason, some("upstream-failure"));
  assert.deepEqual(result.sources[0].fetchedAtMs, none());
});
