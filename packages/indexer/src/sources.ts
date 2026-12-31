import { isAddress, isHash, zeroAddress, zeroHash, type Address, type Hash } from "viem";
import { z } from "zod";

export const contractAddress = z
  .string()
  .toLowerCase()
  .pipe(z.custom<Address>((value) => typeof value === "string" && isAddress(value) && value !== zeroAddress));
export const blockHash = z
  .string()
  .toLowerCase()
  .pipe(z.custom<Hash>((value) => typeof value === "string" && isHash(value) && value !== zeroHash));

export const forkPin = z.strictObject({
  blockNumber: z.int().nonnegative(),
  blockHash,
  instance: blockHash,
});

const executorDeployment = z.strictObject({
  deploymentBlock: z.int().positive(),
  anchorHash: blockHash,
  verifier: contractAddress,
});

// Accept the ordered, sanitized identities from depositFactories(), with the
// independent deployment anchor and approved runtime digests for each entry.
const deployment = z.strictObject({
  chainId: z.literal(31337),
  deploymentBlock: z.int().positive(),
  contracts: z.strictObject({ factory: contractAddress, implementation: contractAddress, executor: contractAddress }),
  settlementToken: contractAddress,
  anchorHash: blockHash,
  codeHashes: z.strictObject({ factory: blockHash, implementation: blockHash, executor: blockHash }),
});
const source = z.discriminatedUnion("issuanceModel", [
  deployment.extend({
    issuanceModel: z.literal("clanker-vault"),
    executionVersion: z.literal(5),
    routePolicyVersion: z.literal([1, 2]).optional(),
    executorDeployment: executorDeployment.optional(),
  }),
  deployment.extend({ issuanceModel: z.literal("deposit"), executionVersion: z.literal(2) }),
  deployment.extend({ issuanceModel: z.literal("native"), executionVersion: z.literal(2) }),
]);

export type LocalSource = z.output<typeof source>;
export type ForkPin = z.output<typeof forkPin>;
export type ExecutorSource = z.output<typeof executorDeployment> & {
  policy: 1 | 2;
  executor: Address;
  factory: Address;
  codeHash: Hash;
};

// Previous factories still account for their own vaults. Only the active
// indexed executor is a source of new registration evidence.
export function activeExecutor([active]: LocalSource[]): ExecutorSource | undefined {
  if (
    active?.issuanceModel !== "clanker-vault" ||
    !active.executorDeployment ||
    active.routePolicyVersion === undefined
  )
    return undefined;
  return {
    ...active.executorDeployment,
    policy: active.routePolicyVersion,
    executor: active.contracts.executor,
    factory: active.contracts.factory,
    codeHash: active.codeHashes.executor,
  };
}

export const localSources = z
  .array(source)
  .min(1)
  .max(9)
  .refine((entries) => {
    const [active] = entries;
    if (!active || active.issuanceModel !== "clanker-vault") return false;
    const factories = new Set<Address>();
    const counts = { "clanker-vault": 0, deposit: 0, native: 0 };
    for (const item of entries) {
      const { factory, implementation, executor } = item.contracts;
      if (
        new Set([factory, implementation, executor, item.settlementToken]).size !== 4 ||
        factories.has(factory) ||
        factory === active.contracts.executor ||
        (item.issuanceModel === "clanker-vault" &&
          item.executorDeployment &&
          (item.routePolicyVersion === undefined || item.executorDeployment.deploymentBlock > item.deploymentBlock)) ||
        item.settlementToken !== active.settlementToken
      )
        return false;
      if (counts.native || (counts.deposit && item.issuanceModel !== "native")) return false;
      factories.add(factory);
      counts[item.issuanceModel]++;
    }
    return counts["clanker-vault"] <= 7;
  });

export const jsonSetting = z.string().transform((input, ctx): unknown => {
  try {
    const data: unknown = JSON.parse(input);
    return data;
  } catch {
    ctx.addIssue({ code: "custom", message: "Invalid JSON setting" });
    return z.NEVER;
  }
});
