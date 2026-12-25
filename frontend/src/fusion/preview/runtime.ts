import { ok, err } from "@fusion/catalog-contracts";
import { VoidSigner } from "ethers";
import type { Backend } from "../core";
import { indexLiveMarket, indexOriginalHost } from "../index/originalHost";
import { hostRead, hostSnapshot, validHostIdentity } from "../live/hostReads";
import type { LiveMarket, LiveSnapshot } from "../live/types";
import { loadActivityKeys } from "../live/activity";
import { asAddress } from "../live/units";
import type { WalletPort } from "../live/wallet";
import { PreviewIndexClient } from "./client";
import { PreviewMarket } from "./market";
import { previewSeed } from "./seed";

const PREVIEW_SCOPE = "preview";

/** Portfolio reads for the app shell and one opened market, from memory. */
function previewBackend(client: PreviewIndexClient, market: PreviewMarket): Backend {
  const { manifest } = client,
    factory = manifest.contracts.factory;
  const snapshot = async (markets: LiveMarket[], account?: string) => {
    const live: LiveSnapshot = {
      issuanceModel: "deposit",
      venue: "clanker",
      chainId: manifest.chainId,
      factory,
      block: market.block,
      quote: await client.token(manifest.settlementToken),
      markets,
      warnings: [],
      ...(account && {
        account: market.account,
        quoteBalance: market.usdc,
        nativeBalance: market.eth,
        activityKeys: await loadActivityKeys([client], market.account),
      }),
    };
    return hostSnapshot(live, PREVIEW_SCOPE, 0n);
  };
  const launched = (address: string) => market.vault(address)?.createdAt;
  const live = async (address: string, account?: string): Promise<LiveMarket> => ({
    ...indexLiveMarket(
      await client.market(asAddress(address), account ? market.account : undefined),
      1,
      launched(address),
    ),
    factory,
  });
  return {
    ...indexOriginalHost(client, PREVIEW_SCOPE),
    // Every transaction finishes within its click, so none is ever left to resume.
    resumeTransactions() {},
    loadShell: (account, signal) => hostRead(signal, async () => ok(await snapshot([], account))),
    loadTokenSnapshot: (identity, account, signal) =>
      hostRead(signal, async () =>
        validHostIdentity(identity, manifest.chainId) && market.vault(identity.address)
          ? ok(await snapshot([await live(identity.address, account)], account))
          : err({ code: "NOT_FOUND", message: "Token is not registered with this factory." }),
      ),
    async load(account, signal) {
      signal?.throwIfAborted();
      return snapshot(await Promise.all([...market.vaults.keys()].map((address) => live(address, account))), account);
    },
  };
}

/** A connected sample wallet. It holds no key: its signer cannot sign anything. */
function previewWallet(client: PreviewIndexClient, market: PreviewMarket): WalletPort {
  const { account } = market,
    done = async () => {};
  return {
    account,
    chainId: client.manifest.chainId,
    available: true,
    connected: true,
    wrongNetwork: false,
    accounts: [account],
    selectAccount: done,
    requestAccounts: done,
    connect: done,
    disconnect() {},
    switchChain: done,
    prepareQuickBuy: async () => ({ account, isCurrent: () => true }),
    signer: async () => new VoidSigner(account, client.provider),
  };
}

/** Everything the app needs, with no server, chain or wallet behind it. */
export function createPreview(now = Math.floor(Date.now() / 1000), stepMs?: number) {
  const market = new PreviewMarket(previewSeed(now)),
    client = new PreviewIndexClient(market, stepMs);
  return {
    market,
    client,
    backend: previewBackend(client, market),
    wallet: previewWallet(client, market),
    scope: PREVIEW_SCOPE,
  };
}
