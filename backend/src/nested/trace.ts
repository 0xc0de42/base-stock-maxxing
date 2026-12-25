import { Interface, getAddress, id } from "ethers";
import { z } from "zod";
import { addressSchema, hashSchema, ok, type NestedSimulation, type NestedAction } from "@fusion/catalog-contracts";
import {
  FEE_VAULT_ABI,
  FEE_VAULT_FACTORY_ABI,
  INDEX_ERC20_ABI,
  STRATEGY_VAULT_ABI,
} from "../../../packages/fusion-read/src/indexAbi";
import type { IndexedVaultDeployment } from "../../../packages/fusion-read/src/indexDeployment";
import { failure, type Proof } from "./rpc";

/** What both versions offer. Only the launch call and the fee event differ. */
export const factoryAbi = new Interface(FEE_VAULT_FACTORY_ABI);
export const vaultAbi = new Interface(FEE_VAULT_ABI);
const strategyVaultAbi = new Interface(STRATEGY_VAULT_ABI);
export const tokenAbi = new Interface(INDEX_ERC20_ABI);
export const usdc = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const execution = new Interface([
  "function exactOutput(address,uint256,uint256,address,uint256) returns(uint256)",
  "function sell(address,uint256,uint256,address,uint256) returns(uint256)",
]);
const v4 = new Interface(["function swap((address,address,uint24,int24,address),(bool,int256,uint160),bytes)"]);
const lower = (s: string) => s.toLowerCase();
const hex = z.string().regex(/^0x[0-9a-f]*$/i);
const log = z.object({ address: addressSchema.transform(lower), topics: z.array(hashSchema), data: hex });
const frame = z.object({
  from: addressSchema.transform(lower),
  to: addressSchema.transform(lower),
  input: hex,
  output: hex.optional(),
  type: z.string(),
  gasUsed: z.string().regex(/^0x[0-9a-f]+$/i),
  error: z.string().optional(),
  logs: z.array(log).default([]),
  get calls(): z.ZodDefault<z.ZodArray<typeof frame>> {
    return z.array(frame).default([]);
  },
});
type Frame = z.infer<typeof frame>;
type Invocation = NestedSimulation["parent"];
export type Position = { assets: string[]; amounts: bigint[]; cash: bigint };
export type ResolvePool = (asset: string, pool: string) => Promise<Proof<string>>;

function* flatten(call: Frame): Generator<Frame> {
  yield call;
  for (const subcall of call.calls) yield* flatten(subcall);
}

// Keep actual call order, including swaps performed from a hook callback.
async function pools(call: Frame, asset: string, resolve: ResolvePool): Promise<Proof<string[]>> {
  const keys: string[] = [];
  for (const swap of flatten(call)) {
    if (swap.type !== "CALL") continue;
    if (swap.input.startsWith("0xf3cd914c")) {
      const [key] = v4.decodeFunctionData("swap", swap.input);
      if (swap.to !== "0x498581ff718922c3f8e6a244956af099b2652b2b") return failure("INCOMPLETE");
      keys.push(lower(["v4", swap.to, ...key].join(":")));
    } else if (swap.input.startsWith("0x128acb08")) {
      const pool = await resolve(asset, swap.to);
      if (pool.kind === "error") return pool;
      keys.push(pool.value);
    }
    if (keys.length > 16) return failure("INCOMPLETE");
  }
  return keys.length ? ok(keys) : failure("INCOMPLETE");
}

function events(call: Frame, name: string, abi = vaultAbi) {
  return call.logs
    .filter((l) => l.address === call.from && l.topics[0] === abi.getEvent(name)?.topicHash)
    .map((l) => abi.decodeEventLog(name, l.data, l.topics));
}

export type VaultVersion = IndexedVaultDeployment["executionVersion"];
/** The fee of one trade and its parts. Only version 6 has the part of its allocator. */
interface Charge {
  holder: string;
  isDeposit: boolean;
  gross: bigint;
  totalFee: bigint;
  protocol: bigint;
  basket: bigint;
  creatorFee: bigint;
  avantis?: bigint;
}

