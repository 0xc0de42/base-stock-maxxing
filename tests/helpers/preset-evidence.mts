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
