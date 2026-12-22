import { observeAssetRows } from "../../helpers/asset-observation.mts";
import { getAddress } from "ethers";
import { present } from "../../../scripts/lib/values.cts";
import {
  recordValue,
  arrayValue,
  stringValue,
} from "../../helpers/assert-values.cts";
import { emptyCatalogPage } from "./catalog-fixture.cts";
import assert from "node:assert/strict";
import path from "node:path";
import { expect } from "@playwright/test";
import {
  Addressable,
  Contract,
  Interface,
  ZeroAddress,
  parseUnits,
} from "ethers";
import factoryAbi from "../../../frontend/src/fusion/live/abis/FusionFactory.json" with { type: "json" };
import vaultAbi from "../../../frontend/src/fusion/live/abis/FusionVault.json" with { type: "json" };
import { forkCase } from "./fixture.mts";
import { launchFixture } from "./launch.mts";
import { erc20 } from "./market-reference.mts";

const basket = [
  {
    token: "0xc6113b61cCf7184C44C12016E6739ac40f48CcCC",
    holder: "0xaa8d6f5A785304628bA68aA54A1941702665d58C",
  },
  {
    token: "0x4b6b5e2E19491C1C19c90EdFBb4A2fE397EEcccc",
    holder: "0xc4a2caA2a3364533aA3018eCd007518bc070aC63",
  },
];
const transfer = new Interface([
  "function transfer(address,uint256) returns(bool)",
]);
const factory = new Interface(factoryAbi);

