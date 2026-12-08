export const wei = (value: number) => BigInt(Math.round(value * 1e6)) * 10n ** 12n;

export const demoAddr = (n: number, tail = "") =>
  `0x${n.toString(16).padStart(40 - tail.length, "0")}${tail}` as Address;

import {
  accumulationPlan,
  amountIn,
  BPS,
  DAY,
  FEED_SENTINEL,
  HOUR,
  isUsd,
  low,
  MIN_HOLD_LOW,
  mulDiv,
  nowSeconds,
  quoteMint,
  quotePool,
  quoteRedeem,
  retirementPlan,
  same,
  sleep,
  splitVaultRevenue,
  spotQ112,
  toNum,
  TWAP_MAX_WINDOW,
  TWAP_MIN_WINDOW,
  twapState,
  WAD,
  ZERO_ADDRESS,
  type Address,
  type AssetInfo,
  type Backend,
  type FactoryState,
  type Group,
  type IndexState,
  type Kind,
  type Observation,
  type Reserves,
  type RevenueCfg,
  type Snapshot,
  type Trade,
  type TransactionStep as TxButtonState,
  type UserState,
} from "./core";
import { mineSalt, predictToken } from "./demoIdentity";

export interface DemoChain {
  now: number;
  factory: FactoryState;
  assets: Record<string, AssetInfo>;
  indexes: IndexState[];
  users: Record<string, UserState>;
  allowances: Record<string, bigint>;
  nonce: number;
}

