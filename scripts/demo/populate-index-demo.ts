import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Contract, Interface, JsonRpcProvider, type JsonRpcSigner, formatUnits, parseUnits } from "ethers";
import { baseFork } from "../../packages/fusion-read/src/baseFork";
const fork = baseFork();
import stocks from "../../backend/src/catalog/cstockPools.json";
import { VAULT_FEE_DEFAULTS, vaultFeeInput, VAULT_FIRST_PURCHASE } from "../../frontend/src/fusion/index/vaultFees";
import { IndexClient } from "../../frontend/src/fusion/index/client";
import { parseIndexDeployment } from "../../frontend/src/fusion/index/types";
import {
  INDEX_ERC20_ABI,
  INDEX_FACTORY_ABI,
  INDEX_VAULT_ABI,
} from "../../frontend/src/fusion/index/abi";
import { demoPortfolio } from "../../frontend/src/fusion/live/demoPopulation";
import { demoIndexDeployment } from "../../frontend/src/fusion/live/demoConfiguration";
import { asAddress, hashValue } from "../../frontend/src/fusion/live/units";
import { createHash } from "node:crypto";
import { demoImageMetadata, loadDemoImages } from "./demo-images";

/** Anvil can forward an immediate receipt lookup for an unmined local hash
 * to the archive RPC. Wait for local automining before starting receipt checks.
 * The index client still checks the actual receipt and its canonical block. */
class PresetProvider extends JsonRpcProvider {
  private readonly submitted = new Map<string, number>();

  override async send(method: string, params: unknown[] | Record<string, unknown>): Promise<unknown> {
    if (method !== "eth_sendTransaction") return super.send(method, params);
    const before = await this.getBlockNumber();
    const hash: unknown = await super.send(method, params);
    // Let the transaction tracker journal the hash before waiting for a block.
    if (typeof hash === "string") this.submitted.set(hash, before);
    return hash;
  }

  override async getTransactionReceipt(hash: string) {
    const before = this.submitted.get(hash);
    if (before !== undefined) {
      const until = Date.now() + 180_000;
      while (await this.getBlockNumber() <= before) {
        if (Date.now() >= until) throw new Error(`Anvil has not mined ${hash}. Check the receipt before resuming.`);
        await sleep(250);
      }
      this.submitted.delete(hash);
    }
    return super.getTransactionReceipt(hash);
  }
}

