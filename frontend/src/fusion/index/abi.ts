import { Interface } from "ethers";
import {
  FEE_VAULT_FACTORY_ABI,
  INDEX_FACTORY_ABI,
  STRATEGY_FACTORY_ABI,
} from "../../../../packages/fusion-read/src/indexAbi";

/** The factory of each execution version: its launch call, launch event and registry. */
export const FACTORY_INTERFACES = {
  2: new Interface(INDEX_FACTORY_ABI),
  5: new Interface(FEE_VAULT_FACTORY_ABI),
  6: new Interface(STRATEGY_FACTORY_ABI),
};
export {
  ROUTE_TUPLE,
  INDEX_FACTORY_ABI,
  INDEX_VAULT_ABI,
  INDEX_ERC20_ABI,
  FEE_VAULT_FACTORY_ABI,
  FEE_VAULT_ABI,
  STRATEGY_FACTORY_ABI,
  STRATEGY_VAULT_ABI,
  ALLOCATOR_ABI,
} from "../../../../packages/fusion-read/src/indexAbi";