export const DEMO_ASSETS: Array<[string,string,Group,number,number,number,AssetInfo["issue"]?,string?]> = [
  [
    "asset01",
    "NVDA",
    "bluechip",
    80,
    2480000,
    0.011,
    undefined,
    "NVIDIA (demo)"
  ],
  [
    "asset02",
    "TSLA",
    "bluechip",
    89,
    2940000,
    0.006,
    undefined,
    "Tesla (demo)"
  ],
  [
    "asset03",
    "MSFT",
    "bluechip",
    98,
    2380000,
    -0.004,
    undefined,
    "Microsoft (demo)"
  ],
  [
    "asset04",
    "AAPL",
    "bluechip",
    107,
    1440000,
    0.018,
    undefined,
    "Apple (demo)"
  ],
  [
    "asset05",
    "AMD",
    "bluechip",
    116,
    600000,
    -0.012,
    undefined,
    "AMD (demo)"
  ],
  [
    "asset06",
    "COIN",
    "stock",
    125,
    216000,
    0.022,
    undefined,
    "Coinbase (demo)"
  ],
  [
    "asset07",
    "GOOGL",
    "stock",
    134,
    200000,
    0.014,
    undefined,
    "Alphabet (demo)"
  ],
  [
    "asset08",
    "AMZN",
    "stock",
    143,
    168000,
    0.005,
    undefined,
    "Amazon (demo)"
  ],
  [
    "asset09",
    "META",
    "graduate",
    152,
    189600,
    0.042,
    undefined,
    "Meta (demo)"
  ],
  [
    "asset10",
    "NFLX",
    "graduate",
    161,
    190000,
    0.021,
    undefined,
    "Netflix (demo)"
  ],
  [
    "asset11",
    "ADBE",
    "graduate",
    170,
    140000,
    0.009,
    undefined,
    "Adobe (demo)"
  ],
  [
    "asset12",
    "CRM",
    "graduate",
    179,
    113000,
    0.017,
    undefined,
    "Salesforce (demo)"
  ],
  [
    "asset13",
    "ORCL",
    "graduate",
    188,
    96000,
    -0.018,
    "transferTax",
    "Oracle (demo)"
  ],
  [
    "asset14",
    "INTC",
    "graduate",
    197,
    0,
    0.063,
    "unsupportedPair",
    "Intel (demo)"
  ],
  [
    "asset15",
    "QCOM",
    "graduate",
    206,
    0,
    -0.024,
    "unsupportedPair",
    "Qualcomm (demo)"
  ],
  [
    "asset16",
    "AVGO",
    "bluechip",
    215,
    420000,
    0.013,
    undefined,
    "Broadcom (demo)"
  ],
  [
    "asset17",
    "PLTR",
    "bluechip",
    224,
    510000,
    -0.006,
    undefined,
    "Palantir (demo)"
  ],
  [
    "asset18",
    "NOW",
    "bluechip",
    233,
    88000,
    0.004,
    undefined,
    "ServiceNow (demo)"
  ],
  [
    "asset19",
    "SHOP",
    "bluechip",
    242,
    460000,
    0.021,
    undefined,
    "Shopify (demo)"
  ],
  [
    "asset20",
    "SPOT",
    "bluechip",
    251,
    300000,
    -0.009,
    undefined,
    "Spotify (demo)"
  ],
  [
    "asset21",
    "UBER",
    "bluechip",
    260,
    880000,
    0.031,
    undefined,
    "Uber (demo)"
  ],
  [
    "asset22",
    "Asample asset",
    "bluechip",
    269,
    330000,
    -0.014,
    undefined,
    "Travel company (demo)"
  ],
  [
    "asset23",
    "DASH",
    "bluechip",
    278,
    180000,
    0.008,
    undefined,
    "DoorDash (demo)"
  ],
  [
    "asset24",
    "XYZ",
    "bluechip",
    287,
    560000,
    0.017,
    undefined,
    "Block (demo)"
  ],
  [
    "asset25",
    "PYPL",
    "bluechip",
    296,
    410000,
    -0.003,
    undefined,
    "PayPal (demo)"
  ],
  [
    "asset26",
    "V",
    "bluechip",
    305,
    240000,
    0.026,
    undefined,
    "Visa (demo)"
  ],
  [
    "asset27",
    "MA",
    "bluechip",
    314,
    390000,
    0.044,
    undefined,
    "Mastercard (demo)"
  ],
  [
    "asset28",
    "BRKA",
    "bluechip",
    323,
    940000,
    0.019,
    undefined,
    "Berkshire (demo)"
  ],
  [
    "asset29",
    "JPM",
    "bluechip",
    332,
    120000,
    -0.011,
    undefined,
    "JPMorgan (demo)"
  ],
  [
    "asset30",
    "GS",
    "bluechip",
    341,
    350000,
    0.009,
    undefined,
    "Goldman Sachs (demo)"
  ],
  [
    "asset31",
    "MS",
    "bluechip",
    350,
    990000,
    0.012,
    undefined,
    "Morgan Stanley (demo)"
  ],
  [
    "asset32",
    "BLK",
    "bluechip",
    359,
    96000,
    0.057,
    undefined,
    "BlackRock (demo)"
  ],
  [
    "asset33",
    "COST",
    "bluechip",
    368,
    150000,
    -0.032,
    undefined,
    "Costco (demo)"
  ],
  [
    "asset34",
    "WMT",
    "bluechip",
    377,
    800000,
    0,
    undefined,
    "Walmart (demo)"
  ],
  [
    "asset35",
    "TGT",
    "bluechip",
    386,
    260000,
    0.012,
    undefined,
    "Target (demo)"
  ],
  [
    "asset36",
    "NKE",
    "bluechip",
    395,
    380000,
    -0.003,
    undefined,
    "Nike (demo)"
  ],
  [
    "asset37",
    "SBUX",
    "stock",
    404,
    120000,
    0.018,
    undefined,
    "Starbucks (demo)"
  ],
  [
    "asset38",
    "MCD",
    "stock",
    413,
    110000,
    0.036,
    undefined,
    "McDonalds (demo)"
  ],
  [
    "asset39",
    "KO",
    "stock",
    422,
    150000,
    0.006,
    undefined,
    "Coca Cola (demo)"
  ],
  [
    "asset40",
    "PEP",
    "stock",
    431,
    60000,
    -0.021,
    undefined,
    "PepsiCo (demo)"
  ],
  [
    "asset41",
    "DIS",
    "stock",
    440,
    140000,
    0.011,
    undefined,
    "Disney (demo)"
  ],
  [
    "asset42",
    "SONY",
    "stock",
    449,
    170000,
    0.004,
    undefined,
    "Sony (demo)"
  ],
  [
    "asset43",
    "NTDOY",
    "stock",
    458,
    90000,
    0.048,
    undefined,
    "Nintendo (demo)"
  ],
  [
    "asset44",
    "ASML",
    "stock",
    467,
    100000,
    0.027,
    undefined,
    "ASML (demo)"
  ],
  [
    "asset45",
    "TSM",
    "stock",
    476,
    70000,
    -0.008,
    undefined,
    "TSMC (demo)"
  ],
  [
    "asset46",
    "ARM",
    "stock",
    485,
    180000,
    0.003,
    undefined,
    "Arm (demo)"
  ],
  [
    "asset47",
    "CSCO",
    "stock",
    494,
    50000,
    0.061,
    undefined,
    "Cisco (demo)"
  ],
  [
    "asset48",
    "IBM",
    "stock",
    503,
    30000,
    -0.015,
    "transferTax",
    "IBM (demo)"
  ]
];

export const demoAssetAddress = (id: string) =>
  demoAddr(0x1000 + DEMO_ASSETS.findIndex((row) => row[0] === id));

export interface DemoIndexSpec {
  n: number;
  symbol: string;
  key: string;
  name?: string;
  kind: Kind;
  creator: Address;
  ageDays: number;
  nav: number;
  outstanding: number;
  parts: Array<[string, number]>;
  cfg: Partial<RevenueCfg>;
  acc: number;
  ret: number;
  pending: number;
  credit: number;
  undispatched: number;
  premium: number;
  poolShares: number;
  twap: "ready" | "stale" | "none";
  holders: number;
  revenue: number;
  change: number;
  volume: number;
  vaultGrowth: number;
}

