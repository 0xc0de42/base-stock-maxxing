import type { LiveBackend } from "../../../frontend/src/fusion/live/backend.ts";
import type {
  Address,
  ActionRequest,
  Progress,
} from "../../../frontend/src/fusion/live/types.ts";
import assert from "node:assert/strict";
import { Contract } from "ethers";
// Explicit secondary trading for reward, liquidity and price-movement fixtures.
// Registered-row Quick Buy is deliberately not used to manufacture pool swaps.
export async function poolPurchase(
  backend: LiveBackend,
  {
    account,
    token,
    amountIn,
    slippageBps,
  }: {
    account: Address;
    token: Address;
    amountIn: bigint;
    slippageBps: number;
  },
  progress?: (event: Progress) => void,
) {
  const factory = new Contract(
    backend.manifest.contracts.factory,
    ["function vaultOf(address) view returns(address)"],
    backend.provider,
  );
  const shares = new Contract(
    token,
    ["function balanceOf(address) view returns(uint256)"],
    backend.provider,
  );
  const before = await shares.balanceOf(account);
  const request: ActionRequest = {
    kind: "poolBuy",
    vault: await factory.vaultOf(token),
    amountIn,
    minOut: 1n,
  };
  let plan = await backend.quoteAction(account, request, slippageBps);
  if (plan.simulation === "needs-approval") {
    await backend.approve(plan, progress);
    plan = await backend.quoteAction(account, request, slippageBps);
  }
  assert.equal(plan.simulation, "passed", JSON.stringify(plan.blockers));
  const receipt = await backend.execute(plan, progress);
  const received = (await shares.balanceOf(account)) - before;
  assert(received > 0n);
  return { ...receipt, received, block: receipt.blockNumber };
}