/** Uses the same reviewed, simulated index client as the selected UI. */
export async function populateIndexDemo(
  config: Record<string, unknown>,
  origin: URL,
  rpcUrl: URL,
  options: { state: string; history: number; live: number; images?: string },
) {
  const artwork = options.images
    ? loadDemoImages(resolve(options.images))
    : undefined;
  const checkedImages = new Set<string>();
  const manifest = parseIndexDeployment(demoIndexDeployment(config));
  if (manifest.chainId !== 31337 || config.localWalletRpc !== rpcUrl.origin)
    throw new Error("Expected the configured local index fork.");
  const indexed = manifest.executionVersion === 5 || manifest.executionVersion === 6;
  const fees = manifest.executionVersion === 6 ? vaultFeeInput(VAULT_FEE_DEFAULTS, 6) : undefined;
  if (fees?.kind === "error") throw new Error(fees.error);
  const purchase = indexed ? VAULT_FIRST_PURCHASE : { budgetUsdc: "10", slippagePercent: "3" };
  function portfolio(index: number) {
    const slot = demoPortfolio(index, options.history, "");
    if (indexed) {
      slot.form.picks = slot.form.picks.map((pick, offset) => ({
        ...pick, asset: asAddress(stocks.pools[(index + offset) % stocks.pools.length].address),
      }));
    }
    return slot;
  }
  const dir = resolve(options.state);
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, "runner.lock");
  try {
    writeFileSync(lock, String(process.pid), { flag: "wx", flush: true });
  } catch (error: any) {
    if (error.code === "EEXIST")
      throw new Error(
        "Population runner is already active or its lock survived a forced stop: " +
          lock +
          ". Stop the runner before recovering its lock; see the root README.",
      );
    throw error;
  }
  const ForkProvider = indexed ? PresetProvider : JsonRpcProvider;
  const rpc = new ForkProvider(rpcUrl.href, undefined, {
    cacheTimeout: -1,
    pollingInterval: 100,
  });
  const app = new JsonRpcProvider(new URL("/api/rpc", origin).href, undefined, {
    cacheTimeout: -1,
  });
  const client = new IndexClient(manifest, rpc);
  const json = (v: unknown) =>
    JSON.stringify(v, (_, v) => (typeof v === "bigint" ? String(v) : v), 2);
  const read = (name: string): any => {
    try {
      return JSON.parse(readFileSync(join(dir, name), "utf8"));
    } catch (e: any) {
      if (e.code === "ENOENT") return;
      throw e;
    }
  };
  const save = (name: string, value: unknown) => {
    const file = join(dir, name),
      temporary = file + ".tmp";
    writeFileSync(temporary, json(value), { flush: true });
    renameSync(temporary, file);
  };
  const stop = new AbortController();
  const abort = () => stop.abort();
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);
  try {
    if (
      (await rpc.getBlock(fork.blockNumber))?.hash !== fork.blockHash ||
      (await rpc.getNetwork()).chainId !== 31337n
    )
      throw new Error("Wrong pinned local fork.");
    const creator = await rpc.getSigner(2),
      trader = await rpc.getSigner(3);
    const creatorAddress = asAddress(creator.address),
      traderAddress = asAddress(trader.address);
    const clockHead = await client.block(),
      clockPending = await rpc.getBlock("pending");
    if (!indexed && clockPending && clockPending.timestamp !== clockHead.timestamp) {
      await rpc.send("evm_setNextBlockTimestamp", [
        Math.max(clockHead.timestamp + 1, clockPending.timestamp),
      ]);
      await rpc.send("evm_mine", []);
    }
    const head = await client.block();
    if ((await app.getBlock(head.number))?.hash !== head.hash)
      throw new Error("App and wallet fork disagree.");
    await client.validate(head);
    const identity = hashValue({
      scenario: indexed ? "indexed-stocks-v1" : "deposit-index-v1",
      ...(indexed && { stocks: stocks.pools, purchase }),
      manifest,
      history: options.history,
      creatorAddress,
      traderAddress,
      ...(artwork && { imageCatalog: artwork.digest }),
    });
    if (indexed) {
      // Salts are random. Losing a journal file must never silently mint a second copy.
      const slots = Array.from({ length: options.history }, (_, i) =>
        read(portfolio(i).form.symbol + ".json"));
      if (slots.some(slot => !slot)) {
        const known = new Set(slots.map(slot => slot?.creation ?? slot?.creationHash));
        const factory = new Contract(manifest.contracts.factory, INDEX_FACTORY_ABI, rpc);
        const minted = await factory.queryFilter(factory.filters.PortfolioCreated(creatorAddress),
          manifest.deploymentBlock, head.number);
        if (minted.some(event => !known.has(event.transactionHash))) {
          throw new Error("The creator already has unjournaled launches. Restore the matching population journal.");
        }
      }
    }
    if (!read("run.json")) {
      // Check every constituent before advancing the local clock or sending transactions.
      const assets = new Set(
        Array.from(
          { length: indexed ? stocks.pools.length : 6 },
          (_, i) => portfolio(i).form.picks,
        )
          .flat()
          .map((p) => p.asset),
      );
      for (const asset of assets) await client.route(asAddress(asset), head);
      save("run.json", {
        identity,
        epoch: head.timestamp,
        block: head.number,
        hash: head.hash,
        manifest,
        creatorAddress,
        traderAddress,
      });
    }
    const run = read("run.json");
    if (
      run.identity !== identity ||
      (await rpc.getBlock(run.block))?.hash !== run.hash
    )
      throw new Error("Journal does not match this fork/scenario.");
    const usdc = new Contract(manifest.settlementToken, INDEX_ERC20_ABI, rpc);
    // Stock pools can reprice when an approval mines. Prepare the V6 review at the
    // funded block, with the same spender and exact USDC cap as the demo purchase.
    async function fundReview(wallet: JsonRpcSigner, spender: string, cap: bigint) {
      if (manifest.executionVersion !== 6) return;
      if (await usdc.allowance(wallet.address, spender) >= cap) return;
      const payment = new Contract(manifest.settlementToken, INDEX_ERC20_ABI, wallet);
      const transaction = await payment.approve(spender, cap);
      const receipt = await transaction.wait();
      if (receipt?.status !== 1 || await usdc.allowance(wallet.address, spender) !== cap)
        throw new Error("The demo wallet approval did not establish the purchase cap.");
    }
    let nextLive = 0;
    for (
      let i = 0;
      i < options.history + options.live && !stop.signal.aborted;
      i++
    ) {
      const slot = portfolio(i),
        symbol = slot.form.symbol,
        name = symbol + ".json";
      let journal = read(name);
      if (journal?.complete) {
        if ((await rpc.getBlock(journal.block))?.hash !== journal.blockHash)
          throw new Error("Completed receipt block changed: " + symbol);
        if (slot.phase.kind === "live")
          nextLive = Math.max(
            nextLive,
            (journal.completedWallTime ?? Date.now()) + 60000,
          );
        continue;
      }
      if (journal?.creationHash && !journal.creation) {
        const receipt = await rpc.getTransactionReceipt(journal.creationHash);
        if (receipt?.status === 1) {
          await client.market(journal.vault, creatorAddress);
          journal.creation = receipt.hash;
          journal.creatorSpent =
            BigInt(journal.creatorBefore) -
            (await usdc.balanceOf(creatorAddress, {
              blockTag: receipt.blockNumber,
            }));
          save(name, journal);
        }
      }
      if (journal?.depositHash && !journal.deposit) {
        const receipt = await rpc.getTransactionReceipt(journal.depositHash);
        if (receipt?.status === 1) {
          journal.deposit = receipt.hash;
          journal.depositBlock = receipt.blockNumber;
          save(name, journal);
        }
      }
      if (journal && !journal.creation)
        throw new Error(
          "Interrupted unconfirmed creation; inspect " +
            name +
            " before continuing.",
        );
      if (journal?.depositPending && !journal.deposit)
        throw new Error(
          "Interrupted unconfirmed deposit; inspect " +
            name +
            " before continuing.",
        );
      if (slot.phase.kind === "live") {
        try {
          await sleep(Math.max(0, nextLive - Date.now()), undefined, {
            signal: stop.signal,
          });
        } catch (error) {
          if (stop.signal.aborted) break;
          throw error;
        }
        nextLive = Date.now() + 60000;
      }
      if (stop.signal.aborted) break;
      const tip = await client.block(),
        pending = await rpc.getBlock("pending");
      if ((await app.getBlock(tip.number))?.hash !== tip.hash)
        throw new Error("App and wallet fork disagree.");
      const scheduled =
        !indexed && slot.phase.kind === "history"
          ? run.epoch + slot.phase.offsetSeconds
          : tip.timestamp;
      if (
        scheduled > tip.timestamp ||
        !pending ||
        pending.timestamp < tip.timestamp
      ) {
        await rpc.send("evm_setNextBlockTimestamp", [
          Math.max(scheduled, tip.timestamp + 1),
        ]);
        await rpc.send("evm_mine", []);
      }
      if (!journal) {
        const image = artwork?.images[i % artwork.images.length];
        if (image && !checkedImages.has(image.path)) {
          const response = await fetch(new URL(image.path, origin), {
            redirect: "error",
            signal: AbortSignal.timeout(15000),
          });
          const bytes = Buffer.from(await response.arrayBuffer());
          if (
            !response.ok ||
            createHash("sha256").update(bytes).digest("hex") !== image.sha256
          )
            throw new Error(
              `Frontend is not serving the catalog image for ${image.id}. Rebuild the app before minting.`,
            );
          checkedImages.add(image.path);
        }
        await fundReview(creator, manifest.contracts.factory, parseUnits(purchase.budgetUsdc, 6));
        const q = await client.prepareCreate(creatorAddress, {
          name: slot.form.name,
          symbol,
          description: "Local fork demo: " + slot.form.name,
          ...(image && {
            metadataURI: demoImageMetadata(slot.form.name, symbol, image),
          }),
          ...purchase,
          ...(fees && { fees: fees.value }),
          picks: slot.form.picks.map((p) => ({
            address: p.asset,
            weight: p.weight,
          })),
        });
        journal = {
          symbol,
          phase: slot.phase,
          vault: q.predictedVault,
          creatorBefore: await usdc.balanceOf(creatorAddress),
          traderBefore: await usdc.balanceOf(traderAddress),
          ...(image && {
            image: {
              id: image.id,
              rank: image.rank,
              path: image.path,
              sha256: image.sha256,
            },
          }),
        };
        save(name, journal);
        const receipt = await client.execute(
          q,
          creator,
          () => {},
          () => true,
          (event) => {
            if (event.kind === "swap" && event.hash) {
              journal.creationHash = event.hash;
              save(name, journal);
            }
          },
        );
        journal.creation = receipt.hash;
        journal.creatorSpent =
          journal.creatorBefore - (await usdc.balanceOf(creatorAddress));
        save(name, journal);
      }
      if (!journal.deposit) {
        await fundReview(trader, journal.vault, slot.buyUsdcRaw);
        const q = await client.prepareDeposit(
          traderAddress,
          journal.vault,
          formatUnits(slot.buyUsdcRaw, 6),
          purchase.slippagePercent,
        );
        journal.depositPending = true;
        save(name, journal);
        const receipt = await client.execute(
          q,
          trader,
          () => {},
          () => true,
          (event) => {
            if (event.kind === "swap" && event.hash) {
              journal.depositHash = event.hash;
              save(name, journal);
            }
          },
        );
        journal.deposit = receipt.hash;
        journal.depositBlock = receipt.blockNumber;
        save(name, journal);
      }
      const market = await client.market(journal.vault, traderAddress);
      const traderSpent =
        BigInt(journal.traderBefore) - (await usdc.balanceOf(traderAddress));
      const receipt = await rpc.getTransactionReceipt(journal.deposit),
        iface = new Interface(INDEX_VAULT_ABI);
      const event = receipt?.logs
        .filter((l) => l.address.toLowerCase() === journal.vault.toLowerCase())
        .map((l) => {
          try {
            return iface.parseLog(l);
          } catch {
            return null;
          }
        })
        .find(
          (e) =>
            e?.name === "Deposited" &&
            e.args.holder.toLowerCase() === traderAddress.toLowerCase(),
        );
      if (
        receipt?.status !== 1 ||
        !event ||
        event.args.shares !== market.userShares ||
        event.args.spentQuote !== traderSpent
      )
        throw new Error("Deposit receipt does not match the wallet deltas.");
      if (
        market.userShares <= 0n ||
        traderSpent <= 0n ||
        traderSpent > slot.buyUsdcRaw ||
        BigInt(journal.creatorSpent) > BigInt(purchase.budgetUsdc) * 1_000_000n
      )
        throw new Error("Deposit balance verification failed.");
      for (const h of market.holdings)
        if (
          (await new Contract(h.token.address, INDEX_ERC20_ABI, rpc).balanceOf(
            journal.vault,
          )) < h.amount
        )
          throw new Error("Collateral coverage failed.");
      Object.assign(journal, {
        complete: true,
        completedWallTime: Date.now(),
        traderSpent,
        traderShares: market.userShares,
        backingUsdc: market.backingUsdc,
        block: market.block.number,
        blockHash: market.block.hash,
        timestamp: market.block.timestamp,
      });
      save(name, journal);
      console.log(
        json({
          symbol,
          vault: journal.vault,
          creation: journal.creation,
          deposit: journal.deposit,
          traderSpent,
        }),
      );
    }
  } finally {
    process.off("SIGINT", abort);
    process.off("SIGTERM", abort);
    rpc.destroy();
    app.destroy();
    unlinkSync(lock);
  }
}