export function buildDemoChain(): DemoChain {
  const now = nowSeconds();
  const usd = demoAddr(0x55d3);
  const maxSupply = wei(10_000_000);
  const assets: Record<string, AssetInfo> = {};
  for (const [
    id,
    symbol,
    group,
    price,
    depth,
    change,
    issue,
    name,
  ] of DEMO_ASSETS) {
    const address = demoAssetAddress(id);
    // Demo market caps: pool depth scaled per group, enough for a believable ranking.
    const marketCap =
      (depth || 20_000) *
      (group === "bluechip" ? 900 : group === "stock" ? 2_500 : 25);
    assets[low(address)] = {
      address,
      symbol,
      nameKey: name ? "" : `asset.${id}`,
      name,
      group,
      change,
      issue,
      marketCap,
      pool: depth > 0 ? { asset: wei(depth / price), quote: wei(depth) } : null,
    };
  }
  const fusion = demoAddr(0x1f1f, "1f1");
  const base: RevenueCfg = {
    buyTaxBps: 100,
    sellTaxBps: 200,
    dividendBps: 3000,
    liquidityBps: 1000,
    taxDuration: 30 * DAY,
    antiFarmerDuration: 0,
    dividendToken: ZERO_ADDRESS,
    minimumShareBalance: maxSupply / MIN_HOLD_LOW,
    accumulationBps: 3000,
    retirementBps: 2000,
    minStrategyQuote: wei(10),
  };
  const specs: DemoIndexSpec[] = [
    {
      n: 7,
      symbol: "GRAD7",
      key: "grad",
      kind: "community",
      creator: fusion,
      ageDays: 5,
      nav: 1.084,
      outstanding: 182_000,
      parts: [
        ["asset09", 0.28],
        ["asset10", 0.24],
        ["asset11", 0.2],
        ["asset12", 0.16],
        ["asset04", 0.12],
      ],
      cfg: {},
      acc: 420,
      ret: 280,
      pending: 36,
      credit: 70,
      undispatched: 54,
      premium: 0.012,
      poolShares: 20_000,
      twap: "ready",
      holders: 1240,
      revenue: 2_860,
      change: 0.086,
      volume: 184_000,
      vaultGrowth: 0.072,
    },
    {
      n: 11,
      symbol: "WHALE5",
      key: "whale",
      kind: "kol",
      creator: demoAddr(0xbeef, "a11"),
      ageDays: 12,
      nav: 1.512,
      outstanding: 96_000,
      parts: [
        ["asset11", 0.3],
        ["asset10", 0.25],
        ["asset09", 0.2],
        ["asset04", 0.15],
        ["asset05", 0.1],
      ],
      cfg: {
        buyTaxBps: 200,
        sellTaxBps: 300,
        dividendBps: 5000,
        liquidityBps: 0,
        accumulationBps: 0,
        retirementBps: 2000,
      },
      acc: 0,
      ret: 510,
      pending: 64,
      credit: 380,
      undispatched: 0,
      premium: 0.024,
      poolShares: 10_000,
      twap: "stale",
      holders: 860,
      revenue: 3_900,
      change: 0.034,
      volume: 96_500,
      vaultGrowth: 0.041,
    },
    {
      n: 12,
      symbol: "LEAD5",
      key: "leaders",
      kind: "theme",
      creator: fusion,
      ageDays: 31,
      nav: 0.996,
      outstanding: 410_000,
      parts: [
        ["asset01", 0.35],
        ["asset02", 0.25],
        ["asset03", 0.2],
        ["asset04", 0.12],
        ["asset05", 0.08],
      ],
      cfg: {
        buyTaxBps: 100,
        sellTaxBps: 100,
        dividendBps: 4000,
        accumulationBps: 4000,
        retirementBps: 0,
      },
      acc: 1_150,
      ret: 0,
      pending: 0,
      credit: 0,
      undispatched: 0,
      premium: -0.004,
      poolShares: 50_000,
      twap: "none",
      holders: 2110,
      revenue: 9_400,
      change: 0.006,
      volume: 61_200,
      vaultGrowth: 0.018,
    },
    {
      n: 13,
      symbol: "TECH3",
      key: "tech",
      kind: "stocks",
      creator: fusion,
      ageDays: 21,
      nav: 2.1,
      outstanding: 52_000,
      parts: [
        ["asset06", 0.4],
        ["asset07", 0.35],
        ["asset08", 0.25],
      ],
      cfg: {
        buyTaxBps: 100,
        sellTaxBps: 100,
        dividendBps: 0,
        liquidityBps: 2000,
        taxDuration: 90 * DAY,
        minimumShareBalance: 0n,
        accumulationBps: 6000,
        retirementBps: 0,
      },
      acc: 240,
      ret: 0,
      pending: 18,
      credit: 40,
      undispatched: 12,
      premium: 0.006,
      poolShares: 6_000,
      twap: "ready",
      holders: 640,
      revenue: 1_200,
      change: -0.012,
      volume: 22_800,
      vaultGrowth: 0.009,
    },
    {
      n: 14,
      symbol: "FROG",
      key: "frog",
      kind: "community",
      creator: demoAddr(0xf20, "f20"),
      ageDays: 2,
      nav: 1.21,
      outstanding: 64_000,
      parts: [
        ["asset10", 0.4],
        ["asset11", 0.35],
        ["asset12", 0.25],
      ],
      cfg: {
        buyTaxBps: 300,
        sellTaxBps: 300,
        dividendBps: 2000,
        liquidityBps: 1000,
        accumulationBps: 5000,
        retirementBps: 1000,
      },
      acc: 310,
      ret: 60,
      pending: 48,
      credit: 22,
      undispatched: 31,
      premium: 0.031,
      poolShares: 8_000,
      twap: "ready",
      holders: 412,
      revenue: 1_480,
      change: 0.214,
      volume: 141_000,
      vaultGrowth: 0.163,
    },
    {
      n: 15,
      symbol: "STACK",
      key: "stack",
      kind: "community",
      creator: demoAddr(0x5ac, "5ac"),
      ageDays: 46,
      nav: 1.37,
      outstanding: 220_000,
      parts: [
        ["asset02", 0.7],
        ["asset01", 0.3],
      ],
      cfg: {
        buyTaxBps: 100,
        sellTaxBps: 100,
        dividendBps: 0,
        liquidityBps: 1000,
        minimumShareBalance: 0n,
        accumulationBps: 7000,
        retirementBps: 0,
      },
      acc: 860,
      ret: 0,
      pending: 12,
      credit: 30,
      undispatched: 8,
      premium: -0.006,
      poolShares: 30_000,
      twap: "ready",
      holders: 1890,
      revenue: 6_300,
      change: -0.004,
      volume: 38_400,
      vaultGrowth: 0.027,
    },
    {
      n: 16,
      symbol: "GROW",
      key: "growth",
      kind: "community",
      creator: demoAddr(0xcace, "cac"),
      ageDays: 9,
      nav: 0.94,
      outstanding: 120_000,
      parts: [
        ["asset04", 0.6],
        ["asset05", 0.25],
        ["asset01", 0.15],
      ],
      cfg: {
        buyTaxBps: 200,
        sellTaxBps: 200,
        dividendBps: 3000,
        liquidityBps: 0,
        accumulationBps: 4000,
        retirementBps: 2000,
      },
      acc: 190,
      ret: 140,
      pending: 20,
      credit: 45,
      undispatched: 16,
      premium: -0.018,
      poolShares: 15_000,
      twap: "stale",
      holders: 730,
      revenue: 2_100,
      change: -0.047,
      volume: 54_900,
      vaultGrowth: -0.012,
    },
  ];
  // Long tail of community markets (demo only) so Discover has enough rows to page through.
  {
    let seed = 20_241;
    const r = () => (seed = (seed * 16_807) % 2_147_483_647) / 2_147_483_647;
    const pool = DEMO_ASSETS.filter((row) => !row[6] && row[4] > 0).map(
      (row) => row[0],
    );
    const names: string[] = [
      "Degen Basket",
      "Moon Vault",
      "Blue Stack",
      "Frog Treasury",
      "Ape Reserve",
      "Chad Index",
      "Pepe Pile",
      "Diamond Hands",
      "Laser Eyes",
      "Gas Money",
      "Momentum Fund",
      "Stonks Box",
      "Rocket Fuel",
      "Whale Food",
      "Cope Chest",
      "Moon Bag",
      "Ser Stack",
      "Based Bucket",
      "Gm Vault",
      "Doge Den",
      "Chart Wizard",
      "Up Only",
      "Floor Sweep",
      "Bag Holder",
      "Alpha Leak",
      "Mint Club",
      "Satoshi Jar",
      "Ngmi Hedge",
      "Fomo Fund",
      "Lambo Savings",
      "Cat Coin Club",
      "Bull Pen",
      "Bear Trap",
      "Shill Pot",
      "Hodl House",
      "Gigabrain",
      "Rekt Recovery",
      "Pump Room",
      "Candle Club",
      "Wen Moon",
    ];
    // 100 more placeholder markets built from word pairs.
    const first = [
      "Turbo",
      "Mega",
      "Based",
      "Lunar",
      "Hyper",
      "Night",
      "Neon",
      "Giga",
      "Retro",
      "Salty",
      "Sleepy",
      "Wild",
      "Cosmic",
      "Lucky",
      "Iron",
      "Golden",
      "Frozen",
      "Spicy",
      "Quiet",
      "Loud",
    ];
    const second = ["Vault", "Stack", "Pile", "Club", "Mix"];
    for (let k = 0;k < 100;k++)
      names.push(
        `${first[k % first.length]} ${second[Math.floor(k / first.length) % second.length]}`,
      );
    names.forEach((name, k) => {
      const n = 100 + k;
      const symbol =
        k < 40
          ? name
            .replace(/[^A-Za-z]/g, "")
            .toUpperCase()
            .slice(0, 4) + (k % 3 === 0 ? String(k % 10) : "")
          : name
            .split(" ")
            .map((w) => w.slice(0, 3))
            .join("")
            .toUpperCase()
            .slice(0, 5) + String(k % 7);
      const count = 2 + Math.floor(r() * 4);
      const picked = [...pool].sort(() => r() - 0.5).slice(0, count);
      const raw = picked.map(() => 0.2 + r());
      const sum = raw.reduce((s, x) => s + x, 0);
      const change = -0.1 + r() * 0.35;
      specs.push({
        n,
        symbol,
        key: "",
        name,
        kind: "community",
        creator: demoAddr(0xc000 + n, "c0"),
        ageDays: 1 + Math.floor(r() * 90),
        nav: 0.8 + r() * 1.2,
        outstanding: Math.round(20_000 + r() * 280_000),
        parts: picked.map((id, i) => [id, raw[i] / sum] as [string, number]),
        cfg: {},
        acc: Math.round(50 + r() * 750),
        ret: Math.round(r() * 300),
        pending: Math.round(r() * 50),
        credit: Math.round(r() * 100),
        undispatched: Math.round(r() * 40),
        premium: -0.02 + r() * 0.06,
        poolShares: Math.round(3_000 + r() * 27_000),
        twap: "ready",
        holders: Math.round(50 + r() * 2_400),
        revenue: Math.round(200 + r() * 7_800),
        change,
        volume: Math.round(5_000 + r() * 145_000),
        vaultGrowth: -0.03 + r() * 0.18,
      });
    });
  }
  const rng = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
  const demoSpark = (n: number, change: number) => {
    const r = rng(n * 7919);
    const walk = [0];
    for (let i = 1;i <= 24;i++) walk.push(walk[i - 1] + (r() - 0.5) * 0.06);
    return walk.map((w, i) =>
      Math.exp(w - (walk[24] * i) / 24 + (Math.log(1 + change) * i) / 24),
    );
  };
  const demoTape = (n: number, change: number, volume: number) => {
    const r = rng(n * 104729);
    const avg = Math.max(40, volume / 120);
    const buyOdds = 0.55 + Math.max(-0.2, Math.min(0.2, change));
    const trades: Trade[] = [];
    let at = now - Math.floor(r() * 90);
    for (let i = 0, count = 10 + Math.floor(r() * 8);i < count;i++) {
      const trader =
        `0x${Array.from({ length: 40 }, () => Math.floor(r() * 16).toString(16)).join("")}` as Address;
      trades.push({
        side: r() < buyOdds ? "buy" : "sell",
        trader,
        usd: wei(Math.round(avg * (0.2 + r() * r() * 4) * 100) / 100),
        at,
      });
      at -= 60 + Math.floor(r() * 25 * 60);
    }
    return trades;
  };
  const indexes = specs.map((spec): IndexState => {
    const cfg: RevenueCfg = { ...base, ...spec.cfg };
    const pendingSplit = splitVaultRevenue(cfg, wei(spec.pending));
    const strategy =
      spec.acc +
      spec.ret +
      (cfg.accumulationBps + cfg.retirementBps > 0
        ? toNum(pendingSplit.acc + pendingSplit.ret)
        : 0);
    const collateralUsd = Math.max(0, spec.nav * spec.outstanding - strategy);
    const sorted = [...spec.parts].sort((a, b) =>
      low(demoAssetAddress(a[0])) < low(demoAssetAddress(b[0])) ? -1 : 1,
    );
    const token = demoAddr(0x7000 + spec.n, "a55e");
    const observations: Record<string, Observation> = {};
    const stamp = (key: string, pool: Reserves) => {
      if (spec.twap === "none") return;
      const age = spec.twap === "ready" ? 20 * 60 : 5 * HOUR;
      observations[key] = {
        price: spotQ112(pool),
        priceTime: now - age,
        timestamp: now - age,
      };
    };
    const poolQuote = spec.poolShares * spec.nav * (1 + spec.premium);
    for (const [id] of sorted) {
      const pool = assets[low(demoAssetAddress(id))].pool;
      if (pool) stamp(low(demoAssetAddress(id)), pool);
    }
    stamp(low(token), { asset: wei(spec.poolShares), quote: wei(poolQuote) });
    return {
      token,
      vault: demoAddr(0x9000 + spec.n, "a017"),
      creator: spec.creator,
      name: spec.name ?? spec.symbol,
      symbol: spec.symbol,
      nameKey: spec.key ? `index.${spec.key}.name` : undefined,
      themeKey: spec.key ? `index.${spec.key}.theme` : undefined,
      kind: spec.kind,
      launchedAt: now - spec.ageDays * DAY,
      assets: sorted.map(([id]) => demoAssetAddress(id)),
      collateral: sorted.map(([id, w]) =>
        wei((collateralUsd * w) / DEMO_ASSETS.find((row) => row[0] === id)![3]),
      ),
      outstanding: wei(spec.outstanding),
      inventory: maxSupply - wei(spec.outstanding),
      maxSupply,
      cfg,
      creatorCredit: wei(spec.credit),
      accCash: wei(spec.acc),
      retCash: wei(spec.ret),
      pending: {
        creator: pendingSplit.creator,
        acc: pendingSplit.acc,
        ret: pendingSplit.ret,
      },
      lastAcc: now - 2 * HOUR,
      lastRet: now - 2 * HOUR,
      observations,
      pool: { share: wei(spec.poolShares), quote: wei(poolQuote) },
      closed: false,
      undispatched: wei(spec.undispatched),
      disclosure: demoDisclosure(cfg, spec.creator),
      holders: spec.holders,
      revenue: wei(spec.revenue),
      change: spec.change,
      volume: wei(spec.volume),
      vaultGrowth: spec.vaultGrowth,
      spark: demoSpark(spec.n, spec.change),
      tape: demoTape(spec.n, spec.change, spec.volume),
    };
  });
  return {
    now,
    assets,
    indexes,
    users: {},
    allowances: {},
    nonce: 0,
    factory: {
      usd,
      maxSupply,
      minimumLiquidity: WAD,
      identityReady: true,
      candidates: Object.values(assets).map((asset) => asset.address),
    },
  };
}

