import { readFileSync } from "node:fs";
import { AbiCoder, Contract, ZeroAddress, id, keccak256, toQuantity, type JsonRpcProvider } from "ethers";
import { z } from "zod";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { parseBasePin } from "../../packages/fusion-read/src/baseFork.js";
import { parseIndexDeployment } from "../../packages/fusion-read/src/indexDeployment.js";
import { INDEX_ERC20_ABI, STRATEGY_FACTORY_ABI, STRATEGY_ROUTES } from "../../packages/fusion-read/src/indexAbi.js";
import { strategyAddresses, strategyPin, verifyStrategyFork } from "./strategy-fork.cts";
import { address, hash, instanceId } from "./strategy-journal.mts";

export const root = "test-results/v6-browser";
export const endpoint = "http://127.0.0.1:18546";
export const erc20 = (provider: JsonRpcProvider, token: string) => new Contract(token, INDEX_ERC20_ABI, provider);
// Weights are basket, creator, Avantis, then two reserved legacy V6 slots that must stay zero.
export const policy = {
  parent: [4000, 1000, 5000, 0, 0], control: [4000, 6000, 0, 0, 0],
  seedCap: 5_000_000n, tradeBps: 100n, maxBuy: 150_000_000n, maxBatches: 16, avantisBps: 10n,
} as const;

const account = address.refine(value => value !== ZeroAddress);
const deployment = z.object({
  schemaVersion: z.literal(1), executionVersion: z.literal(6), chainId: z.literal(31337),
  issuanceModel: z.literal("clanker-vault"), routePolicyVersion: z.literal(1),
  settlementToken: account.refine(value => value === strategyAddresses.usdc),
  preview: account, routeConfigHash: hash, deploymentBlock: z.number().int().gt(strategyPin.blockNumber),
  instance: hash.optional(), fork: z.object({
    chainId: z.literal(8453), blockNumber: z.literal(strategyPin.blockNumber), blockHash: z.literal(strategyPin.blockHash),
  }).optional(),
  contracts: z.object({ factory: account, executor: account, implementation: account }),
});
export const browserInputs = z.object({
  manifest: deployment,
  fixture: z.object({
    leaf: account, clanker: account, stock: account, operator: account, guardian: account,
    instance: hash.optional(), instanceId: hash.optional(),
  }),
  launches: z.object({ parent: account, control: account, creator: account, parentTx: hash, controlTx: hash }),
}).refine(({ manifest, fixture: f, launches: l }) => {
  const distinct = [l.parent, l.control, l.creator, f.leaf, f.stock, f.clanker, f.operator, f.guardian,
    ...Object.values(manifest.contracts), manifest.preview, manifest.settlementToken];
  return new Set(distinct).size === distinct.length && l.parentTx !== l.controlTx;
});
type Inputs = z.infer<typeof browserInputs>;
// Route 0 is Avantis. Route slots 1 and 2 and every other reserved field must stay zero.
const reserved = z.literal(0n);
const limits = z.tuple([z.bigint().positive(), reserved, reserved]);
const routes = z.object({
  operator: account, guardian: account, avUSDC: z.literal(strategyAddresses.avUSDC),
  reservedAddresses: z.tuple([z.literal(ZeroAddress), z.literal(ZeroAddress), z.literal(ZeroAddress)]),
  thresholds: limits, maxAmounts: limits, reservedFees: z.tuple([reserved, reserved]),
}).refine(r => r.thresholds[0] <= r.maxAmounts[0]);
export type Settings = Inputs & {
  instance: string; buyer: string; protocol: string; routes: z.infer<typeof routes>;
  upstream: typeof strategyPin; tokens: typeof strategyAddresses; compilerHash: string; policy: typeof policy;
};
export type Context = {
  provider: JsonRpcProvider; settings: Settings; blockTag: number; time: number;
  checks: Record<string, unknown>; stage: string;
};

