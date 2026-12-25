import { Interface, isAddress, keccak256, toQuantity } from "ethers";
import { z } from "zod";
import {
  addressSchema,
  hashSchema,
  nestedActionSchema,
  nestedSimulationSchema,
  ok,
  type NestedAction,
  type NestedSimulation,
} from "@fusion/catalog-contracts";
import { readRpc, failure, type Proof, type Rpc } from "./rpc";
import { atBlock } from "./read";
import { factoryAbi, tokenAbi, vaultAbi, usdc, reconcileTrace, type VaultVersion } from "./trace";
import { STRATEGY_FACTORY_ABI } from "../../../packages/fusion-read/src/indexAbi";

type Config = {
  rpcUrl: string;
  executionVersion: VaultVersion;
  factory: string;
  implementation: string;
  baseHash: string;
  baseBlock: number;
};
const strategyFactoryAbi = new Interface(STRATEGY_FACTORY_ABI);
const block = z.object({ number: z.string().regex(/^0x[0-9a-f]+$/), hash: hashSchema });
const address = addressSchema.transform((a) => a.toLowerCase());
const gas = toQuantity(16_777_216);

type Creation = Extract<NestedAction, { kind: "create" }>;
/** The launch call of each version, or nothing when the action doesn't state the terms of that version. */
const encodeLaunch = {
  5: ({ weights, ...creation }: Creation) =>
    weights ? undefined : factoryAbi.encodeFunctionData("createPortfolio", [{ ...creation, maxQuote: creation.limit }]),
  6: ({ weights, ...creation }: Creation) =>
    weights
      ? strategyFactoryAbi.encodeFunctionData("createPortfolio", [{ ...creation, maxQuote: creation.limit }, weights])
      : undefined,
} satisfies Record<VaultVersion, (action: Creation) => string | undefined>;

function encode(executionVersion: VaultVersion, action: NestedAction): string | undefined {
  if (action.kind === "create") return encodeLaunch[executionVersion](action);
  return vaultAbi.encodeFunctionData(action.kind === "deposit" ? "depositQuote" : "redeemQuote", [
    action.shares,
    action.limit,
    action.deadline,
  ]);
}

