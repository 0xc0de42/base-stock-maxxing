import assert from "node:assert/strict";
import {
  Contract,
  Interface,
  type ContractRunner,
  type BlockTag,
} from "ethers";
import abi from "../../../frontend/src/fusion/live/abis/FusionVault.json" with { type: "json" };
export const issuance = new Interface(abi);
export async function issuanceVault(
  manifest: { contracts: { factory: string } },
  rpc: ContractRunner,
  token: string,
) {
  const factory = new Contract(
    manifest.contracts.factory,
    ["function vaultOf(address) view returns(address)"],
    rpc,
  );
  const vault = new Contract(await factory.vaultOf(token), abi, rpc);
  assert.equal((await vault.token()).toLowerCase(), token.toLowerCase());
  return vault;
}
export async function issuanceState(
  vault: Contract,
  blockTag: BlockTag,
): Promise<IssuanceState> {
  const at = { blockTag };
  const assets: string[] = await vault.constituents(at);
  return {
    outstanding: await vault.outstandingSupply(at),
    inventory: await vault.inventory(at),
    backing: await Promise.all(
      assets.map((asset) => vault.collateralBalance(asset, at)),
    ),
  };
}
export interface IssuanceState {
  outstanding: bigint;
  inventory: bigint;
  backing: bigint[];
}
export function assertIssuance(
  before: IssuanceState,
  after: IssuanceState,
  quantity: bigint,
) {
  assert(quantity > 0n);
  assert.equal(after.outstanding - before.outstanding, quantity);
  assert.equal(before.inventory - after.inventory, quantity);
  before.backing.forEach((amount, i) => {
    assert(after.backing[i] >= amount);
    assert(
      after.backing[i] * before.outstanding >= amount * after.outstanding,
      "Issuance must preserve existing holders’ proportional backing",
    );
  });
}