export function demoUser(chain: DemoChain, address: Address): UserState {
  const key = low(address);
  if (!chain.users[key]) {
    const s7 = chain.indexes.find((item) => item.symbol === "GRAD7");
    const whale = chain.indexes.find((item) => item.symbol === "WHALE5");
    const shares: Record<string, bigint> = {};
    const dividends: Record<string, bigint> = {};
    if (s7) {
      shares[low(s7.token)] = wei(120);
      dividends[low(s7.token)] = wei(3.82);
    }
    if (whale) {
      shares[low(whale.token)] = wei(300);
      dividends[low(whale.token)] = wei(9.4);
    }
    const t0 = nowSeconds();
    chain.users[key] = {
      address,
      usd: wei(10_000),
      shares,
      dividends,
      activity: [
        ...(whale
          ? [
            {
              kind: "mint" as const,
              token: whale.token,
              shares: wei(300),
              usd: wei(441.2),
              at: t0 - 9 * DAY,
            },
          ]
          : []),
        ...(s7
          ? [
            {
              kind: "buy" as const,
              token: s7.token,
              shares: wei(120),
              usd: wei(128.6),
              at: t0 - 4 * DAY,
            },
          ]
          : []),
        ...(s7
          ? [
            {
              kind: "claim" as const,
              token: s7.token,
              shares: 0n,
              usd: wei(1.06),
              at: t0 - 2 * DAY,
            },
          ]
          : []),
      ],
    };
  }
  return chain.users[key];
}

