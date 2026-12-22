import { present } from "../../scripts/lib/values.cts";
import {
  recordValue,
  stringValue,
  addressValue,
} from "../helpers/assert-values.cts";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { Addressable, Block, Contract, JsonRpcProvider } from "ethers";
import { forkVenueAdapter, loadLiveLibrary } from "./cases/fixture.mts";
import { erc20, marketReference } from "./cases/market-reference.mts";
import pin from "../../contracts/config/base-fork.json" with { type: "json" };

// Seed the two distinct registered markets the wallet and trading cases target.
const origin = new URL(present(process.env.FRONTEND_URL));
const endpoint = new URL(present(process.env.RPC_URL));
for (const url of [origin, endpoint])
  assert.equal(url.href, "http://127.0.0.1:" + url.port + "/");
const output = process.argv[2];
// With an existing aged fixture, reuse its registered pair and renew only the history.
const refreshHistory = process.argv[4] === "--refresh-history";
assert(output, "Supply a new evidence path for the two confirmed markets");
const rpc = new JsonRpcProvider(endpoint.href, undefined, {
  pollingInterval: 200,
  cacheTimeout: -1,
  batchMaxCount: 5,
});
const lib = await loadLiveLibrary();
try {
  assert.equal((await rpc.getNetwork()).chainId, 31337n);
  assert.equal(
    (await rpc.send("anvil_nodeInfo", [])).forkConfig.forkBlockNumber,
    Number(process.env.QA_FORK_BLOCK_NUMBER || pin.blockNumber),
  );
  assert.equal((await rpc.getBlock(pin.blockNumber))!.hash, pin.blockHash);
  const restored = await rpc.getBlock("latest");
  const previous = await rpc.getBlock(restored!.number - 1);
  await rpc.send("evm_setNextBlockTimestamp", [
    Math.max(previous!.timestamp, restored!.timestamp) + 1,
  ]);
  await rpc.send("evm_mine", []);
  const config = await (await fetch(new URL("/api/config", origin))).json();
  assert(
    config.configured && new URL(config.localWalletRpc).href === endpoint.href,
  );
  const signer = await rpc.getSigner(2);
  const prior = process.argv[3]
    ? JSON.parse(await readFile(process.argv[3], "utf8"))
    : undefined;
  assert(
    !refreshHistory || prior?.clanker?.tradedToken,
    "Supply a seeded history file to refresh",
  );
  const results = refreshHistory ? { clanker: structuredClone(prior.clanker) } : {};
  await writeFile(output, "{}\n", { flag: "wx" });
  if (!refreshHistory) {
    const venue = "clanker";
    const manifest = config.deployments[venue];
    const backend = new lib.LiveBackend(
      manifest,
      rpc,
      () => Promise.resolve(signer),
      forkVenueAdapter(lib, venue, origin),
      Object.values(config.deployments),
    );
    const { form, funding } = lib.demoPortfolio(
      0,
      2,
      "ipfs://fusion-fork-fixture/{symbol}",
    );
    Object.assign(form, {
      name: "QA " + venue,
      symbol: "QACLANKER",
      creatorShares: "100000",
      picks: [
        { asset: "0xc6113b61cCf7184C44C12016E6739ac40f48CcCC", weight: "65" },
        { asset: "0x9Cb41FD9dC6891BAe8187029461bfAADF6CC0C69", weight: "35" },
      ],
    });
    if (prior) {
      form.name = "Quiet " + venue;
      form.symbol = "QUIETCLANK";
    }
    if (process.env.QA_SYMBOL_PREFIX)
      form.symbol =
        process.env.QA_SYMBOL_PREFIX +
        (prior ? "Q" : "T") +
        "C";
    let review = await lib.prepareOriginalLaunch(
      backend,
      addressValue(signer.address),
      form,
      funding,
    );
    assert.equal(
      review.plan.blockers.length,
      0,
      JSON.stringify(review.plan.blockers),
    );
    if (review.plan.simulation === "needs-approval")
      review = await lib.reprepareApprovedLaunch(backend, review);
    assert.equal(
      review.plan.simulation,
      "passed",
      JSON.stringify(review.plan.blockers),
    );
    const launch = await backend.executeLaunch(review.plan);
    await lib.verifyOriginalLaunch(backend, review.plan, launch);
    results[venue] = {
      factory: manifest.contracts.factory,
      creator: signer.address,
      hash: launch.hash,
      token: launch.createdToken,
      vault: launch.createdVault,
      block: launch.blockNumber,
      assets: review.draft.basket.assets,
    };
    console.log(venue, results[venue]);
    await writeFile(output, JSON.stringify(results, null, 2) + "\n");
  }
  if (prior) {
    const buyer = await rpc.getSigner(3);
    const pools = [];
    for (const [venue, market] of Object.entries(results)) {
      const manifest = config.deployments[venue];
      assert.equal(prior[venue].factory, manifest.contracts.factory);
      assert.equal(recordValue(market).factory, manifest.contracts.factory);
      recordValue(market).tradedToken = refreshHistory
        ? prior[venue].tradedToken
        : prior[venue].token;
      const backend = new lib.LiveBackend(
        manifest,
        rpc,
        () => Promise.resolve(buyer),
        lib.clankerVenue,
        Object.values(config.deployments),
      );
      // History fixtures deliberately exercise pool trading; registered-row Quick Buy issues backing now.
      const buy = async (token: string) => {
        const factory = new Contract(
          manifest.contracts.factory,
          ["function vaultOf(address) view returns(address)"],
          rpc,
        );
        const request = {
          kind: "poolBuy" as const,
          vault: await factory.vaultOf(token),
          amountIn: 1000000n,
          minOut: 1n,
        };
        let plan = await backend.quoteAction(
          addressValue(buyer.address),
          request,
          100,
        );
        if (plan.simulation === "needs-approval") {
          await backend.approve(plan);
          plan = await backend.quoteAction(
            addressValue(buyer.address),
            request,
            100,
          );
        }
        assert.equal(plan.simulation, "passed", JSON.stringify(plan.blockers));
        return backend.execute(plan);
      };
      const quote = new Contract(manifest.settlementToken, erc20, rpc);
      const reference = (head: Block | null, token: string | Addressable) =>
        marketReference(
          rpc,
          manifest,
          head,
          new Contract(token, erc20, rpc),
          quote,
        );
      // A new one-sided pool can start on a tick boundary with zero active liquidity.
      if (
        (
          await reference(
            await rpc.getBlock("latest"),
            stringValue(recordValue(market).token),
          )
        ).liquidity === 0n
      ) {
        recordValue(market).quietActivationHash = (
          await buy(stringValue(recordValue(market).token))
        ).hash;
      }
      pools.push({ market, buy, reference });
    }
    // Age launch and activation swaps out before creating the only in-window trades.
    const beforeHistory = await rpc.getBlock("latest");
    assert(beforeHistory?.hash);
    // The pinned fork can be much older than the runner. Age the quiet pool, then
    // keep the only in-window trade current when later cases align their clocks.
    const historyTimestamp = Math.max(beforeHistory.timestamp + 86401, Math.floor(Date.now() / 1000));
    await rpc.send("evm_setNextBlockTimestamp", [historyTimestamp]);
    await rpc.send("evm_mine", []);
    const historyStart = await rpc.getBlock("latest");
    assert(historyStart?.hash);
    assert.equal(historyStart.timestamp, historyTimestamp);
    assert(historyStart.timestamp - beforeHistory.timestamp > 86400);
    for (const { market, buy } of pools)
      recordValue(market).tradeHash = (
        await buy(stringValue(recordValue(market).tradedToken))
      ).hash;
    const head = await rpc.getBlock("latest");
    for (const { market, reference } of pools) {
      const [quiet, traded] = await Promise.all([
        reference(head, stringValue(recordValue(market).token)),
        reference(head, stringValue(recordValue(market).tradedToken)),
      ]);
      assert(
        quiet.liquidity > 0n && traded.liquidity > 0n,
        "M3 needs two active pools",
      );
      assert.equal(
        quiet.swaps.length,
        0,
        "Quiet pool must have no in-window swaps",
      );
      assert.equal(quiet.turnover, 0n);
      assert(
        traded.turnover > 0n &&
          traded.swaps.some(
            (swap) => swap.hash === recordValue(market).tradeHash,
          ),
        "Missing traded pool fill",
      );
      recordValue(market).history = {
        block: head!.number,
        blockHash: head!.hash,
        timestamp: head!.timestamp,
        cutoffTimestamp: traded.cutoffTimestamp,
        quietAgedThrough: { number: beforeHistory.number, hash: beforeHistory.hash, timestamp: beforeHistory.timestamp },
        quietLiquidity: quiet.liquidity.toString(),
        tradedLiquidity: traded.liquidity.toString(),
        quietTurnover: quiet.turnover.toString(),
        tradedTurnover: traded.turnover.toString(),
      };
    }
    await writeFile(output, JSON.stringify(results, null, 2) + "\n");
  }
} finally {
  rpc.destroy();
}
