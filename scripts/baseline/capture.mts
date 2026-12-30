import { Interface, type JsonRpcProvider } from "ethers";
import { err, none, ok, some, type BasketHistory, type AssetRow } from "@fusion/catalog-contracts";
import { applyBasketHistory, sampleMarks } from "../../backend/src/assets/basketPerformance.ts";
import { accountTrades, tradeLog } from "../../backend/src/assets/basketTrades.ts";
import { depositFactories } from "../../backend/src/assets/deployment.ts";
import type { FusionCollection } from "../../backend/src/assets/fusion.ts";
import { INDEX_ERC20_ABI } from "../../packages/fusion-read/src/indexAbi.ts";
import { basePin as pin } from "../../tests/helpers/backend-settings.mts";
import { indexedVaults } from "../../tests/helpers/indexed-vaults.mts";
import { vaultFixture } from "../../tests/unit/catalog/fixtures/vault.mts";
import { captureCatalog } from "./catalog.mts";
import { captureClanker } from "./clanker.mts";
import { parseReport, type Capture, type Report } from "./evidence.mts";

const failed = err({ code: "SOURCE_UNAVAILABLE" as const });

// Count requests at the disposable provider boundary. These are not billable upstream calls.
function observe(provider: JsonRpcProvider): Report["metrics"]["providerCalls"] {
  const counts = { getNetwork: 0, getBlock: 0, getLogs: 0, call: 0, send: 0 };
  const { getNetwork, getBlock, getLogs, call, send } = provider;
  provider.getNetwork = () => {
    counts.getNetwork++;
    return getNetwork.call(provider);
  };
  provider.getBlock = (...args) => {
    counts.getBlock++;
    return getBlock.apply(provider, args);
  };
  provider.getLogs = (...args) => {
    counts.getLogs++;
    return getLogs.apply(provider, args);
  };
  provider.call = (...args) => {
    counts.call++;
    return call.apply(provider, args);
  };
  provider.send = (...args) => {
    counts.send++;
    return send.apply(provider, args);
  };
  return counts;
}

function change(metric: BasketHistory["sinceLaunch"] | BasketHistory["return7d"]) {
  return metric.status === "available" || metric.status === "stale"
    ? { status: metric.status, amount: metric.value.amount }
    : metric;
}

function snapshot({ identity, extension, returns }: AssetRow, { valuations }: FusionCollection) {
  if (extension.kind !== "fusion" || !extension.history || !extension.basket || !extension.factory) return failed;
  const address = identity.address.toLowerCase();
  const { basket, history, backing } = extension;
  const value = valuations?.get(address);
  return ok({
    address,
    factory: extension.factory.toLowerCase(),
    supply: basket.supply,
    holdings: basket.holdings.map(({ address, kind, quantity }) => ({
      address: address.toLowerCase(),
      kind,
      quantity,
    })),
    mark: {
      block: { number: Number(basket.block.number), hash: basket.block.hash },
      method: "stored-route-spot-backing",
      backing:
        value && backing.status === "available" && backing.value.coverage === "complete"
          ? some({ n: String(value.n), d: String(value.d) })
          : none(),
    },
    volume24h: history.volume24h,
    points: history.points,
    returns: {
      "1h": change(returns["1h"]),
      "4h": change(returns["4h"]),
      "12h": change(returns["12h"]),
      "24h": change(returns["24h"]),
      "7d": change(history.return7d),
      sinceLaunch: change(history.sinceLaunch),
    },
  });
}

export async function capture(): Promise<Capture<Report>> {
  const fixture = vaultFixture();
  const { provider, manifest, state } = fixture;
  const providerCalls = observe(provider);
  try {
    const first = await provider.getBlock("latest");
    if (!first?.hash) return failed;
    const head = { number: first.number, hash: first.hash, timestamp: first.timestamp };
    const factories = [];
    for (const deployment of depositFactories(manifest)) {
      const block = await provider.getBlock(deployment.deploymentBlock);
      if (!block?.hash || block.number !== deployment.deploymentBlock) return failed;
      factories.push({
        address: deployment.contracts.factory.toLowerCase(),
        start: { number: block.number, hash: block.hash },
      });
    }
    const scope = {
      chainId: manifest.chainId,
      upstreamChainId: pin.chainId,
      head,
      factories,
      pin: { number: pin.blockNumber, hash: pin.blockHash },
    } as const;
    const { collection, runtime } = indexedVaults(fixture, head);
    if (collection.enumeration !== "complete") return failed;
    const atMs = head.timestamp * 1000;
    const logs = tradeLog.array().safeParse(await provider.getLogs({ fromBlock: head.number, toBlock: head.number }));
    if (!logs.success) return failed;
    const ledger = accountTrades(
      logs.data,
      new Set(factories.map((f) => f.address)),
      new Map([[head.number, atMs]]),
      atMs,
    );
    if (ledger.kind === "error") return failed;
    const marks = sampleMarks(collection).map((mark) => ({ mark, atMs }));
    const projected = applyBasketHistory(collection, ledger.value, marks);
    if (projected.kind === "error") return failed;
    const observed = projected.value;
    const vaults = [];
    for (const row of observed.rows) {
      const vault = snapshot(row, observed);
      if (vault.kind === "error") return vault;
      vaults.push(vault.value);
    }
    const abi = new Interface(INDEX_ERC20_ABI);
    const data = abi.encodeFunctionData("balanceOf", [state.funder]);
    const balance = await provider.call({ to: manifest.settlementToken, data, blockTag: head.number });
    const [raw]: unknown[] = abi.decodeFunctionResult("balanceOf", balance);
    if (typeof raw !== "bigint") return failed;
    const catalog = await captureCatalog(scope, runtime);
    if (catalog.kind === "error") return catalog;
    const clanker = await captureClanker(scope);
    if (clanker.kind === "error") return clanker;
    const last = await provider.getBlock("latest");
    if (head.number !== last?.number || head.hash !== last.hash || head.timestamp !== last.timestamp)
      return err({ code: "HEAD_CHANGED" });
    const { stockLoad, ...api } = catalog.value;
    const volume = observed.platformVolume24hUsdc;
    return parseReport({
      version: 1,
      source: "offline-fixture",
      metrics: { providerCalls, stockLoad },
      evidence: {
        scope,
        ...api,
        vaults,
        clanker: clanker.value,
        funderSettlementRaw: some(String(raw)),
        platformVolume24hUsdc: volume === undefined ? none() : some(volume),
      },
    });
  } catch {
    return err({ code: "CAPTURE_FAILED" });
  } finally {
    provider.destroy();
  }
}