export function snapshotOf(chain: DemoChain, account?: Address): Snapshot {
  const user = account ? demoUser(chain, account) : null;
  return structuredClone({
    mode: "demo" as const,
    now: nowSeconds(),
    factory: chain.factory,
    assets: chain.assets,
    indexes: chain.indexes,
    user,
    dividendsLive: true,
    routerReady: true,
  });
}

export function demoFail(code: string): never {
  throw new Error(code);
}

export async function demoTx(onStep: (step: TxButtonState) => void, approve: boolean) {
  if (approve) {
    onStep("approving");
    await sleep(450);
    onStep("approval_confirming");
    await sleep(450);
  }
  onStep("simulating");
  await sleep(250);
  onStep("writing");
  await sleep(450);
  onStep("confirming");
  await sleep(550);
}

// The vault's description(), as the alpha contract composes it.
export function demoDisclosure(cfg: RevenueCfg, creator: Address) {
  return `Fusion demo portfolio. Buy/sell fee (bps): ${cfg.buyTaxBps}/${cfg.sellTaxBps}. Accumulation/retirement allocation (bps): ${cfg.accumulationBps}/${cfg.retirementBps}. Creator: ${creator}. All activity is simulated; these terms do not describe a deployed financial product.`;
}

// Tax from a pool trade is liquidated into the token's TaxProcessor at the pool price.
export function demoAccrueTax(index: IndexState, taxShares: bigint) {
  if (taxShares <= 0n || index.pool.share === 0n) return;
  index.undispatched =
    (index.undispatched ?? 0n) +
    mulDiv(taxShares, index.pool.quote, index.pool.share);
}

