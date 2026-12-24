import type { WalletRequest } from "../../helpers/browser-globals.js";
import { present } from "../../../scripts/lib/values.cts";
import { arrayValue, stringValue } from "../../helpers/assert-values.cts";
import assert from "node:assert/strict";
import { exactAmount } from "../../helpers/browser-amount.mts";
import path from "node:path";
import { expect } from "@playwright/test";
import {
  Addressable,
  BrowserProvider,
  Contract,
  Interface,
} from "ethers";
import factoryAbi from "../../../frontend/src/fusion/live/abis/FusionFactory.json" with { type: "json" };
import vaultAbi from "../../../frontend/src/fusion/live/abis/FusionVault.json" with { type: "json" };
import { installWallet } from "./browser-wallet.mts";
import { forkCase } from "./fixture.mts";
import { launchNestedFixture } from "./launch.mts";
import { erc20 } from "./market-reference.mts";
import {
  VenueContext,
  LaunchDraft,
} from "../../../frontend/src/fusion/live/types.ts";

const sharesAbi = new Interface([
  ...erc20,
  "function name() view returns(string)",
  "event Transfer(address indexed from,address indexed to,uint256 value)",
]);

await forkCase(
  "N1",
  "Launch child A, then launch parent B with an in-kind deposit of A shares.",
  "The reviewed A shares arrive in B, match its collateral accounting and appear in the parent detail view at the confirmed block.",
  async (qa) => {
    const { app, manifest, origin, result, dir } = qa;
    const factory = new Contract(manifest.contracts.factory, factoryAbi, app);
    const tab = await qa.page();
    const errors: unknown = [];
    tab.on("pageerror", (e) => arrayValue(errors).push(e.message));
    const browserProvider = new BrowserProvider(
      {
        request: (envelope) =>
          tab.evaluate(
            (e) => window.ethereum.request(e),
            envelope as WalletRequest,
          ),
      },
      undefined,
      { cacheTimeout: -1 },
    );
    const nativeVenue = present(qa.backend(2).venue);
    let wallet!: Awaited<ReturnType<typeof installWallet>>;
    const venue = {
      ...nativeVenue,
      async prepareLaunch(context: VenueContext, draft: LaunchDraft) {
        const plan = await nativeVenue!.prepareLaunch(context, draft);
        if (!wallet) {
          // The child prediction is available before its launch, so its approval
          // can use the same restricted wallet as both factory calls.
          wallet = await installWallet(tab, qa, 2, [
            factory.target,
            manifest.settlementToken,
            plan.predictedToken,
          ]);
          await tab.goto("about:blank");
        }
        return plan;
      },
    };
    const backend = new qa.lib.LiveBackend(
      manifest,
      qa.rpc,
      () => browserProvider.getSigner(wallet.account),
      venue,
      qa.deployments,
    );

    try {
      const { child, parent } = await launchNestedFixture({
        ...qa,
        backend: (i: number) => (i === 2 ? backend : qa.backend(i)),
      });
      assert(parent.launch.blockNumber > child.launch.blockNumber);
      const share = new Contract(
        present(child.launch.createdToken),
        sharesAbi,
        app,
      );
      const vault = new Contract(
        present(parent.launch.createdVault),
        vaultAbi,
        app,
      );
      const at = { blockTag: parent.launch.blockNumber };
      const before = { blockTag: parent.launch.blockNumber - 1 };
      const { draft } = parent.review;
      assert.equal(draft.mode, "inKind");
      assert.deepEqual(draft.basket.assets, [share.target]);
      const [expectedRaw] = draft.basket.amounts;
      assert(expectedRaw > 0n);
      const [
        assets,
        recordedRaw,
        actualRaw,
        creatorBefore,
        creatorAfter,
        vaultBefore,
        name,
        symbol,
        decimals,
        childRegistration,
        parentRegistration,
        receipt,
      ] = await Promise.all([
        vault.constituents(at),
        vault.collateralBalance(share.target, at),
        share.balanceOf(vault.target, at),
        share.balanceOf(wallet!.account, before),
        share.balanceOf(wallet!.account, at),
        share.balanceOf(vault.target, before),
        share.name(at),
        share.symbol(at),
        share.decimals(at),
        factory.vaultOf(share.target, at),
        factory.vaultOf(parent.launch.createdToken, at),
        app.getTransactionReceipt(parent.launch.hash),
      ]);
      assert.equal(childRegistration, child.launch.createdVault);
      assert.equal(parentRegistration, vault.target);
      assert.deepEqual([...assets], [share.target]);
      assert.equal(vaultBefore, 0n);
      assert.equal(recordedRaw, expectedRaw);
      assert.equal(actualRaw, expectedRaw);
      assert.equal(creatorBefore - creatorAfter, expectedRaw);
      assert.equal(receipt!.status, 1);
      const deposits = receipt!.logs
        .filter(
          (log: { address: string | Addressable; topics: readonly string[] }) =>
            log.address === share.target &&
            log.topics[0] === sharesAbi.getEvent("Transfer")!.topicHash,
        )
        .map(
          (log: { topics: ReadonlyArray<string>; data: string }) =>
            sharesAbi.parseLog(log)!.args,
        )
        .filter((event) => event.to === vault.target);
      assert.equal(deposits.length, 1);
      assert.deepEqual(
        [...deposits[0]],
        [wallet!.account, vault.target, expectedRaw],
      );

      const requests = wallet!.calls.filter(
        (entry: { method: string }) => entry.method === "eth_sendTransaction",
      );
      for (const request of requests) {
        const [tx, mined] = await Promise.all([
          app.getTransaction(present(request.hash)),
          app.getTransactionReceipt(present(request.hash)),
        ]);
        assert.equal(mined!.status, 1);
        assert.equal(request.nonce, tx!.nonce);
        assert.equal(request.account, tx!.from);
        assert.equal(BigInt(request.chainId), tx!.chainId);
        assert.equal(request.destination, tx!.to);
        assert.equal(request.calldata, tx!.data);
        Object.assign(request, {
          block: mined!.blockNumber,
          blockHash: mined!.blockHash,
          status: mined!.status,
        });
      }
      const launches = requests.filter((r) => r.destination === factory.target);
      assert.deepEqual(
        launches.map((tx) => tx.hash),
        [child.launch.hash, parent.launch.hash],
      );
      const [signedBasket] = factory.interface.decodeFunctionData(
        "createVaultInKind",
        present(launches[1].calldata),
      );
      assert.deepEqual([...signedBasket.assets], [share.target]);
      assert.deepEqual([...signedBasket.amounts], [expectedRaw]);
      Object.assign(result, {
        account: wallet!.account,
        chainId: manifest.chainId,
        walletRequests: requests,
        child: child.launch,
        parent: parent.launch,
        parentAssets: [...assets],
        reviewedAt: parent.review.plan.binding.block,
        position: {
          token: share.target,
          name,
          symbol,
          decimals,
          expectedRaw,
          recordedRaw,
          actualRaw,
          vaultBefore,
          creatorBefore,
          creatorAfter,
          transfer: [...deposits[0]],
        },
      });

      await tab.goto(origin.href, { waitUntil: "domcontentloaded" });
      await tab
        .locator("#markets")
        .getByRole("button", { name: "Open " + draft.symbol, exact: true })
        .click();
      await expect(
        tab.getByText(present(parent.launch.createdToken), { exact: true }),
      ).toBeVisible();
      const panel = tab.locator("section").filter({
        has: tab.getByRole("heading", { name: "The vault", exact: true }),
      });
      await expect(
        panel.getByText(stringValue(vault.target), { exact: true }),
      ).toBeVisible();
      const row = panel.getByRole("listitem");
      await expect(row).toHaveCount(1);
      await expect(row).toBeVisible();
      assert.equal((await row.innerText()).split("\n")[0].trim(), name);
      const quantity = await exactAmount(row.locator("p"), symbol, Number(decimals));
      const amount = quantity.text;
      assert.equal(quantity.raw, actualRaw);
      await expect(tab.locator("[data-snapshot-block]")).toHaveAttribute("data-snapshot-block", String(at.blockTag));
      await expect(tab.locator("[data-live-block]")).toHaveAttribute(
        "data-live-block",
        String(at.blockTag),
      );
      assert.equal((await app.getBlock(at.blockTag))!.hash, receipt!.blockHash);
      assert.deepEqual(errors, []);
      const evidenceDetail = (result.detail = {
        parentToken: parent.launch.createdToken,
        parentVault: vault.target,
        displayed: amount,
        block: at.blockTag,
        blockHash: receipt!.blockHash,
        row: await row.innerText(),
      });
      await panel.screenshot({ path: path.join(dir, "parent-position.png") });
    } catch (error) {
      result.browserText = (
        await tab
          .locator("body")
          .innerText({ timeout: 4000 })
          .catch(() => "")
      ).slice(-6000);
      result.browserErrors = errors;
      await tab
        .screenshot({ path: path.join(dir, "failure.png"), timeout: 5000 })
        .catch(() => {});
      throw error;
    } finally {
      browserProvider.destroy();
    }
  },
);
