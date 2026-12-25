import { Transaction } from "ethers";
import { err, none, ok, some, type Result } from "@fusion/catalog-contracts";
import { parseReads, type RpcRequest } from "../../../packages/fusion-read/src/readRpc";
import { z } from "zod";
import { ANVIL_CHAIN_ID } from "../config/constants";
import { tryDecode } from "../decode";

const signed = z.strictObject({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.int(), z.string()]),
  method: z.literal("eth_sendRawTransaction"),
  params: z.tuple([z.string().regex(/^0x(?:[a-fA-F0-9]{2})+$/)]),
});

// Writes are single requests. Reject the entire batch if any member is not a read.
export function gatewayCall(input: unknown, wallet: boolean): Result<RpcRequest, "INVALID_REQUEST"> {
  const write = wallet && signed.safeParse(input);
  if (!write || !write.success) return parseReads(input);
  const transaction = tryDecode(() => {
    const tx = Transaction.from(write.data.params[0]);
    return tx.chainId === BigInt(ANVIL_CHAIN_ID) && tx.isSigned() && tx.from ? some(tx) : none();
  });
  if (transaction.kind === "none") return err("INVALID_REQUEST");
  return ok({ body: JSON.stringify(write.data), ids: new Set([write.data.id]), batch: false });
}
