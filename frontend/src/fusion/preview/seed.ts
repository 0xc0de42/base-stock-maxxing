import demoImages from "../../../config/demo-images.json";
import { buildDemoChain, DEMO_ASSETS, demoAddr, demoAssetAddress } from "../demo";
import messages from "../i18n.json";
import { DEFAULT_VAULT_FEES } from "../index/feePolicy";
import type { Address } from "../live/types";
import { asAddress } from "../live/units";
import { WAD, type PreviewHolding, type PreviewSeed, type PreviewToken, type PreviewVault } from "./market";

const PREVIEW_ACCOUNT = asAddress(demoAddr(0xacc7, "f00d"));
const DAY = 86_400;
/** Sample stocks that exist on Base use their real contract, because the app finds its bundled icon by address. */
const LISTED_STOCKS: Record<string, string> = {
  AAPL: "0xb200000000000000000000C2e324d24d7eEcd1fb",
  AMD: "0xB2000000000000000000000d8Ce462E99ee7A47B",
  AMZN: "0xb200000000000000000000d9192b6B456483C2E8",
  GOOGL: "0xb2000000000000000000002D0BA3164cc74f58B7",
  META: "0xb2000000000000000000008bC8786B856E61707C",
  MSFT: "0xB200000000000000000000Ab99cFa739E253872B",
  NVDA: "0xb20000000000000000000078ee7ce2fE4908108C",
  PLTR: "0xb2000000000000000000007d16372840dF4dAbbe",
  TSLA: "0xb2000000000000000000001e800a7f5189430cD0",
};
const CLANKER_SUPPLY = 1_000_000_000;
const terms = DEFAULT_VAULT_FEES;

/** A repeatable number from 0 to 1, so every visit shows the same figures. */
function sample(seed: number): number {
  const x = Math.sin(seed * 12.9898) * 43758.5453;
  return x - Math.floor(x);
}
const usdcPrice = (dollars: number) => BigInt(Math.max(1, Math.round(dollars * 1e6)));

const sampleAddresses = new Map(
  DEMO_ASSETS.map(([id, symbol]) => [
    demoAssetAddress(id).toLowerCase(),
    asAddress(LISTED_STOCKS[symbol] ?? demoAssetAddress(id)),
  ]),
);
const sampleAddress = (demoAddress: string) => sampleAddresses.get(demoAddress.toLowerCase()) ?? asAddress(demoAddress);

function stocks(now: number): PreviewToken[] {
  return DEMO_ASSETS.map(([id, symbol, , price, depth, change, , name], i) => ({
    address: sampleAddress(demoAssetAddress(id)),
    symbol,
    name: name ?? symbol,
    source: "stocks" as const,
    price: usdcPrice(price),
    supplyValueUsd: (depth || 20_000) * 900,
    volumeUsd: Math.round((depth || 20_000) * (0.2 + sample(i))),
    change24h: change * 100,
    creator: asAddress(demoAddr(0x5700)),
    createdAt: now - (30 + i) * DAY,
    ...(LISTED_STOCKS[symbol] && { image: `https://api.coinbase.com/v1/tokenized-stocks/images/${symbol}c.png` }),
  }));
}
function clankerTokens(now: number): PreviewToken[] {
  return demoImages.images.map(({ rank, symbol, name, marketCapUsd, path }) => ({
    address: asAddress(demoAddr(0x20000 + rank * 257)),
    symbol: symbol.toUpperCase(),
    name,
    source: "clanker" as const,
    price: usdcPrice(marketCapUsd / CLANKER_SUPPLY),
    supplyValueUsd: marketCapUsd,
    image: path,
    volumeUsd: Math.round(marketCapUsd * (0.02 + 0.2 * sample(rank))),
    change24h: Math.round((sample(rank * 7) - 0.4) * 6_000) / 100,
    creator: asAddress(demoAddr(0xd000 + rank, "c1")),
    createdAt: now - Math.round((0.1 + sample(rank * 3) * 40) * DAY),
  }));
}

function vaults(now: number, tokens: readonly PreviewToken[]): PreviewVault[] {
  const copy: Record<string, string> = messages.en;
  const prices = new Map(tokens.map((token) => [token.address.toLowerCase(), token.price]));
  const memes = tokens.filter((token) => token.source === "clanker");
  const priceOf = (address: Address) => {
    const price = prices.get(address.toLowerCase());
    if (!price) throw new Error("A preview vault holds an unknown token.");
    return price;
  };
  return buildDemoChain(now).indexes.map((index, i) => {
    const address = asAddress(index.token);
    // Every third generated vault holds Clanker tokens of the same value, so both token types appear in baskets.
    const swap = index.nameKey === undefined && i % 3 === 0;
    const holdings = index.assets.map((demoAsset, position): PreviewHolding => {
      const asset = sampleAddress(demoAsset);
      const amount = index.collateral[position] ?? 0n;
      const token = swap ? memes[(i * 7 + position * 13) % memes.length] : undefined;
      return token ? { asset: token.address, amount: (amount * priceOf(asset)) / token.price } : { asset, amount };
    });
    return {
      address,
      name: (index.nameKey && copy[index.nameKey]) ?? index.name,
      symbol: index.symbol,
      metadataURI: "",
      creator: asAddress(index.creator),
      image: demoImages.images[(i * 5 + 3) % demoImages.images.length]?.path,
      createdAt: index.launchedAt,
      supply: index.outstanding,
      cash: index.accCash / 10n ** 12n,
      volume24h: (index.volume ?? 0n) / 10n ** 12n,
      holdings,
      ...terms,
    };
  });
}

/** Vaults that hold other vaults: each owns a tenth of its children's existing shares. */
function nestedVaults(now: number, base: readonly PreviewVault[]): PreviewVault[] {
  const child = (symbol: string) => {
    const found = base.find((vault) => vault.symbol === symbol);
    if (!found) throw new Error("A nested preview vault names a missing vault.");
    return found;
  };
  const blend = (n: number, symbol: string, name: string, days: number, children: string[]): PreviewVault => ({
    address: asAddress(demoAddr(0x7f00 + n, "a55e")),
    name,
    symbol,
    metadataURI: "",
    image: demoImages.images[n * 11]?.path,
    creator: asAddress(demoAddr(0xc0de + n)),
    createdAt: now - days * DAY,
    supply: 40_000n * WAD,
    cash: 0n,
    volume24h: usdcPrice(12_400 + n * 3_100),
    holdings: children.map((item) => ({ asset: child(item).address, amount: child(item).supply / 10n })),
    ...terms,
  });
  return [
    blend(1, "BLEND", "Blue chip blend", 2, ["LEAD5", "TECH3"]),
    blend(2, "CORE3", "Community core", 6, ["GRAD7", "WHALE5", "STACK"]),
  ];
}

/** One funded wallet and sample tokens for every launch tab. `now` only dates the samples. */
export function previewSeed(now: number): PreviewSeed {
  const tokens = [...stocks(now), ...clankerTokens(now)];
  const base = vaults(now, tokens);
  const owned = base.filter((vault) => vault.symbol === "GRAD7" || vault.symbol === "TECH3");
  return {
    now,
    account: PREVIEW_ACCOUNT,
    usdc: 10_000_000n * 10n ** 6n,
    eth: 1_000n * WAD,
    tokens,
    vaults: [...base, ...nestedVaults(now, base)],
    shares: owned.map((vault) => [vault.address, 500n * WAD]),
  };
}
