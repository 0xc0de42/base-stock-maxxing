import { ok, type Result } from "@fusion/catalog-contracts";
import { checkAppBlock, type AppBlockError } from "./seed/app-block";
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Contract, Interface, JsonRpcProvider, type JsonRpcSigner, formatUnits, parseUnits } from "ethers";
import { z } from "zod";
import { baseFork } from "../../packages/fusion-read/src/baseFork";
const fork = baseFork();
import { VAULT_FEE_DEFAULTS, vaultFeeInput, VAULT_FIRST_PURCHASE } from "../../frontend/src/fusion/index/vaultFees";
import { IndexClient } from "../../frontend/src/fusion/index/client";
import { SeedClient, seedForkMetadata, seedWallet, verifySeedReceipt } from "./seed-client";
import { parseIndexDeployment, type IndexQuote } from "../../frontend/src/fusion/index/types";
import {
  INDEX_ERC20_ABI,
  INDEX_FACTORY_ABI,
  INDEX_VAULT_ABI,
} from "../../frontend/src/fusion/index/abi";
import { demoPortfolio } from "./portfolio";
import { demoIndexDeployment } from "../../frontend/src/fusion/live/demoConfiguration";
import { asAddress, hashValue } from "../../frontend/src/fusion/live/units";
import { createHash } from "node:crypto";
import { originalStocks } from "./original-stocks";
import { indexedSlot, showcase, recovery } from "./showcase";
import { previousShowcase, reviewShowcase, verifyPreviousPopulation } from "./showcase-journal";
import { verifyLaunch, launchReview } from "./launch-evidence";
import type { Address } from "../../frontend/src/fusion/live/types";
import { demoImageMetadata, loadDemoImages } from "./demo-images";

import { PresetProvider } from "./preset-provider";
import { parallel } from "./seed/batches";
import { checkSeedImages, seedOriginals } from "./seed/originals";
import type { Naming } from "./batch/naming";
import { namedSlot } from "./batch/slots";
import { describeRunLockError, holdRunLock } from "./run-lock";

async function submit(client: IndexClient, q: IndexQuote, signer: JsonRpcSigner, onHash: (hash: string) => void) {
  return client.execute({ q, signer, progress: () => {}, isCurrent: () => true, observe: event => {
    if (event.kind === "swap" && event.hash) onHash(event.hash);
  } });
}

