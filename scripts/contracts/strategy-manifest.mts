import { readFileSync } from "node:fs";
import { Contract, ContractFactory, Interface, ZeroAddress, getCreateAddress, id, type JsonRpcProvider } from "ethers";
import { z } from "zod";
import { address, hash, type Step } from "./strategy-journal.mts";
import { strategyAddresses, strategyPin } from "./strategy-fork.cts";

export const manifestSchema = z.strictObject({
  executionVersion: z.literal(6), chainId: z.literal(31337), instance: hash,
  upstream: z.strictObject({ chainId: z.literal(8453), blockNumber: z.literal(strategyPin.blockNumber), blockHash: z.literal(strategyPin.blockHash) }),
  tokens: z.strictObject({
    usdc: z.literal(strategyAddresses.usdc), avUSDC: z.literal(strategyAddresses.avUSDC),
    messenger: z.literal(strategyAddresses.messenger), transmitter: z.literal(strategyAddresses.transmitter),
    minter: z.literal(strategyAddresses.minter),
  }),
  creator: address, buyer: address, protocol: address, guardian: address, operator: address,
  llpReceiver: address, hlpReceiver: address, factory: address, executor: address,
  weights: z.tuple([z.literal(4000), z.literal(1000), z.literal(2000), z.literal(1500), z.literal(1500)]),
  control: z.tuple([z.literal(4000), z.literal(6000), z.literal(0), z.literal(0), z.literal(0)]),
  thresholds: z.tuple([z.literal(1000000), z.literal(1000000), z.literal(1000000)]),
  maxAmounts: z.tuple([z.literal(5000000), z.literal(5000000), z.literal(5000000)]),
  maxBridgeFees: z.tuple([z.literal(0), z.literal(0)]),
  depositRate: z.literal(2000000), withdrawalRate: z.literal(2000000), cap: z.literal(5000000),
  slippageBps: z.literal(100), domains: z.tuple([z.literal(0), z.literal(19)]),
  salts: z.tuple([hash, hash]), artifacts: hash,
}).refine(m => new Set([m.creator, m.buyer, m.protocol, m.guardian, m.operator, m.llpReceiver, m.hlpReceiver,
  m.factory, m.executor, ZeroAddress]).size === 10 && m.salts[0] !== m.salts[1]);

export type Manifest = z.infer<typeof manifestSchema>;
type ArtifactName = "ClankerVaultExecution" | "FusionStrategyFactory" | "FusionStrategyVault" |
  "FusionFeeAllocator" | "AvantisStrategy" | "CctpUsdcDispatcher" | "VaultFeeEscrow";
function artifact(name: ArtifactName) {
  const { abi, bytecode } = z.object({
    abi: z.array(z.record(z.string(), z.unknown())), bytecode: z.string().regex(/^0x[0-9a-f]+$/),
  }).parse(JSON.parse(readFileSync("contracts/dist/" + name + ".json", "utf8")));
  return { abi: new Interface(abi), bytecode };
}

export function contract(name: ArtifactName, target: string, provider: JsonRpcProvider) {
  return new Contract(target, artifact(name).abi, provider);
}

export async function configuration(provider: JsonRpcProvider, instance: string, firstBlock: number, pin: unknown) {
  const [creator, buyer, protocol, operator, guardian, llpReceiver, hlpReceiver] =
    (await provider.listAccounts()).map(s => s.address);
  const nonce = await provider.getTransactionCount(creator, firstBlock);
  const executor = getCreateAddress({ from: creator, nonce });
  const factory = getCreateAddress({ from: creator, nonce: nonce + 1 });
  return manifestSchema.safeParse({
    executionVersion: 6, chainId: 31337, instance, upstream: pin, tokens: strategyAddresses,
    creator, buyer, protocol, operator, guardian, llpReceiver, hlpReceiver, executor, factory,
    weights: [4000, 1000, 2000, 1500, 1500], control: [4000, 6000, 0, 0, 0],
    thresholds: [1000000, 1000000, 1000000], maxAmounts: [5000000, 5000000, 5000000],
    maxBridgeFees: [0, 0], depositRate: 2000000, withdrawalRate: 2000000, cap: 5000000,
    slippageBps: 100, domains: [0, 19], salts: [id("five-way"), id("control")],
    artifacts: id(readFileSync("contracts/dist/manifest.json", "utf8")),
  });
}

export type Context = {
  provider: JsonRpcProvider;
  manifest: Manifest;
  blockTag: number;
  evidence: Record<string, unknown>;
};

export async function deployment(ctx: Context, name: "ClankerVaultExecution" | "FusionStrategyFactory"): Promise<Step> {
  const m = ctx.manifest;
  const signer = await ctx.provider.getSigner(m.creator);
  const { abi, bytecode } = artifact(name);
  const args = name === "ClankerVaultExecution"
    ? [m.tokens.usdc, ZeroAddress, ZeroAddress, ZeroAddress, [], []]
    : [m.tokens.usdc, m.executor, m.protocol, m.operator, m.guardian, m.tokens.avUSDC,
      m.tokens.messenger, m.llpReceiver, m.hlpReceiver, m.thresholds, m.maxAmounts, m.maxBridgeFees];
  const { data } = await new ContractFactory(abi, bytecode).getDeployTransaction(...args);
  return { name, signer, to: null, data, review: { args, initCodeBytes: (data.length - 2) / 2,
    predicted: name === "ClankerVaultExecution" ? m.executor : m.factory } };
}
