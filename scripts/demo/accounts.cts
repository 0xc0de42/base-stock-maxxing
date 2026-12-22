"use strict";
import { HDNodeWallet } from "ethers";
import fork from "../../contracts/config/base-fork.json";
import stable from "../../frontend/config/base-usdt-route.json";
// Intentionally public development credentials; never use on a real network.
export const mnemonic =
  "test test test test test test test test test test test junk";
export type AssetSymbol = "ETH" | "USDC" | "USDT" | "WETH";
export interface DemoAsset {
  readonly amount: string;
  readonly decimals: number;
  readonly address?: string;
}
export const assets = {
  ETH: { amount: "1000", decimals: 18 },
  USDC: { amount: "1000000", decimals: 6, address: fork.settlementToken },
  USDT: { amount: "1000000", decimals: 6, address: stable.usdt },
  WETH: {
    amount: "100",
    decimals: 18,
    address: "0x4200000000000000000000000000000000000006",
  },
} satisfies Record<AssetSymbol, DemoAsset>;
export interface DemoAccount {
  index: number;
  role: "deployer" | "creator" | "trader" | "interactive wallet";
  path: string;
  address: string;
  privateKey: string;
}
export function accounts(): DemoAccount[] {
  return Array.from({ length: 20 }, (_, index) => {
    const path = `m/44'/60'/0'/0/${index}`;
    const wallet = HDNodeWallet.fromPhrase(mnemonic, undefined, path);
    return {
      index,
      role:
        index === 0
          ? "deployer"
          : index === 2
            ? "creator"
            : index === 3
              ? "trader"
              : "interactive wallet",
      path,
      address: wallet.address,
      privateKey: wallet.privateKey,
    };
  });
}

/** Additional user wallets funded on fresh local preset creation. No private keys. */
export const additionalSeedWallets = [
  "0x75F3599f7ED686FE87C5E2e30C86d0578D2A7016",
  "0xB64c94312De7Ff21FBb7f323Bfc3d9f1A6A3f1cE",
  "0xe716a4894a5558140c3E3FdE2772AE71A69aAB9e",
  "0x0cdf9fa9934aC2F8615d2ccD2b65A9968a275C1b",
].map(address => ({ address, usdc: assets.USDC.amount, usdt: assets.USDT.amount, eth: "100", weth: "10" } as const));

/** Personal wallet allocation is a local DEV convenience, never a staging fixture. */
export function additionalWalletsFor(env: NodeJS.ProcessEnv = process.env) {
  return env.ENV === "DEV" ? additionalSeedWallets : [];
}