// TaxProcessor.dispatch(): pays the fee slots. VAULT gets USD, dividends go to eligible holders.
export function demoDispatch(chain: DemoChain, index: IndexState) {
  const value = index.undispatched ?? 0n;
  index.undispatched = 0n;
  if (value === 0n) return;
  const vaultPart =
    (value * BigInt(10_000 - index.cfg.dividendBps - index.cfg.liquidityBps)) /
    BPS;
  const split = splitVaultRevenue(index.cfg, vaultPart);
  index.pending = {
    creator: index.pending.creator + split.creator,
    acc: index.pending.acc + split.acc,
    ret: index.pending.ret + split.ret,
  };
  index.revenue = (index.revenue ?? 0n) + vaultPart;
  const dividendPart = (value * BigInt(index.cfg.dividendBps)) / BPS;
  for (const user of Object.values(chain.users)) {
    const held = user.shares[low(index.token)] ?? 0n;
    if (
      dividendPart === 0n ||
      held < index.cfg.minimumShareBalance ||
      held === 0n
    )
      continue;
    const portion = mulDiv(dividendPart, held, index.outstanding);
    const asShares = same(index.cfg.dividendToken, FEED_SENTINEL)
      ? mulDiv(portion, index.pool.share, index.pool.quote)
      : portion;
    user.dividends[low(index.token)] =
      (user.dividends[low(index.token)] ?? 0n) + asShares;
  }
}

export function demoSync(index: IndexState) {
  index.creatorCredit += index.pending.creator;
  index.accCash += index.pending.acc;
  index.retCash += index.pending.ret;
  index.pending = { creator: 0n, acc: 0n, ret: 0n };
}

