import { err, ok, type Result } from "@fusion/catalog-contracts";
import { keccak256, stringToHex, type Hash } from "viem";
import { z } from "zod";
import { blockHash, contractAddress, forkPin, jsonSetting, localSources } from "../src/sources.js";
import { parseReaderSettings, type ReaderSettings, type ReaderSettingsError } from "./settings.js";

// The launcher passes the approved deployment, never Ponder's environment or
// a database row. The public runtime digest and physical build are distinct.
const fields = {
  runtimeGeneration: z.string().regex(/^[0-9a-f]{64}$/),
  sources: localSources,
  multicallCodeHash: blockHash,
  settlementCodeHash: blockHash,
  preview: z.strictObject({ address: contractAddress, codeHash: blockHash }).optional(),
};
const manifest = z
  .discriminatedUnion("profile", [
    z.strictObject({ profile: z.literal("fixture"), instanceId: blockHash, ...fields }),
    z.strictObject({ profile: z.enum(["demo", "dev", "stage"]), pin: forkPin, ...fields }),
  ])
  .refine((input) => {
    if (input.profile === "fixture") return true;
    const [active] = input.sources;
    return (
      input.pin.blockNumber > 0 &&
      active?.issuanceModel === "clanker-vault" &&
      active.routePolicyVersion !== undefined &&
      input.sources.every(
        (source) =>
          source.deploymentBlock > input.pin.blockNumber &&
          source.settlementToken === "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
      )
    );
  });

export type Manifest = z.output<typeof manifest>;
export type ReaderConfig = ReaderSettings & { manifest: Manifest; manifestHash: Hash; instanceId: Hash };

type Approval = Pick<ReaderConfig, "manifest" | "manifestHash" | "instanceId">;
const invalid = err({ code: "INVALID_READER_SETTINGS", field: "CHAIN_READER_MANIFEST" } as const);

// Provisioning and the API launcher share the exact canonical form without
// requiring the reader's database credentials or node connection settings.
export function parseReaderManifest(input: unknown): Result<Approval, ReaderSettingsError> {
  const parsed = manifest.safeParse(input);
  if (!parsed.success) return invalid;
  const approved = parsed.data;
  return ok({
    manifest: approved,
    manifestHash: keccak256(stringToHex(JSON.stringify(approved))),
    instanceId: approved.profile === "fixture" ? approved.instanceId : approved.pin.instance,
  });
}

export function parseReaderConfig(input: unknown): Result<ReaderConfig, ReaderSettingsError> {
  if (!input || typeof input !== "object" || !("CHAIN_READER_MANIFEST" in input)) return invalid;
  const { CHAIN_READER_MANIFEST, ...environment } = input;
  const settings = parseReaderSettings(environment);
  if (settings.kind === "error") return settings;
  const parsed = jsonSetting.safeParse(CHAIN_READER_MANIFEST);
  if (!parsed.success) return invalid;
  const approval = parseReaderManifest(parsed.data);
  return approval.kind === "error" ? approval : ok({ ...settings.value, ...approval.value });
}
