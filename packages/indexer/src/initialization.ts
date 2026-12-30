import { none, some, type Option } from "@fusion/catalog-contracts";
import {
  decodeAbiParameters,
  hexToBytes,
  isAddressEqual,
  parseAbiParameters,
  slice,
  toFunctionSelector,
  type Address,
  type Hex,
} from "viem";
import type { Seed } from "./creation.js";

// Solidity strings need not be valid UTF-8. Comparing the raw bytes avoids a
// lossy replacement character or a database-invalid NUL hiding a launch.
export function label(bytes: Hex): Option<string> {
  try {
    const value = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(hexToBytes(bytes));
    return value.trim() && !value.includes("\0") ? some(value) : none();
  } catch {
    return none();
  }
}
const v5Selector = toFunctionSelector(
  "createPortfolio((string,string,string,bytes32,address[],uint256[],uint256,uint256,(uint32,uint32,uint16)))",
);
const v2Selector = toFunctionSelector(
  "createPortfolio((string,string,string,bytes32,address[],uint256[],(uint8,(address,address,uint24,int24,address)[],address[],uint24[])[],uint256,uint256))",
);
const v5 = parseAbiParameters(
  "(bytes name, bytes symbol, bytes uri, bytes32 salt, address[] assets, uint256[] amounts, uint256 maxQuote, uint256 deadline, (uint32,uint32,uint16) fees)",
);
const v2 = parseAbiParameters(
  "(bytes name, bytes symbol, bytes uri, bytes32 salt, address[] assets, uint256[] amounts, (uint8,(address,address,uint24,int24,address)[],address[],uint24[])[] routes, uint256 maxQuote, uint256 deadline)",
);
type InitialFields = {
  name: Hex;
  symbol: Hex;
  uri: Hex;
  assets: readonly Address[];
  fees: readonly [number, number, number] | null;
};

export function verifiedSalt(input: Hex, seed: Seed, fields: InitialFields): Option<Hex> {
  try {
    if (slice(input, 0, 4) !== (fields.fees ? v5Selector : v2Selector)) return none();
    const body = slice(input, 4);
    const [creation] = fields.fees ? decodeAbiParameters(v5, body) : decodeAbiParameters(v2, body);
    if (
      creation.name !== fields.name ||
      creation.symbol !== fields.symbol ||
      creation.uri !== fields.uri ||
      creation.maxQuote < seed.spent ||
      creation.amounts.length !== seed.amounts.length ||
      creation.amounts.some((value, i) => value !== seed.amounts[i]) ||
      creation.assets.length !== fields.assets.length ||
      creation.assets.some((value, i) => !isAddressEqual(value, fields.assets[i])) ||
      ("fees" in creation && creation.fees.some((value, i) => value !== fields.fees?.[i]))
    )
      return none();
    return some(creation.salt);
  } catch {
    return none();
  }
}
