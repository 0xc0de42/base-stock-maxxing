import { localV3Markets, localV4Markets } from "../../packages/catalog-domain/src/local-clanker-markets";
import { encodeExecutionRoute } from "../../packages/fusion-read/src/executionRoutes";
import type { Address } from "../../packages/fusion-read/src/types";
import stocks from "../../backend/src/catalog/cstockPools.json";

// Pinned Base markets. No user-supplied paths or hook addresses enter the registry.
export const stockRegistry = stocks;
export const ax1 = "0x0947FB7076BFa307796F8fd533055f6016C6cccC";
export const weth = "0x4200000000000000000000000000000000000006";
export const v3Router = "0x2626664c2603336E57B271c5C0b26F421741e481";
export const v4Hook = "0xb429d62f8f3bFFb98CdB9569533eA23bF0Ba28CC";

export function legacyMarkets(usdc: Address) {
  return [
    ...localV3Markets.map(([label, asset]) => ({ label, asset,
      route: encodeExecutionRoute({ kind: "v3", tokens: [usdc, weth, asset], fees: [100, 10000] }) })),
    ...localV4Markets.map(([label, asset]) => ({ label, asset,
      route: encodeExecutionRoute({ kind: "v4", pools: [
        { currency0: weth, currency1: usdc, fee: 3000, tickSpacing: 60, hooks: "0x0000000000000000000000000000000000000000" },
        { currency0: asset, currency1: weth, fee: 0x800000, tickSpacing: 200, hooks: v4Hook },
      ] }) })),
  ];
}
