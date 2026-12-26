/** Write A3StockPools.sol from the reviewed pools. Run it after cstockPools.json changes, then export the contracts. */
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { getAddress } from "ethers";
import { stockRegistry } from "./vault-base-markets.cts";

const target = resolve(__dirname, "../../contracts/contracts/vault/A3StockPools.sol");

interface StockPool { symbol: string; address: string; pool: string }

/** Solidity needs its own checksum for address literals, so the library holds raw bytes. */
function literal(address: string) {
  return `address(bytes20(hex"${getAddress(address).slice(2).toLowerCase()}"))`;
}

export function stockPoolLibrary(pools: readonly StockPool[]) {
  if (new Set(pools.map(row => getAddress(row.address))).size !== pools.length) throw new Error("A stock has two pools.");
  const rows = pools.map(({ symbol, address, pool }) => {
    // The symbol lands in a Solidity comment, which must not be able to end its line.
    if (!/^[\w.]+$/.test(symbol)) throw new Error("Unexpected stock symbol.");
    return `        if (stock == ${literal(address)}) return ${literal(pool)}; // ${symbol}\n`;
  });
  return `// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

/// @dev Generated from backend/src/catalog/cstockPools.json by
/// scripts/contracts/export-stock-pools.cts. Do not edit. Identity only, not
/// a guarantee of current liquidity or transferable B20 balances.
library A3StockPools {
    function pool(address stock) internal pure returns (address) {
${rows.join("")}        return address(0);
    }
}
`;
}

if (require.main === module) {
  writeFileSync(target, stockPoolLibrary(stockRegistry.pools));
  console.log(`Wrote ${stockRegistry.pools.length} stock pools to A3StockPools.sol.`);
}
