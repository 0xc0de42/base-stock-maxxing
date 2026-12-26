import { renameSync, writeFileSync } from "node:fs";
import { getAddress, isAddress, type JsonRpcProvider } from "ethers";
import { z } from "zod";
import { none, some, type Option } from "@fusion/catalog-contracts";

export const hash = z.string().regex(/^0x[0-9a-f]{64}$/);
export const address = z.string().refine(isAddress).transform((input): string => getAddress(input));

export const json = (value: unknown) => JSON.stringify(value, (_, v: unknown) =>
  typeof v === "bigint" ? v.toString() : v, 2);

export function save(path: string, value: unknown) {
  const temporary = path + "." + process.pid + ".tmp";
  writeFileSync(temporary, json(value) + "\n", { flush: true, mode: 0o600 });
  renameSync(temporary, path);
}

export async function instanceId(provider: JsonRpcProvider): Promise<Option<string>> {
  const metadata: unknown = await provider.send("anvil_metadata", []);
  const found = z.object({ instanceId: hash, chainId: z.literal(31337) }).safeParse(metadata);
  return found.success ? some(found.data.instanceId) : none();
}

const missingAnvilState = z.object({
  code: z.literal("CALL_EXCEPTION"), action: z.literal("call"), data: z.null(), reason: z.null(),
  info: z.object({ error: z.object({ code: z.literal(-32602), message: z.string() }) }),
});

/** Anvil retains canonical receipts longer than historical eth_call state. Only the exact
 * out-of-range response for a registration predating this run qualifies. */
export function prunedRegistration(error: unknown, registered: number, start: number, head: number): boolean {
  if (registered >= start || start > head) return false;
  const parsed = missingAnvilState.safeParse(error);
  return parsed.success && parsed.data.info.error.message ===
    `BlockOutOfRangeError: block height is ${head} but requested was ${registered}`;
}
