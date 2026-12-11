import { getAddress, isHexString, ZeroAddress } from "ethers";
import { none, some, type Option } from "@fusion/catalog-contracts";
import { BASE_CLANKER_DEPLOYMENTS, type ClankerVersion } from "./clanker-deployments";

type Address = `0x${string}`;
export interface ProviderIdentity { address: Address; name: string | null; symbol: string | null }
export interface ClankerIdentity extends ProviderIdentity { factory: Address; version: ClankerVersion }
const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const label = (value: unknown, max: number): string | null => typeof value === "string" && value.length <= max ? value : null;
function address(value: unknown): Option<Address> {
  if (typeof value !== "string") return none();
  try {
    const decoded = getAddress(value);
    // ethers validates hexadecimal addresses; the prefix check narrows the template type.
    return decoded !== ZeroAddress && isAddressShape(decoded) ? some(decoded) : none();
  } catch { return none(); }
}
function isAddressShape(value: string): value is Address { return /^0x[0-9a-fA-F]{40}$/.test(value); }
export function decodeClankerIdentity(value: unknown): Option<ClankerIdentity> {
  const row = record(value), token = address(row?.contract_address), factory = address(row?.factory_address);
  if (!row || row.chain_id !== 8453 || token.kind === "none" || factory.kind === "none") return none();
  const deployment = BASE_CLANKER_DEPLOYMENTS.find(d => d.factory === factory.value && d.type === row.type);
  return deployment ? some({ address: token.value, factory: deployment.factory, version: deployment.version,
    name: label(row.name, 200), symbol: label(row.symbol, 80) }) : none();
}
export function decodeProviderIdentity(source: "clanker" | "bankr" | "stocks", value: unknown): Option<ProviderIdentity> {
  if (source === "clanker") return decodeClankerIdentity(value);
  const row = record(value), token = address(source === "bankr" ? row?.tokenAddress : row?.address);
  if (!row || token.kind === "none") return none();
  if (source === "bankr" ? row.chain !== "base" || row.provider !== "bankr_v4" || !isHexString(row.poolId, 32) : row.isStock !== true) return none();
  return some({ address: token.value, name: label(row.name, 200), symbol: label(row.symbol, 80) });
}