await forkCase(
  "L1",
  "Launch a portfolio in kind with TEST and MIGRANT AID and a nonzero minimum creator allocation.",
  "One factory event matches the registry and pool, the two funded legs settle exactly, creator shares match the event and inventory plus outstanding equals fixed supply.",
  async (qa) => {
    const { rpc, app, manifest, result, origin, dir, page } = qa;
    const creator = (await qa.signer(2)).address;
    result.account = creator;
    result.chainId = manifest.chainId;
    const evidenceFunding = (result.funding = []);
    // These two funded holders are documented at the pin in MILESTONE-4-BASKET.md.
    for (const { token, holder } of basket) {
      const asset = new Contract(token, erc20, app);
      const decimals = await asset.decimals();
      const amount = parseUnits("50000", decimals);
      assert(
        (await asset.balanceOf(holder)) >= amount,
        `Fixture holder cannot fund ${token}`,
      );
      if ((await rpc.getBalance(holder)) < parseUnits("0.01", 18)) {
        await rpc.send("anvil_setBalance", [holder, "0x2386f26fc10000"]);
      }
      await rpc.send("anvil_impersonateAccount", [holder]);
      try {
        const hash = await rpc.send("eth_sendTransaction", [
          {
            from: holder,
            to: token,
            data: transfer.encodeFunctionData("transfer", [creator, amount]),
          },
        ]);
        const receipt = await rpc.waitForTransaction(hash, 1, 30000);
        assert.equal(receipt?.status, 1);
        arrayValue(evidenceFunding).push({
          token,
          holder,
          amount,
          decimals,
          hash,
          status: receipt.status,
          block: receipt.blockNumber,
        });
      } finally {
        await rpc.send("anvil_stopImpersonatingAccount", [holder]);
      }
    }

    const symbol = "QAINKIND";
    const { launch, review } = await launchFixture(qa, {
      form: {
        name: "QA In-Kind Pair",
        symbol,
        picks: basket.map(({ token }) => ({
          asset: getAddress(token),
          weight: "50",
        })),
      },
      funding: { mode: "inKind", minimumCreatorShares: "1" },
    });
    const { draft } = review;
    const receipt = await rpc.getTransactionReceipt(launch.hash);
    assert.equal(receipt!.status, 1);
    const at = { blockTag: receipt!.blockNumber };
    const before = { blockTag: receipt!.blockNumber - 1 };
    const registry = new Contract(manifest.contracts.factory, factoryAbi, app);
    const vault = new Contract(present(launch.createdVault), vaultAbi, app);
    const shares = new Contract(present(launch.createdToken), erc20, app);
    const pooled = receipt!.logs.filter(
      (log: { address: string | Addressable; topics: readonly string[] }) =>
        log.address === registry.target &&
        log.topics[0] === factory.getEvent("PortfolioLaunched")!.topicHash,
    );
    assert.equal(pooled.length, 1);
    const event = factory.parseLog(pooled[0])!.args;
    const tx = await rpc.getTransaction(launch.hash);
    assert.equal(tx!.to, registry.target);
    assert.equal(tx!.from, creator);
    const [signedBasket, config] = factory.decodeFunctionData(
      "createVaultInKind",
      tx!.data,
    );
    assert.deepEqual([...signedBasket.assets], draft.basket.assets);
    assert.deepEqual([...signedBasket.amounts], draft.basket.amounts);
    assert.equal(config.minCreatorShares, draft.minCreatorShares);
    const evidenceReview = (result.review = {
      mode: draft.mode,
      pricingBlock: review.block,
      approvedSimulation: review.plan.simulation,
      basket: draft.basket,
      minimumCreatorShares: draft.minCreatorShares,
      seedShares: draft.seedShares,
    });
    const [
      previousVault,
      registeredVault,
      isVault,
      token,
      actualAssets,
      pool,
      creatorShares,
      inventory,
      outstanding,
      maxSupply,
      totalSupply,
      shareDecimals,
    ] = await Promise.all([
      registry.vaultOf(shares.target, before),
      registry.vaultOf(shares.target, at),
      registry.isVault(vault.target, at),
      vault.token(at),
      vault.constituents(at),
      vault.pool(at),
      shares.balanceOf(creator, at),
      vault.inventory(at),
      vault.outstandingSupply(at),
      vault.maxSupply(at),
      shares.totalSupply(at),
      shares.decimals(at),
    ]);
    assert.equal(previousVault, ZeroAddress);
    assert.equal(registeredVault, vault.target);
    assert.equal(isVault, true);
    assert.equal(token, shares.target);
    assert.equal(event.creator, creator);
    assert.equal(event.vault, registeredVault);
    assert.equal(event.token, token);
    assert.deepEqual(
      [pool.currency0, pool.currency1].sort(),
      [token, manifest.settlementToken].sort(),
    );
    const poolKey = {
      currency0: pool.currency0,
      currency1: pool.currency1,
      fee: Number(pool.fee),
      tickSpacing: Number(pool.tickSpacing),
      hooks: pool.hooks,
    };
    assert.equal(qa.lib.poolIdOf(poolKey), event.poolId);
    assert.deepEqual([...actualAssets], draft.basket.assets);
    assert.equal(creatorShares, event.creatorShares);
    assert(
      creatorShares >= draft.minCreatorShares && draft.minCreatorShares > 0n,
    );
    assert.equal(event.outstandingSupply, outstanding);
    assert.equal(outstanding, draft.seedShares);
    assert.equal(inventory + outstanding, maxSupply);
    assert.equal(maxSupply, totalSupply);
    assert.equal(totalSupply, BigInt(manifest.maxSupply));

    const collateral = await Promise.all(
      draft.basket.assets.map(async (address, i) => {
        const asset = new Contract(address, erc20, app);
        const [
          symbol,
          decimals,
          recorded,
          actual,
          priorVault,
          priorCreator,
          afterCreator,
        ] = await Promise.all([
          asset.symbol(at),
          asset.decimals(at),
          vault.collateralBalance(address, at),
          asset.balanceOf(vault.target, at),
          asset.balanceOf(vault.target, before),
          asset.balanceOf(creator, before),
          asset.balanceOf(creator, at),
        ]);
        const reviewed = draft.basket.amounts[i];
        assert.equal(priorVault, 0n);
        assert(reviewed > 0n);
        assert.equal(priorCreator - afterCreator, reviewed);
        assert.equal(recorded, reviewed);
        assert.equal(actual, reviewed);
        return {
          address,
          symbol,
          decimals,
          reviewed,
          recorded,
          actual,
          priorVault,
          priorCreator,
          afterCreator,
        };
      }),
    );
    const evidenceActual = (result.actual = {
      hash: receipt!.hash,
      block: receipt!.blockNumber,
      blockHash: receipt!.blockHash,
      status: receipt!.status,
      beforeBlock: before.blockTag,
      previousVault,
      registeredVault,
      token,
      isVault,
      launchEventCount: pooled.length,
      logIndex: pooled[0].index,
      poolId: event.poolId,
      poolKey,
      collateral,
      creatorShares,
      eventCreatorShares: event.creatorShares,
      inventory,
      outstanding,
      maxSupply,
      totalSupply,
      shareDecimals,
    });
    const writes = [
      ...new Set(result.transactions.map((event) => recordValue(event).hash)),
    ];
    const evidenceTransactions = (result.transactions = await Promise.all(
      writes.map(async (hash) => {
        const [tx, mined] = await Promise.all([
          rpc.getTransaction(stringValue(hash)),
          rpc.getTransactionReceipt(stringValue(hash)),
        ]);
        assert.equal(mined!.status, 1);
        return {
          method: "eth_sendTransaction",
          action: tx!.to === registry.target ? "In-kind launch" : "Approval",
          hash,
          from: tx!.from,
          to: tx!.to,
          nonce: tx!.nonce,
          value: tx!.value,
          chainId: tx!.chainId,
          block: mined!.blockNumber,
          blockHash: mined!.blockHash,
          status: mined!.status,
          gasFeeWei: mined!.fee,
        };
      }),
    ));
    assert.equal(
      (await app.getBlock(receipt!.blockNumber))!.hash,
      receipt!.blockHash,
    );

    const tab = await page();
    const observedAssets = observeAssetRows(tab);
    await tab.route("**/api/assets?**", emptyCatalogPage);
    await tab.goto(origin.href, { waitUntil: "domcontentloaded" });
    const row = tab
      .locator("#markets")
      .getByText(symbol, { exact: true })
      .locator("xpath=ancestor::li");
    const visibleMarket = await observedAssets.market(row, stringValue(token), receipt!.blockNumber, rpc);
    assert.equal(visibleMarket.block.number, receipt!.blockNumber);
    const evidenceMarket = (result.market = {
      block: visibleMarket.block.number,
      text: await row.innerText(),
    });
    await row.screenshot({ path: path.join(dir, "market.png") });
  },
);