function read(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

export function checkEnvironment(env: NodeJS.ProcessEnv): Result<true, "DISPOSABLE_BROWSER_FORK_REQUIRED" | "WRONG_PIN"> {
  if (env.DISPOSABLE_VAULT_FORK !== "1" || env.LOCAL_BASE_RPC_URL !== endpoint || !env.FUSION_BASE_FORK_FILE)
    return err("DISPOSABLE_BROWSER_FORK_REQUIRED");
  try {
    const pin = parseBasePin(read(env.FUSION_BASE_FORK_FILE));
    return pin.kind === "ok" && pin.value.blockNumber === strategyPin.blockNumber && pin.value.blockHash === strategyPin.blockHash
      ? ok(true) : err("WRONG_PIN");
  } catch {
    return err("WRONG_PIN");
  }
}

export function loadInputs(): Result<Inputs, "INVALID_BROWSER_INPUTS"> {
  try {
    const raw = read(root + "/manifest.json");
    const manifest = z.object({ instance: hash.optional(), fork: z.unknown().optional() }).parse(raw);
    const parsed = browserInputs.safeParse({
      manifest: { ...parseIndexDeployment(raw), ...manifest },
      fixture: read(root + "/fixture.json"), launches: read(root + "/launches.json"),
    });
    return parsed.success ? ok(parsed.data) : err("INVALID_BROWSER_INPUTS");
  } catch {
    return err("INVALID_BROWSER_INPUTS");
  }
}

export async function attach(provider: JsonRpcProvider, inputs: Inputs): Promise<Result<Settings, string>> {
  const { manifest: m, fixture: f, launches: l } = inputs;
  const { factory, executor, implementation } = m.contracts;
  const instance = await instanceId(provider);
  const number = strategyPin.blockNumber;
  const node = z.object({ forkConfig: z.object({ forkBlockNumber: z.literal([number, String(number), toQuantity(number)]) }) })
    .safeParse(await provider.send("anvil_nodeInfo", []));
  if (!node.success || instance.kind === "none" ||
      [m.instance, f.instance, f.instanceId].some(value => value !== undefined && value !== instance.value)) return err("WRONG_FORK");
  const verified = await verifyStrategyFork(provider);
  if (verified.kind === "error") return verified;
  const accounts = (await provider.listAccounts()).map(s => s.address);
  const [creator, buyer] = accounts;
  if (creator !== l.creator || !buyer || new Set([buyer, creator, f.operator, f.guardian]).size !== 4 ||
      !accounts.includes(f.operator) || !accounts.includes(f.guardian) ||
      !(await provider.getBalance(f.operator)) || !(await provider.getBalance(f.guardian))) return err("WRONG_SIGNERS");

  const target = new Contract(factory, STRATEGY_FACTORY_ABI, provider);
  const market = new Contract(executor, [
    "function assetKind(address) view returns(uint8)", "function routePolicyVersion() view returns(uint256)",
    "function settlementToken() view returns(address)",
  ], provider);
  const preview = new Contract(m.preview, ["function factory() view returns(address)",
    "function executionVersion() view returns(uint256)", "function routeConfigHash() view returns(bytes32)"], provider);
  const at = { blockTag: await provider.getBlockNumber() };
  const protocol = account.safeParse(await target.protocolRecipient(at));
  const deployed = await provider.getCode(factory, m.deploymentBlock);
  if (!protocol.success || protocol.data !== accounts[2] || deployed === "0x" ||
      (await provider.getCode(factory, m.deploymentBlock - 1)) !== "0x" ||
      deployed !== await provider.getCode(factory, at.blockTag) ||
      await target.implementation(at) !== implementation || await target.executor(at) !== executor ||
      await target.settlementToken(at) !== m.settlementToken || await target.executionVersion(at) !== 6n ||
      await target.issuanceModel(at) !== m.issuanceModel || await target.MAX_LAUNCH_USDC(at) !== policy.seedCap ||
      await preview.executionVersion(at) !== 6n || await preview.routeConfigHash(at) !== m.routeConfigHash ||
      await preview.factory(at) !== factory || await market.routePolicyVersion(at) !== 1n ||
      await market.settlementToken(at) !== m.settlementToken || await market.assetKind(f.stock, at) !== 1n ||
      ![2n, 3n].includes(await market.assetKind(f.clanker, at))) return err("WRONG_BROWSER_DEPLOYMENT");

  const raw = await target.routeConfig(at);
  const parsed = routes.safeParse(raw.toObject(true));
  if (!parsed.success || parsed.data.operator !== f.operator || parsed.data.guardian !== f.guardian ||
      keccak256(AbiCoder.defaultAbiCoder().encode(["address", STRATEGY_ROUTES], [m.settlementToken, raw])) !== m.routeConfigHash)
    return err("WRONG_ROUTE_BINDINGS");
  return ok({
    ...inputs, buyer, protocol: protocol.data, instance: instance.value, routes: parsed.data,
    upstream: strategyPin, tokens: strategyAddresses, compilerHash: id(readFileSync("contracts/dist/manifest.json", "utf8")), policy,
  });
}
