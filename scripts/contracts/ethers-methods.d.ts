import "ethers";
import type { AddressLike, ConstantContractMethod } from "ethers";
// Canonical getter signatures used by this repository's ERC20 and Fusion ABIs.
// Other dynamically selected ABI methods retain ethers' own dynamic boundary.
declare module "ethers" {
  interface Contract {
    balanceOf: ConstantContractMethod<
      [AddressLike] | [AddressLike, AddressLike],
      bigint
    >;
    allowance: ConstantContractMethod<[AddressLike, AddressLike], bigint>;
    totalSupply: ConstantContractMethod<[], bigint>;
    decimals: ConstantContractMethod<[], bigint>;
    symbol: ConstantContractMethod<[], string>;
    name: ConstantContractMethod<[], string>;
    outstandingSupply: ConstantContractMethod<[], bigint>;
    inventory: ConstantContractMethod<[], bigint>;
    collateralBalance: ConstantContractMethod<[AddressLike], bigint>;
    constituents: ConstantContractMethod<[], string[]>;
  }
}
