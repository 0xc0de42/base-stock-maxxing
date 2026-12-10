import { present } from "../lib/values.cts";
("use strict");
import assert = require("node:assert/strict");
import fs = require("node:fs");
import { createHash } from "node:crypto";
import { JsonRpcProvider, Contract } from "ethers";
import path = require("node:path");
const root = process.env.DEMO_STATE_DIR || "/demo";
import { balances, verifyFunding } from "./funding.cts";
import { scenario } from "./settings.cts";
async function main() {
  const { history, live } = scenario();
  const response = await fetch(
    new URL("/api/config", process.env.FRONTEND_URL),
  );
  const config = await response.json();
  assert(
    response.ok &&
      config.configured &&
      config.manifest.issuanceModel === "deposit",
    "Frontend must serve a configured index",
  );
  assert.equal(config.localWalletRpc, process.env.LOCAL_BASE_RPC_URL);
  const provider = new JsonRpcProvider(process.env.LOCAL_BASE_RPC_URL);
  const app = new JsonRpcProvider(
    new URL("/api/rpc", process.env.FRONTEND_URL).href,
  );
  try {
    await verifyFunding(
      provider,
      JSON.parse(fs.readFileSync(path.join(root, "funding.json"), "utf8")),
    );
    fs.writeFileSync(
      path.join(root, "balances-current.json"),
      JSON.stringify(
        {
          capturedAt: new Date().toISOString(),
          accounts: await balances(provider),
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
      config.manifest.contracts.factory,
      [
        "event PortfolioCreated(address indexed creator,address indexed vault,address indexed token,uint256 shares,uint256 spent)",
      ],
      provider,
    );
    const launches = await factory.queryFilter(
      factory.filters.PortfolioCreated(),
      config.manifest.deploymentBlock,
      present(head).number,
    );
    assert.equal(
      launches.length,
      records.length,
      "Factory history must match the journal with no duplicate launches",
    );
    for (const record of records) {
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
        ],
        provider,
      );
      assert((await vault.totalSupply()) > 0n, "Vault must have issued shares");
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