/** The one fee event of a vault call. None, a second one or a part that the version doesn't have proves nothing. */
const readCharge = {
  5: (body: Frame) => {
    const [fee, ...others] = events(body, "FeeCharged");
    if (!fee || others.length) return undefined;
    const { holder, isDeposit, gross, totalFee, protocolFee, creatorFee, accumulationFee } = fee;
    return { holder, isDeposit, gross, totalFee, protocol: protocolFee, basket: accumulationFee, creatorFee };
  },
  6: (body: Frame) => {
    const [fee, ...others] = events(body, "FeeAllocated", strategyVaultAbi);
    if (!fee || others.length || fee.reserved1 !== 0n || fee.reserved2 !== 0n) return undefined;
    const { holder, isDeposit, gross, totalFee, protocol, basket, creatorFee, avantis } = fee;
    return { holder, isDeposit, gross, totalFee, protocol, basket, creatorFee, avantis };
  },
} satisfies Record<VaultVersion, (body: Frame) => Charge | undefined>;

type Review = {
  executionVersion: VaultVersion;
  action: NestedAction;
  data: string;
  target: string;
  vault: string;
  implementation: string;
  executor: string;
  positions: Map<string, Position>;
  resolve: ResolvePool;
};
const tradeSelectors = [
  "depositQuote(uint256,uint256,uint256)",
  "redeemQuote(uint256,uint256,uint256)",
  "exactOutput(address,uint256,uint256,address,uint256)",
  "sell(address,uint256,uint256,address,uint256)",
].map((signature) => id(signature).slice(0, 10));

/** What the caller of a vault asked for. */
interface Terms {
  holder: string;
  /** The most USDC a deposit may cost, or the least a redemption must return. */
  cap: bigint;
  shares: bigint;
}

async function invocation(
  review: Review,
  call: Frame,
  terms: Terms,
  children: Invocation[],
): Promise<Proof<Invocation>> {
  const { holder, cap, shares } = terms;
  const vault = call.to;
  const position = review.positions.get(vault);
  const delegates = call.calls.filter((c) => c.type === "DELEGATECALL" && c.to === review.implementation);
  const body = delegates[0];
  if (!position || delegates.length !== 1 || body.from !== vault || body.input !== call.input)
    return failure("INCOMPLETE");
  const buy = review.action.kind !== "redeem";
  const fee: Charge | undefined = readCharge[review.executionVersion](body);
  const trades = events(body, buy ? "Deposited" : "Redeemed");
  const trade = trades[0];
  if (
    !fee ||
    trades.length !== 1 ||
    lower(fee.holder) !== holder ||
    lower(trade.holder) !== holder ||
    fee.isDeposit !== buy ||
    trade.shares !== shares ||
    fee.totalFee !== fee.protocol + fee.basket + fee.creatorFee + (fee.avantis ?? 0n) ||
    position.assets.length !== trade.amounts.length
  )
    return failure("INCOMPLETE");
  const net = fee.gross - fee.totalFee;
  const settlement = buy ? fee.gross : net;
  if (
    !call.output ||
    BigInt(call.output.slice(0, 66)) !== settlement ||
    trade[2] !== settlement ||
    (buy ? settlement > cap : settlement < cap)
  )
    return failure("INCOMPLETE");
  const legs: Invocation["legs"] = [];
  const operations = body.calls.filter((c) => c.type === "CALL" && tradeSelectors.includes(c.input.slice(0, 10)));
  let principal = position.cash;
  for (const [i, asset] of position.assets.entries()) {
    const amount = position.amounts[i];
    if (trade.amounts[i] !== amount || (buy && !amount)) return failure("INCOMPLETE");
    let cost = amount;
    let keys: string[] = [];
    if (amount && asset !== usdc) {
      const operation = operations.shift();
      if (!operation?.output || operation.from !== vault) return failure("INCOMPLETE");
      cost = BigInt(operation.output);
      if (review.positions.has(asset)) {
        if (vault !== review.vault || operation.to !== asset) return failure("INCOMPLETE");
        const [quantity, limit, deadline] = vaultAbi.decodeFunctionData(
          buy ? "depositQuote" : "redeemQuote",
          operation.input,
        );
        if (quantity !== amount || deadline !== BigInt(review.action.deadline)) return failure("INCOMPLETE");
        const child = await invocation(review, operation, { holder: vault, cap: limit, shares: quantity }, children);
        if (child.kind === "error") return child;
        children.push(child.value);
      } else {
        const [token, quantity, , recipient, deadline] = execution.decodeFunctionData(
          buy ? "exactOutput" : "sell",
          operation.input,
        );
        if (
          operation.to !== review.executor ||
          lower(token) !== asset ||
          quantity !== amount ||
          lower(recipient) !== vault ||
          deadline !== BigInt(review.action.deadline)
        )
          return failure("INCOMPLETE");
        const hops = await pools(operation, asset, review.resolve);
        if (hops.kind === "error") return hops;
        keys = hops.value;
      }
    }
    principal += cost;
    legs.push({ asset, amount: String(amount), usdc: String(cost), pools: keys });
  }
  if (operations.length || principal !== (buy ? net : fee.gross)) return failure("INCOMPLETE");
  return ok({
    vault,
    holder,
    shares: String(shares),
    cash: String(position.cash),
    gross: String(fee.gross),
    net: String(net),
    totalFee: String(fee.totalFee),
    protocol: String(fee.protocol),
    basket: String(fee.basket),
    creatorFee: String(fee.creatorFee),
    ...(fee.avantis !== undefined && { avantis: String(fee.avantis) }),
    refund: String(buy ? cap - settlement : 0n),
    legs,
  });
}

