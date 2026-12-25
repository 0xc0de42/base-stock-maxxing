import demoImages from "../../../config/demo-images.json";
import { buildDemoChain, DEMO_ASSETS, demoAddr, demoAssetAddress } from "../demo";
import messages from "../i18n.json";
import type { StrategyWeights } from "../index/types";
import { DEFAULT_VAULT_FEES } from "../index/feePolicy";
import type { Address } from "../live/types";
import { asAddress } from "../live/units";
import { WAD, type PreviewHolding, type PreviewSeed, type PreviewToken, type PreviewVault } from "./market";

export const PREVIEW_ACCOUNT = asAddress(demoAddr(0xacc7, "f00d"));
const DAY = 86_400;
/** Stock icons the app already bundles; the table shows its local copy of each address. */
const STOCK_ICONS: Record<string, string> = {
  AAPL: "873819f4b14efe44b94abecbc8e8864d2998163abd0ca55b449ee6eb07d0d94c.png",
  AMD: "15a01962474463e33042583faa6ddaa2ca493101d56d49337b8f7530ecf10a50.png",
  AMZN: "06d3c2cac2c89e3a8bc4b2fe40ff259f104b55244321dea400e44b22f215896b.png",
  GOOGL: "0e80e31df40f7c42b49a3c7f6d23c6351625d73f235aeb69006ddee9221702b0.png",
  META: "1cedbfb3caee9498470945ff5041715b8c90921d904b3567a43bc4df82069e66.png",
  MSFT: "e90930ade985016f48816c6bd9fd1e8274b28507f4833881b3a16c77c2a3e2e7.png",
  NVDA: "1fee9b7a44e800d438dd9d96c3283e05784c925c2c871a48ff735950740b551a.png",
  PLTR: "cb8ee560fcd2d52473592e8dbbe3ab4f3e75f4732405a1acbfff8dfc652dd602.png",
  TSLA: "a3b67028295d0e9fa3182c867b8a9afed5ebcbd8c012de3a46e160ae5e490980.png",
};
const CLANKER_SUPPLY = 1_000_000_000;
const PREVIEW_WEIGHTS: StrategyWeights = [7_000, 3_000, 0, 0, 0];
const { depositRate, withdrawalRate } = DEFAULT_VAULT_FEES;
const terms = { depositRate, withdrawalRate, weights: PREVIEW_WEIGHTS };

/** A repeatable number from 0 to 1, so every visit shows the same figures. */
function sample(seed: number): number {
  const x = Math.sin(seed * 12.9898) * 43758.5453;
  return x - Math.floor(x);
}
const usdcPrice = (dollars: number) => BigInt(Math.max(1, Math.round(dollars * 1e6)));

function stocks(now: number): PreviewToken[] {
  return DEMO_ASSETS.map(([id, symbol, , price, depth, change, , name], i) => ({
    address: asAddress(demoAssetAddress(id)),
    symbol,
    name: name ?? symbol,
    source: "stocks" as const,
    price: usdcPrice(price),
    supplyValueUsd: (depth || 20_000) * 900,
    volumeUsd: Math.round((depth || 20_000) * (0.2 + sample(i))),
    change24h: change * 100,
    creator: asAddress(demoAddr(0x5700)),
    createdAt: now - (30 + i) * DAY,
    ...(STOCK_ICONS[symbol] && { image: `https://metadata.coinbase.com/equity_icons/${STOCK_ICONS[symbol]}` }),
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
    const holdings = index.assets.map((asset, position): PreviewHolding => {
      const amount = index.collateral[position] ?? 0n;
      const token = swap ? memes[(i * 7 + position * 13) % memes.length] : undefined;
      return token
        ? { asset: token.address, amount: (amount * priceOf(asset)) / token.price }
        : { asset: asAddress(asset), amount };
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