export async function populateIndexDemo(
  config: Record<string, unknown>,
  origin: URL,
  rpcUrl: URL,
  options: { workflow: "seed" | "e2e"; state: string; history: number; live: number; images?: string; readConcurrency: number; batchStallMs: number;
    /** Release batch: tagged identities, and only launches after `since` belong to this journal. */
    batch?: { naming: Naming; since: number; walletRpc: string } },
): Promise<Result<void, AppBlockError>> {
  const artwork = options.images
    ? loadDemoImages(resolve(options.images))
    : undefined;
  const checkedImages = new Set<string>();
  const manifest = parseIndexDeployment(demoIndexDeployment(config));
  const expectedWallet = options.batch ? options.batch.walletRpc
    : process.env.APP_ENV === "dev" && origin.origin === "http://frontend:3000" ? "http://127.0.0.1:8546" : rpcUrl.origin;
  if (manifest.chainId !== 31337 || config.localWalletRpc !== expectedWallet)
    throw new Error("Expected the configured local index fork.");
  if (manifest.executionVersion !== 2 && manifest.executionVersion !== 5)
    throw new Error("Expected the plain vault or deposit preset.");
  const indexed = manifest.executionVersion === 5;
  const fees = indexed ? vaultFeeInput(VAULT_FEE_DEFAULTS) : undefined;
  if (fees?.kind === "error") throw new Error(fees.error);
  const purchase = indexed ? VAULT_FIRST_PURCHASE : { budgetUsdc: "10", slippagePercent: "3" };
  const mixed = indexed && manifest.routePolicyVersion !== undefined;
  const seed = options.workflow === "seed";
  const naming: Naming = options.batch?.naming ?? { kind: "fresh" };
  if (options.batch && !seed) throw new Error("Release batches use the direct vault population.");
  const journalSymbol = (i: number) => {
    const named = namedSlot(naming, i, demoPortfolio(i, options.history));
    if (named.kind === "error") throw new Error("Invalid batch slot " + i);
    return named.value.form.symbol;
  };
  if (seed && (!mixed || options.live !== 0))
    throw new Error("Direct population requires historical vault portfolios on the indexed fork.");
  console.log(seed ? "Direct vault contract population" : "End-to-end portfolio population");
  const children = new Map<string, Address>();
  function portfolio(index: number) {
    return indexed ? indexedSlot(index, options.history, mixed ? children : undefined)
      : demoPortfolio(index, options.history);
  }
  const dir = resolve(options.state);
  mkdirSync(dir, { recursive: true });
  const lockFile = join(dir, "runner.lock");
  const held = await holdRunLock(lockFile);
  if (held.kind === "error") throw new Error(describeRunLockError(lockFile, held.error));
  const lock = held.value;
  // A stopped seed run ends at once while it has nothing in flight. Its journal resumes it.
  const proceed = () => { if (seed) lock.signal.throwIfAborted(); };
  const ForkProvider = indexed ? PresetProvider : JsonRpcProvider;
  const rpc = new ForkProvider(rpcUrl.href, undefined, {
    cacheTimeout: -1,
    batchStallTime: options.batchStallMs,
    pollingInterval: 100,
    ...(seed && { staticNetwork: true }),
  });
  const app = new JsonRpcProvider(new URL("/api/rpc", origin).href, undefined, {
    cacheTimeout: -1,
    batchStallTime: options.batchStallMs,
  });
  if (seed && rpc instanceof PresetProvider) rpc.scheduleSeedReads(options.readConcurrency);
  const client = seed ? new SeedClient(manifest, rpc) : new IndexClient(manifest, rpc);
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
  try {
    if (
      (await rpc.getBlock(fork.blockNumber))?.hash !== fork.blockHash ||
      (await rpc.getNetwork()).chainId !== 31337n
    )
      throw new Error("Wrong pinned local fork.");
    const seedFork = seed ? seedForkMetadata(fork.blockNumber).parse(await rpc.send("anvil_metadata", [])) : undefined;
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
    const initialBlock = await checkAppBlock(app, head, lock.signal);
    if (initialBlock.kind === "error") return initialBlock;
    await client.validate(head);
    const identity = hashValue({
      scenario: mixed ? showcase : indexed ? "indexed-stocks-v1" : "deposit-index-v1",
      ...(mixed && fees && { fees: fees.value }),
      ...(indexed && { stocks: originalStocks, purchase }),
      manifest,
      history: options.history,
      creatorAddress,
      traderAddress,
      ...(artwork && { imageCatalog: artwork.digest }),
      ...(naming.kind === "release" && { batch: naming.tag.sha, since: options.batch?.since }),
    });
    const existing = read("run.json");
    if (mixed && !options.batch) {
      const bootstrap = z.object({ scenario: z.enum([showcase.version, previousShowcase]) })
        .optional().safeParse(read("../bootstrap.json"));
      if (!bootstrap.success) throw new Error(recovery);
      const version = bootstrap.data?.scenario ?? showcase.version;
      if (!existing && version === previousShowcase) throw new Error(recovery);
      if (existing) {
        const run = reviewShowcase(version, existing, {
          history: options.history, manifest, creatorAddress, traderAddress, imageCatalog: artwork?.digest,
        });
        if (run.kind === "error" || (await rpc.getBlock(run.value.block))?.hash !== run.value.hash) throw new Error(recovery);
        if (run.value.kind === "historical") {
          const status = await verifyPreviousPopulation(run.value, options.history, options.live, read,
            async (number, hash) => (await rpc.getBlock(number))?.hash === hash,
            (slot, saved) => verifyLaunch(rpc, manifest.contracts.factory, slot, saved, creatorAddress, traderAddress));
          if (status.kind === "error") throw new Error(status.error + ". " + recovery);
          return ok(undefined);
        }
      }
    }
    if (existing && (existing.identity !== identity || (mixed && fees &&
      (hashValue(existing.scenario ?? null) !== hashValue(showcase) ||
       hashValue(existing.fees ?? null) !== hashValue(fees.value))))) throw new Error(recovery);
    if (indexed) {
      // Salts are random. Losing a journal file must never silently mint a second copy.
      const slots = Array.from({ length: options.history }, (_, i) =>
        read(journalSymbol(i) + ".json"));
      if (seed) {
        // Count only outstanding purchases. Submitted hashes must be reconciled,
        // never funded a second time or silently replaced.
        const cap = parseUnits(purchase.budgetUsdc, 6);
        let creationBudget = 0n, depositBudget = 0n;
        for (const [i, slot] of slots.entries()) {
          if (!slot) creationBudget += cap;
          if (!slot?.deposit && !slot?.depositHash)
            depositBudget += demoPortfolio(i, options.history).buyUsdcRaw;
        }
        const checks = [() => checkSeedImages(artwork?.images ?? [], origin, options.history, options.readConcurrency)];
        if (client instanceof SeedClient && !existing) checks.push(() => client.warmStocks(head, options.readConcurrency));
        for (const [wallet, budget] of [[creatorAddress, creationBudget], [traderAddress, depositBudget]] as const) {
          if (!budget) continue;
          checks.push(async () => {
            const ready = await seedWallet(rpc, manifest.settlementToken, wallet, budget);
            if (ready.kind === "error") throw new Error("Seed funding check failed " + ready.error);
          });
        }
        await parallel(checks, options.readConcurrency, check => { proceed(); return check(); });
      }
      if (slots.some(slot => !slot)) {
        const known = new Set(slots.map(slot => slot?.creation ?? slot?.creationHash));
        const factory = new Contract(manifest.contracts.factory, INDEX_FACTORY_ABI, rpc);
        const minted = await factory.queryFilter(factory.filters.PortfolioCreated(creatorAddress),
          options.batch ? options.batch.since + 1 : manifest.deploymentBlock, head.number);
        if (minted.some(event => !known.has(event.transactionHash))) {
          throw new Error("The creator already has unjournaled launches. Restore the matching population journal.");
        }
      }
    }
    // Preflight each distinct route at a single head. Signed quotes still
    // revalidate the current state before each submission.
    async function checkRoutes(assets: Map<string, string>, block: typeof head) {
      const entries = [...assets];
      const review = async ([asset, example]: [string, string]) => {
        proceed();
        try {
          await client.route(asAddress(asset), block);
        } catch (cause) {
          throw new Error(`${example} blocked: asset ${asset} unavailable.`, { cause });
        }
      };
      if (seed) await parallel(entries, options.readConcurrency, review);
      else for (let i = 0; i < entries.length; i += options.readConcurrency)
        await Promise.all(entries.slice(i, i + options.readConcurrency).map(review));
      if (entries.length) await client.unchanged(block);
    }
    const routes = new Map<string, string>();
    if (!existing) {
      if (mixed) {
        for (const pool of originalStocks) routes.set(pool.address.toLowerCase(), pool.symbol);
      } else {
        for (let i = 0; i < (indexed ? originalStocks.length : 6); i++) {
          const form = portfolio(i).form;
          for (const pick of form.picks) routes.set(pick.asset.toLowerCase(), form.name);
        }
      }
    }
    if (mixed) {
      for (const index of [0, 1]) {
        const form = portfolio(index).form;
        for (const pick of form.picks) routes.set(pick.asset.toLowerCase(), form.name);
      }
    }
    await checkRoutes(routes, head);
    if (!existing) {
      save("run.json", {
        identity,
        ...(mixed && fees && { scenario: showcase, fees: fees.value, purchase }),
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
      throw new Error(recovery);
    if (client instanceof SeedClient) {
      if (!seedFork) throw new Error("Missing verified seed fork.");
      return await seedOriginals({ instance: seedFork.instanceId, client, creator, trader, app, read, save,
        count: options.history, width: options.readConcurrency, signal: lock.signal, images: artwork?.images ?? [], naming });
    }
    const usdc = new Contract(manifest.settlementToken, INDEX_ERC20_ABI, rpc);
    // Stock pools can reprice when an approval mines. Prepare the vault review at the
    // funded block, with the same spender and exact USDC cap as the demo purchase.
    async function fundReview(wallet: JsonRpcSigner, spender: string, cap: bigint) {
      if (!mixed) return;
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
      i < options.history + options.live && !lock.signal.aborted;
      i++
    ) {
      const slot = portfolio(i),
        symbol = slot.form.symbol,
        name = symbol + ".json";
      if (mixed && i === 2) {
        await checkRoutes(new Map(slot.form.picks.map(pick => [pick.asset, slot.form.name])), await client.block());
      }
      async function confirmChild() {
        if (mixed && i < 2) {
          const address = await verifyLaunch(rpc, manifest.contracts.factory, slot, read(name), creatorAddress, traderAddress);
          children.set(symbol, address);
        }
      }
      let journal = read(name);
      if (journal?.complete) {
        if ((await rpc.getBlock(journal.block))?.hash !== journal.blockHash)
          throw new Error("Completed receipt block changed: " + symbol);
        await confirmChild();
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
          if (journal.creationEvidence) await verifySeedReceipt(client, receipt, journal.creationEvidence);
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
          if (journal.depositEvidence) await verifySeedReceipt(client, receipt, journal.depositEvidence);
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
            signal: lock.signal,
          });
        } catch (error) {
          if (lock.signal.aborted) break;
          throw error;
        }
        nextLive = Date.now() + 60000;
      }
      if (lock.signal.aborted) break;
      const tip = await client.block(),
        pending = await rpc.getBlock("pending");
      const currentBlock = await checkAppBlock(app, tip, lock.signal);
      if (currentBlock.kind === "error") return currentBlock;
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
          ...(mixed && { name: slot.form.name, review: await launchReview(client, q) }),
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
        const receipt = await submit(client, q, creator, hash => {
          journal.creationHash = hash;
          save(name, journal);
        });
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
        const receipt = await submit(client, q, trader, hash => {
          journal.depositHash = hash;
          save(name, journal);
        });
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
      await confirmChild();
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
    return ok(undefined);
  } finally {
    rpc.destroy();
    app.destroy();
    await lock.release();
  }
}
