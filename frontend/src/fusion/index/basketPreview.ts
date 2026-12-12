import { Interface, ZeroAddress, isError, isHexString, keccak256, type JsonRpcProvider } from "ethers";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import type { Address } from "../live/types";
import { vaultGross } from "./feePolicy";

const preview = new Interface([
  "function simulate(bytes creation) returns(address target,bytes32 creationHash,uint256 spent,uint256 shares,uint256 deposited,uint256 received)",
  "error PurchaseFailed()", "error DepositFailed()", "error SaleFailed()",
]);
const errors = {
  UNAVAILABLE: "The basket simulation is unavailable. Retry before launching.",
  INVALID: "The simulation did not match the reviewed basket. Refresh the quote.",
  PURCHASE: "The complete basket purchase failed within the 5 USDC limit.",
  DEPOSIT: "A second holder could not buy shares in this basket.",
  SALE: "The second holder could not sell every basket asset back to USDC.",
  SLIPPAGE: "The combined trades leave too little room for the 1% slippage allowance.",
};
type PreviewFailure = { code: keyof typeof errors; message: string };
function failure(code: keyof typeof errors): Result<never, PreviewFailure> {
  return err({ code, message: errors[code] });
}

interface PreviewInput {
  address?: Address;
  factory: Address;
  creation: string;
  blockNumber: number;
  budget: bigint;
  rate: bigint;
  slippageBps: bigint;
}

/** One discarded EVM state covers the exact basket purchase, another holder's deposit and USDC exit. */
export async function previewBasket(provider: Pick<JsonRpcProvider, "call">, input: PreviewInput):
  Promise<Result<{ principal: bigint }, PreviewFailure>> {
  if (!input.address) return failure("UNAVAILABLE");
  const data = preview.encodeFunctionData("simulate", [input.creation]);
  let response: unknown;
  try {
    response = await provider.call({ from: ZeroAddress, to: input.address, data, blockTag: input.blockNumber });
  } catch (error) {
    if (isError(error, "CALL_EXCEPTION") && isHexString(error.data, 4)) {
      switch (preview.parseError(error.data)?.name) {
        case "PurchaseFailed": return failure("PURCHASE");
        case "DepositFailed": return failure("DEPOSIT");
        case "SaleFailed": return failure("SALE");
      }
    }
    return failure("UNAVAILABLE");
  }
  if (!isHexString(response, 6 * 32)) return failure("INVALID");
  try {
    const output = preview.decodeFunctionResult("simulate", response);
    const principal = output.shares / 10n ** 12n;
    if (output.target.toLowerCase() !== input.factory.toLowerCase() || output.creationHash !== keccak256(input.creation)
      || principal <= 0n || output.shares !== principal * 10n ** 12n
      || output.spent !== vaultGross(principal, input.rate) || output.spent > input.budget
      || output.deposited <= 0n || output.deposited > input.budget || output.received <= 0n) return failure("INVALID");
    if (output.spent * (10_000n + input.slippageBps) > input.budget * 10_000n) return failure("SLIPPAGE");
    return ok({ principal });
  } catch {
    return failure("INVALID");
  }
}
