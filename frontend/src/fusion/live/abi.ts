/** Exact ABIs exported from the delivered Solidity 0.8.39 artifacts. */
import Factory from "./abis/FusionFactory.json";
import Vault from "./abis/FusionVault.json";
import Executor from "./abis/FusionExecutor.json";
import Guard from "./abis/V3TwapGuard.json";
export const FACTORY_ABI = Factory;
export const VAULT_ABI = Vault;
export const EXECUTOR_ABI = Executor;
export const GUARD_ABI = Guard;
export const ERC20_ABI = [
  "function decimals() view returns(uint8)",
  "function name() view returns(string)",
  "function symbol() view returns(string)",
  "function balanceOf(address) view returns(uint256)",
  "function totalSupply() view returns(uint256)",
  "function allowance(address,address) view returns(uint256)",
  "function approve(address,uint256) returns(bool)",
] as const;
export const ADAPTER_ABI = [
  "function poolManager() view returns(address)",
  "function venue() view returns(bytes32)",
] as const;
export const INVENTORY_ABI = [
  "function manager() view returns(address)",
  "function balanceOf(address,address) view returns(uint256)",
] as const;