export async function reconcileTrace(
  input: unknown,
  review: Review,
): Promise<Proof<Pick<NestedSimulation, "parent" | "children" | "gasUsed">>> {
  const parsed = frame.safeParse(input);
  if (!parsed.success) return failure("INCOMPLETE");
  const root = parsed.data,
    { action, vault } = review;
  if (root.error) return failure(/out of gas/i.test(root.error) ? "GAS_LIMIT" : "REVERTED");
  if (
    root.type !== "CALL" ||
    root.from !== lower(action.sender) ||
    root.to !== review.target ||
    root.input !== review.data ||
    !root.output ||
    Array.from(flatten(root)).some((c) => c.error)
  )
    return failure("INCOMPLETE");
  const children: Invocation[] = [];
  let parent: Proof<Invocation>;
  if (action.kind === "create") {
    const created = events({ ...root, from: root.to }, "PortfolioCreated", factoryAbi);
    const initializations = root.calls.filter((c) => c.type === "CALL" && c.to === vault && c.output?.length === 130);
    if (
      created.length !== 1 ||
      initializations.length !== 1 ||
      lower(created[0].creator) !== root.from ||
      lower(created[0].vault) !== vault ||
      lower(created[0].token) !== vault ||
      lower(getAddress(root.output.slice(-40))) !== vault
    )
      return failure("INCOMPLETE");
    const terms = { holder: root.from, cap: BigInt(action.limit), shares: created[0].shares };
    parent = await invocation(review, initializations[0], terms, children);
    if (
      parent.kind === "ok" &&
      (parent.value.gross !== String(created[0].spent) || BigInt(parent.value.net) * 10n ** 12n !== created[0].shares)
    )
      return failure("INCOMPLETE");
  } else {
    const terms = { holder: root.from, cap: BigInt(action.limit), shares: BigInt(action.shares) };
    parent = await invocation(review, root, terms, children);
  }
  if (parent.kind === "error") return parent;
  return ok({ parent: parent.value, children, gasUsed: String(BigInt(root.gasUsed)) });
}