export function createDemoBackend(
  chain: DemoChain,
  account: () => Address | undefined,
): Backend {
  const findIndex = (token: Address) =>
    chain.indexes.find((item) => same(item.token, token)) ??
    demoFail("err.unknownIndex");
  const me = () => {
    const address = account();
    if (!address) demoFail("err.connect");
    return demoUser(chain, address);
  };
  const needsApproval = (
    user: UserState,
    token: Address,
    spender: Address,
    amount: bigint,
  ) => {
    const key = `${low(user.address)}:${low(token)}:${low(spender)}`;
    const ok = (chain.allowances[key] ?? 0n) >= amount;
    chain.allowances[key] = 0n; // bounded approvals are consumed by the call
    return !ok;
  };
  const snap = () => snapshotOf(chain, account());
  return {
    mode: "demo",
    predictToken, mineSalt,
    uploadImage: demoImageUpload,
    load: async (address) => snapshotOf(chain, address),
    async mint(target, shares, maxUSD, onStep) {
      const user = me();
      const index = findIndex(target.token);
      if (user.usd < maxUSD) demoFail("err.balanceUsd");
      await demoTx(
        onStep,
        needsApproval(user, chain.factory.usd, index.vault, maxUSD),
      );
      demoSync(index);
      const q = quoteMint(snap(), index, shares);
      if (q.issue) demoFail(`err.${q.issue}`);
      if (q.usd > maxUSD) demoFail("err.slippage");
      q.legs.forEach((leg, i) => {
        const pool = chain.assets[low(leg.asset)]?.pool;
        if (pool && leg.usd !== null && !isUsd(snap(), leg.asset)) {
          pool.quote += leg.usd;
          pool.asset -= leg.amount;
        }
        index.collateral[i] += leg.amount;
      });
      index.accCash += q.acc;
      index.retCash += q.ret;
      index.outstanding += shares;
      index.inventory -= shares;
      user.usd -= q.usd;
      user.shares[low(index.token)] =
        (user.shares[low(index.token)] ?? 0n) + shares;
      user.activity.unshift({
        kind: "mint",
        token: index.token,
        shares,
        usd: q.usd,
        at: nowSeconds(),
      });
    },
    async redeem(target, shares, minUSD, onStep) {
      const user = me();
      const index = findIndex(target.token);
      if ((user.shares[low(index.token)] ?? 0n) < shares)
        demoFail("err.balanceShares");
      await demoTx(
        onStep,
        needsApproval(user, index.token, index.vault, shares),
      );
      demoSync(index);
      const q = quoteRedeem(snap(), index, shares);
      if (q.issue) demoFail(`err.${q.issue}`);
      if (q.usd < minUSD) demoFail("err.slippage");
      q.legs.forEach((leg, i) => {
        const pool = chain.assets[low(leg.asset)]?.pool;
        if (pool && leg.usd !== null && !isUsd(snap(), leg.asset)) {
          pool.asset += leg.amount;
          pool.quote -= leg.usd;
        }
        index.collateral[i] -= leg.amount;
      });
      index.accCash -= q.acc;
      index.retCash -= q.ret;
      index.outstanding -= shares;
      index.inventory += shares;
      user.usd += q.usd;
      user.shares[low(index.token)] -= shares;
      user.activity.unshift({
        kind: "redeem",
        token: index.token,
        shares,
        usd: q.usd,
        at: nowSeconds(),
      });
    },
    async poolTrade(target, side, amount, minOut, onStep) {
      const user = me();
      const index = findIndex(target.token);
      if (
        side === "buy"
          ? user.usd < amount
          : (user.shares[low(index.token)] ?? 0n) < amount
      )
        demoFail(side === "buy" ? "err.balanceUsd" : "err.balanceShares");
      await demoTx(onStep, true);
      const q = quotePool(snap(), index, side, amount);
      if (q.issue) demoFail(`err.${q.issue}`);
      if ((side === "buy" ? q.shares : q.usd) < minOut)
        demoFail("err.slippage");
      if (side === "buy") {
        index.pool.quote += amount;
        index.pool.share -= q.shares + q.tax;
        user.usd -= amount;
        user.shares[low(index.token)] =
          (user.shares[low(index.token)] ?? 0n) + q.shares;
      } else {
        index.pool.share += amount - q.tax;
        index.pool.quote -= q.usd;
        user.shares[low(index.token)] -= amount;
        user.usd += q.usd;
      }
      demoAccrueTax(index, q.tax);
      index.tape = [
        {
          side,
          trader: user.address,
          usd: side === "buy" ? amount : q.usd,
          at: nowSeconds(),
        },
        ...(index.tape ?? []),
      ].slice(0, 40);
      user.activity.unshift({
        kind: side,
        token: index.token,
        shares: q.shares,
        usd: q.usd,
        at: nowSeconds(),
      });
    },
    async claim(target, onStep) {
      const user = me();
      const index = findIndex(target.token);
      const amount = user.dividends[low(index.token)] ?? 0n;
      if (amount === 0n) demoFail("err.nothingToClaim");
      await demoTx(onStep, false);
      user.dividends[low(index.token)] = 0n;
      if (same(index.cfg.dividendToken, FEED_SENTINEL))
        user.shares[low(index.token)] =
          (user.shares[low(index.token)] ?? 0n) + amount;
      else user.usd += amount;
      user.activity.unshift({
        kind: "claim",
        token: index.token,
        shares: same(index.cfg.dividendToken, FEED_SENTINEL) ? amount : 0n,
        usd: same(index.cfg.dividendToken, FEED_SENTINEL) ? 0n : amount,
        at: nowSeconds(),
      });
    },
    async observe(target, asset, onStep) {
      me();
      const index = findIndex(target.token);
      const state = twapState(index, asset, nowSeconds());
      if (state === "wait") demoFail("err.twapWait");
      await demoTx(onStep, false);
      const t = nowSeconds();
      const pool = same(asset, index.token)
        ? { asset: index.pool.share, quote: index.pool.quote }
        : chain.assets[low(asset)]?.pool;
      if (!pool) demoFail("err.liquidity");
      const prev = index.observations[low(asset)];
      const fresh =
        prev &&
        prev.timestamp > 0 &&
        t - prev.timestamp >= TWAP_MIN_WINDOW &&
        t - prev.timestamp <= TWAP_MAX_WINDOW;
      index.observations[low(asset)] = {
        price: fresh ? spotQ112(pool) : 0n,
        priceTime: fresh ? t : 0,
        timestamp: t,
      };
    },
    async accumulate(target, scaleWad, onStep) {
      me();
      const index = findIndex(target.token);
      const plan = accumulationPlan(snap(), index);
      if (!plan.ready || scaleWad <= 0n) demoFail("err.notReady");
      await demoTx(onStep, false);
      demoSync(index);
      let used = 0n;
      index.assets.forEach((asset, i) => {
        const q = mulDiv(index.collateral[i], scaleWad, WAD);
        const pool = chain.assets[low(asset)]?.pool;
        const cost = isUsd(snap(), asset)
          ? q
          : pool
            ? (amountIn(q, pool.quote, pool.asset) ?? 0n)
            : 0n;
        if (pool && !isUsd(snap(), asset)) {
          pool.quote += cost;
          pool.asset -= q;
        }
        used += cost;
        index.collateral[i] += q;
      });
      if (used > index.accCash) demoFail("err.slippage");
      index.accCash -= used;
      index.lastAcc = nowSeconds();
    },
    async retire(target, budget, onStep) {
      me();
      const index = findIndex(target.token);
      const plan = retirementPlan(snap(), index);
      if (!plan.ready || budget <= 0n || budget > plan.budget)
        demoFail("err.notReady");
      await demoTx(onStep, false);
      demoSync(index);
      const q = quotePool(snap(), index, "buy", budget);
      index.pool.quote += budget;
      index.pool.share -= q.shares + q.tax;
      index.retCash -= budget;
      index.outstanding -= q.shares;
      index.inventory += q.shares;
      demoAccrueTax(index, q.tax);
      index.lastRet = nowSeconds();
    },
    async forward(target, onStep) {
      me();
      const index = findIndex(target.token);
      await demoTx(onStep, false);
      demoSync(index);
      index.creatorCredit = 0n;
    },
    async dispatch(target, onStep) {
      me();
      const index = findIndex(target.token);
      if (!index.undispatched) demoFail("err.nothingToDispatch");
      await demoTx(onStep, false);
      demoDispatch(chain, index);
    },
    async create(plan, form, salt, onStep) {
      const user = me();
      if (!plan.ok || !plan.cfg) demoFail("err.form");
      if (user.usd < plan.total) demoFail("err.balanceUsd");
      await demoTx(onStep, true);
      const s = snap();
      let spent = 0n;
      plan.sorted.forEach((asset, i) => {
        const pool = chain.assets[low(asset)]?.pool;
        if (isUsd(s, asset)) {
          spent += plan.amounts[i];
          return;
        }
        if (!pool) demoFail("err.liquidity");
        const cost = amountIn(plan.amounts[i], pool.quote, pool.asset);
        if (cost === null) demoFail("err.liquidity");
        pool.quote += cost;
        pool.asset -= plan.amounts[i];
        spent += cost;
      });
      if (spent > plan.maxUSD) demoFail("err.slippage");
      chain.nonce += 1;
      const token = predictToken(chain.factory, salt);
      chain.indexes.push({
        token,
        vault: demoAddr(0xa000 + chain.nonce, "a017"),
        creator: user.address,
        name: form.name.trim(),
        symbol: form.symbol.trim().toUpperCase(),
        kind: "community",
        launchedAt: nowSeconds(),
        assets: plan.sorted,
        collateral: [...plan.amounts],
        outstanding: plan.seedShares,
        inventory: chain.factory.maxSupply - plan.seedShares,
        maxSupply: chain.factory.maxSupply,
        cfg: plan.cfg,
        creatorCredit: 0n,
        accCash: 0n,
        retCash: 0n,
        pending: { creator: 0n, acc: 0n, ret: 0n },
        lastAcc: 0,
        lastRet: 0,
        observations: {},
        pool: { share: plan.poolShares, quote: plan.liquidity },
        closed: false,
        undispatched: 0n,
        disclosure: demoDisclosure(plan.cfg, user.address),
        holders: 1,
        revenue: 0n,
        change: 0,
      });
      user.usd -= spent + plan.liquidity;
      user.shares[low(token)] = plan.creatorShares;
      user.activity.unshift({
        kind: "create",
        token,
        shares: plan.creatorShares,
        usd: spent + plan.liquidity,
        at: nowSeconds(),
      });
      return token;
    },
  };
}

/** Store an image locally for the current demonstration; no upload service is called. */
export async function demoImageUpload(file: File): Promise<string> {
  return new Promise((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>resolve(String(reader.result));
    reader.onerror=()=>reject(new Error("Image could not be read"));
    reader.readAsDataURL(file);
  });
}
