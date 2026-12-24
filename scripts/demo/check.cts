import { baseFork } from "../../packages/fusion-read/src/baseFork";
import { present } from "../lib/values.cts";
("use strict");
import assert = require("node:assert/strict");
import fs = require("node:fs");
import { createHash } from "node:crypto";
import { parseIndexDeployment } from "../../packages/fusion-read/src/indexDeployment";
import { JsonRpcProvider, Contract, EventLog } from "ethers";
import path = require("node:path");
const root = present(process.env.DEMO_STATE_DIR);
import { additionalBalances, balances, canFundFirstPurchase, verifyFunding } from "./funding.cts";
import { indexedSlot, recovery, showcase } from "./showcase";
import { parallel } from "./seed/batches";
import { launchHoldings, verifyLaunch } from "./launch-evidence";
import type { Address } from "../../frontend/src/fusion/live/types";
import { integer, scenario } from "./settings.cts";
async function main() {
  const { history, live } = scenario();
  const response = await fetch(
    new URL("/api/config", process.env.FRONTEND_URL),
  );
  const config: unknown = await response.json();
  assert(response.ok && config && typeof config === "object" && "configured" in config &&
    config.configured === true && "manifest" in config && "localWalletRpc" in config,
    "Frontend must serve a configured index");
  const active = parseIndexDeployment(config.manifest);
  const indexed = process.env.DEMO_INDEXED_PRESET === "1";
  if (indexed) {
    const expected = parseIndexDeployment(JSON.parse(fs.readFileSync(path.join(root, "indexed.json"), "utf8")));
    assert((active.executionVersion === 5 || active.executionVersion === 6) && active.routePolicyVersion === 1 && active.preview);
    assert.deepEqual(active, expected, "App is serving the wrong deployment");
  } else {
    assert.equal(active.issuanceModel, "deposit");
  }
  const seed = JSON.parse(fs.readFileSync(path.join(root, "bootstrap.json"), "utf8"));
  const manifest = active.executionVersion === 5 && seed.factory !== active.contracts.factory
    ? active.previousIndexDeployment : active;
  assert(manifest && manifest.contracts.factory === seed.factory, "Missing preset factory");
  assert.equal(config.localWalletRpc, process.env.RPC_URL);
  const batchStallTime = integer(process.env.RPC_BATCH_STALL_MS, "RPC_BATCH_STALL_MS", 0, 120000);
  const provider = new JsonRpcProvider(process.env.RPC_URL, undefined, { batchStallTime });
  const app = new JsonRpcProvider(
    new URL("/api/rpc", process.env.FRONTEND_URL).href, undefined, { batchStallTime },
  );
  try {
    if (indexed) {
      const pin = baseFork();
      const [direct, proxied] = await Promise.all([provider.getBlock(pin.blockNumber), app.getBlock(pin.blockNumber)]);
      assert.equal(direct?.hash, pin.blockHash, "Wallet Base pin mismatch");
      assert.equal(proxied?.hash, pin.blockHash, "App Base pin mismatch");
      console.log("Verified shared Base snapshot", pin.blockNumber, pin.blockHash);
    }
    await verifyFunding(
      provider,
      JSON.parse(fs.readFileSync(path.join(root, "funding.json"), "utf8")),
    );
    const accounts = await balances(provider);
    const funded = accounts.filter(canFundFirstPurchase);
    assert(funded.length > 0, "No demo wallet has both launch USDC and gas");
    console.log(`Verified funding for ${accounts.length} wallets. ${funded.length} can fund a first purchase.`);
    const additionalWallets = await additionalBalances(provider);
    for (const wallet of additionalWallets) {
      const { USDC, USDT, ETH, WETH } = wallet.balances;
      console.log(`${wallet.address} · ${USDC} USDC, ${USDT} USDT, ${ETH} ETH, ${WETH} WETH · first purchase ${wallet.canFundFirstPurchase ? "ready" : "underfunded"}`);
    }
    fs.writeFileSync(
      path.join(root, "balances-current.json"),
      JSON.stringify(
        {
          capturedAt: new Date().toISOString(),
          accounts,
          additionalWallets,
        },
        null,
        2,
      ) + "\n",
    );
    const head = present(await provider.getBlock("latest"));
    assert.equal(
      present(await app.getBlock(head.number)).hash,
      present(head).hash,
      "App and wallet must share the fork",
    );
    const records = fs
      .readdirSync(path.join(root, "population"))
      .filter((name) => /^D[0-9A-Z]+\.json$/.test(name))
      .sort()
      .map((name) =>
        JSON.parse(
          fs.readFileSync(path.join(root, "population", name), "utf8"),
        ),
      );
    assert.equal(
      records.filter((record) => record.complete).length,
      history + live,
      "Population has not finished the selected scenario",
    );
    const factory = new Contract(
      manifest.contracts.factory,
      [
        "event PortfolioCreated(address indexed creator,address indexed vault,address indexed token,uint256 shares,uint256 spent)",
      ],
      provider,
    );
    const launches = await factory.queryFilter(
      factory.filters.PortfolioCreated(),
      manifest.deploymentBlock,
      present(head).number,
    );
    // A returning user may have launched more portfolios after setup.
    const created = new Map<string, string>();
    for (const event of launches) {
      assert(event instanceof EventLog);
      created.set(event.transactionHash, event.args.vault);
    }
    assert.equal(new Set(records.map(record => record.creation)).size, records.length,
      "Duplicate creation in population journal");
    const mixed = indexed && manifest.executionVersion === 6;
    const children = new Map<string, Address>();
    if (mixed) {
      const run = JSON.parse(fs.readFileSync(path.join(root, "population", "run.json"), "utf8"));
      assert.deepEqual(run.scenario, showcase, recovery);
      assert.equal(run.creatorAddress, seed.accounts[1]);
      assert.equal(run.traderAddress, seed.accounts[2]);
    }
    const width = integer(process.env.DEMO_RPC_READ_CONCURRENCY, "DEMO_RPC_READ_CONCURRENCY", 1, 16);
    const verify = async (index: number) => {
      const record = records[index];
      if (mixed) {
        const slot = indexedSlot(index, history, children);
        const address = await verifyLaunch(provider, manifest.contracts.factory, slot, record, seed.accounts[1], seed.accounts[2]);
        if (index < 2) children.set(slot.form.symbol, address);
        if (index < showcase.baskets.length) console.log(slot.form.name, address, launchHoldings(record, records.slice(0, 2)));
      }
      assert.equal(created.get(record.creation), record.vault, "Seed vault missing from factory history");
      assert.equal(
        present(await provider.getBlock(record.block)).hash,
        record.blockHash,
        `${record.symbol}: journal block must survive restart`,
      );
      for (const hash of [record.creation, record.deposit])
        assert.equal(
          (await provider.getTransactionReceipt(hash))?.status,
          1,
          "Missing successful receipt",
        );
      const vault = new Contract(
        record.vault,
        [
          "function totalSupply() view returns(uint256)",
          "function metadataURI() view returns(string)",
          "function allocator() view returns(address)",
        ],
        provider,
      );
      assert((await vault.totalSupply()) > 0n, "Vault must have issued shares");
      if (indexed && manifest.executionVersion === 6) {
        const allocator = new Contract(await vault.allocator(), [
          "function vault() view returns(address)", "function routeConfigHash() view returns(bytes32)",
          "function weights(uint256) view returns(uint16)",
        ], provider);
        const [owner, routeConfigHash, firstReserved, secondReserved] = await Promise.all([
          allocator.vault(), allocator.routeConfigHash(), allocator.weights(3), allocator.weights(4),
        ]);
        assert.equal(owner, record.vault, "V6 allocator belongs to another vault");
        assert.equal(routeConfigHash, manifest.routeConfigHash, "Mismatched V6 route configuration");
        assert(firstReserved === 0n && secondReserved === 0n, "Reserved V6 allocations must be zero");
      }
      if (process.env.DEMO_IMAGES !== "none") {
        assert(
          record.image,
          "New demo portfolios must record their image assignment",
        );
        const uri = await vault.metadataURI();
        assert(
          uri.startsWith("data:application/json,"),
          "Demo metadata must be stored in the minted vault",
        );
        const metadata = JSON.parse(
          decodeURIComponent(uri.slice("data:application/json,".length)),
        );
        assert.equal(metadata.image, record.image.path);
        const response = await fetch(
          new URL(metadata.image, process.env.FRONTEND_URL),
        );
        assert(response.ok, "Minted image must be served by the app");
        assert.equal(
          createHash("sha256")
            .update(Buffer.from(await response.arrayBuffer()))
            .digest("hex"),
          record.image.sha256,
        );
      }
    }
    const indices = records.map((_, i) => i);
    // The showcase parent needs the first two verified addresses.
    await parallel(indices.slice(0, 2), width, verify);
    await parallel(indices.slice(2), width, verify);
    const metadataFile = path.join(root, "metadata-check.json");
    if (fs.existsSync(metadataFile)) {
      const saved = JSON.parse(fs.readFileSync(metadataFile, "utf8"));
      const metadata = await fetch(saved.uri);
      assert(metadata.ok, "Stored identity metadata must survive restart");
      assert.deepEqual(await metadata.json(), saved.value);
    }
    console.log(
      `Verified ${records.length} populated portfolios, receipts, historical blocks and shared app/wallet head.`,
    );
  } finally {
    provider.destroy();
    app.destroy();
  }
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
