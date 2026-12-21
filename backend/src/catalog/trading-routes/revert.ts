import { isCallException, isHexString } from "ethers";
import { z } from "zod";

const rpcFailure = z.object({ error: z.object({ message: z.string(), code: z.number().optional() }) });

/** ethers wraps failed eth_call transports as CALL_EXCEPTION too. Only a
 * confirmed execution failure can establish an unsupported path or failed sale. */
export function contractReverted(error: unknown): boolean {
  if (!isCallException(error)) return false;
  if (error.revert || (isHexString(error.data) && error.data !== "0x")) return true;
  const rpc = rpcFailure.safeParse(error.info);
  if (rpc.success) {
    const { code, message } = rpc.data.error;
    if (code === 3 || /execution reverted|revert opcode/i.test(message)) return true;
    if (/timeout|timed out|upstream|transport|rate limit|connection|failed to get/i.test(message)) return false;
  }
  return error.data !== null && !/missing revert data/i.test(error.message);
}
