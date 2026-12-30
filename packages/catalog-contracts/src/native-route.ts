// Uniswap V4 represents native ETH with address(0). This is a currency
// sentinel only. ERC-20 identities and both route endpoints stay nonzero.
export const nativeCurrency = "0x0000000000000000000000000000000000000000";
export const nativeBridge = {
  currency0: nativeCurrency,
  currency1: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  fee: 500,
  tickSpacing: 10,
  hooks: "0x0000000000000000000000000000000000000000",
} as const;
const weth = "0x4200000000000000000000000000000000000006";
const v5Hook = "0x5e320ea6278107968c119942e57d876c5f922acc";

interface Key {
  currency0: string;
  currency1: string;
  fee: number;
  tickSpacing: number;
  hooks: string;
}

export function isNativeAssetKey(key: Key, token?: string): boolean {
  const asset = key.currency1.toLowerCase();
  return (
    key.currency0 === nativeCurrency &&
    asset !== nativeCurrency &&
    asset !== nativeBridge.currency1 &&
    asset !== weth &&
    (token === undefined || asset === token.toLowerCase()) &&
    key.fee === 0 &&
    key.tickSpacing === 200 &&
    key.hooks.toLowerCase() === v5Hook
  );
}

export function isNativeRoute(pools: readonly Key[], token?: string): boolean {
  const [first, last] = pools;
  return (
    pools.length === 2 &&
    first.currency0 === nativeCurrency &&
    first.currency1.toLowerCase() === nativeBridge.currency1 &&
    first.fee === nativeBridge.fee &&
    first.tickSpacing === nativeBridge.tickSpacing &&
    first.hooks === nativeBridge.hooks &&
    isNativeAssetKey(last, token)
  );
}

export function hasValidNativeCurrencies(pools: readonly Key[], token?: string): boolean {
  return pools.every((p) => p.currency0 !== nativeCurrency && p.currency1 !== nativeCurrency) ||
    isNativeRoute(pools, token);
}