async function simulate(config: Config, action: NestedAction, rpc: Rpc): Promise<Proof<NestedSimulation>> {
  const { executionVersion } = config;
  const data = encode(executionVersion, action);
  if (!data) return failure("INVALID_ACTION");
  const factory = config.factory.toLowerCase(),
    implementation = config.implementation.toLowerCase();
  const [chain, pin, head] = await Promise.all([
    rpc("eth_chainId", []),
    rpc("eth_getBlockByNumber", [toQuantity(config.baseBlock), false]),
    rpc("eth_getBlockByNumber", ["latest", false]),
  ]);
  if (chain.kind === "error") return chain;
  if (pin.kind === "error") return pin;
  if (head.kind === "error") return head;
  if (chain.value !== "0x7a69" || block.safeParse(pin.value).data?.hash !== config.baseHash)
    return failure("WRONG_FORK");
  const snapshot = block.safeParse(head.value).data;
  if (!snapshot || snapshot.hash !== action.blockHash) return failure("STALE_HASH");
  const { read, positions, poolResolver, approval } = atBlock(rpc, snapshot.number, factory);
  const [version, code, quote, executor] = await Promise.all([
    read({ to: factory, abi: factoryAbi, method: "executionVersion", schema: z.bigint() }),
    read({ to: factory, abi: factoryAbi, method: "implementation", schema: address }),
    read({ to: factory, abi: factoryAbi, method: "settlementToken", schema: address }),
    read({ to: factory, abi: factoryAbi, method: "executor", schema: address }),
  ]);
  if (version.kind === "error") return version;
  if (code.kind === "error") return code;
  if (quote.kind === "error") return quote;
  if (executor.kind === "error") return executor;
  if (version.value !== BigInt(executionVersion) || code.value !== implementation || quote.value !== usdc)
    return failure("WRONG_FACTORY");
  const { sender } = action;
  let vault: string;
  if (action.kind === "create") {
    const prediction = await read({
      to: factory,
      abi: factoryAbi,
      method: "predictVault",
      schema: address,
      args: [sender, action.salt],
    });
    if (prediction.kind === "error") return prediction;
    vault = prediction.value;
  } else {
    vault = action.vault.toLowerCase();
    const registered = await read({
      to: factory,
      abi: factoryAbi,
      method: "isVault",
      schema: z.boolean(),
      args: [vault],
    });
    if (registered.kind === "error") return registered;
    if (!registered.value) return failure("WRONG_FACTORY");
  }
  const target = action.kind === "create" ? factory : vault;
  const balanceOf = { abi: tokenAbi, method: "balanceOf", schema: z.bigint(), args: [sender] };
  const [balance, shares, allowance] = await Promise.all([
    read({ ...balanceOf, to: usdc }),
    action.kind === "create" ? ok(0n) : read({ ...balanceOf, to: vault }),
    read({ to: usdc, abi: tokenAbi, method: "allowance", schema: z.bigint(), args: [sender, target] }),
  ]);
  if (balance.kind === "error") return balance;
  if (shares.kind === "error") return shares;
  if (allowance.kind === "error") return allowance;
  const limit = BigInt(action.limit);
  if (action.kind === "redeem" ? shares.value < BigInt(action.shares) : balance.value < limit)
    return failure("INSUFFICIENT_FUNDS");
  const quantities = await positions(vault, action);
  if (quantities.kind === "error") return quantities;
  const funding = action.kind === "redeem" ? "shares" : allowance.value >= limit ? "approved" : "simulated-approval";
  const options: Record<string, unknown> = { tracer: "callTracer", tracerConfig: { withLog: true } };
  if (funding === "simulated-approval") {
    const change = await approval(sender, target, limit, balance.value);
    if (change.kind === "error") return change;
    options.stateOverrides = change.value;
  }
  const trace = await rpc("debug_traceCall", [{ from: sender, to: target, data, gas }, snapshot.number, options]);
  if (trace.kind === "error") return trace;
  const proof = await reconcileTrace(trace.value, {
    executionVersion,
    action,
    data,
    vault,
    target,
    implementation,
    executor: executor.value,
    positions: quantities.value,
    resolve: poolResolver(executor.value),
  });
  const final = await rpc("eth_getBlockByNumber", ["latest", false]);
  if (final.kind === "error") return final;
  if (block.safeParse(final.value).data?.hash !== action.blockHash) return failure("STALE_HASH");
  if (proof.kind === "error") return proof;
  const checked = nestedSimulationSchema.safeParse({
    action,
    factory,
    target,
    calldataHash: keccak256(data),
    funding,
    allowance: String(allowance.value),
    usdcBalance: String(balance.value),
    shareBalance: String(shares.value),
    ...proof.value,
  });
  return checked.success ? ok(checked.data) : failure("INCOMPLETE");
}

export function createSimulator(config: Config) {
  let active = 0;
  return async (input: unknown, signal?: AbortSignal): Promise<Proof<NestedSimulation>> => {
    const action = nestedActionSchema.safeParse(input);
    if (
      !action.success ||
      !isAddress(action.data.sender) ||
      (action.data.kind === "create" ? !action.data.assets.every(isAddress) : !isAddress(action.data.vault))
    )
      return failure("INVALID_ACTION");
    if (active >= 2) return failure("BUSY");
    const timeout = AbortSignal.timeout(30_000);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    active++;
    try {
      return await simulate(config, action.data, readRpc(config.rpcUrl, combined));
    } catch (cause) {
      // Ethers can throw on malformed ABI results, including deferred array decoding.
      if (cause instanceof Error && ("code" in cause || cause.message.includes("deferred error")))
        return failure("INCOMPLETE");
      // defect: the RPC reads return their failures, and malformed chain data only throws the ethers errors above
      throw cause;
    } finally {
      active--;
    }
  };
}
