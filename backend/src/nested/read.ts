import { Interface, toBeHex } from "ethers";
import { z } from "zod";
import { addressSchema, hashSchema, ok, type NestedAction } from "@fusion/catalog-contracts";
import { failure, type Proof, type Rpc } from "./rpc";
import { factoryAbi, vaultAbi, tokenAbi, usdc, type Position, type ResolvePool } from "./trace";

const address = addressSchema.transform((a) => a.toLowerCase());
const pools = new Interface([
  "function stockPool(address) view returns(address)",
  "function token0() view returns(address)",
  "function token1() view returns(address)",
  "function fee() view returns(uint24)",
  "function getPool(address,address,uint24) view returns(address)",
]);
const v3Factory = "0x33128a8fc17869897dce68ed026d694621f6fdfd";
const diff = z.object({ post: z.object({ [usdc]: z.object({ storage: z.record(hashSchema, hashSchema) }) }) });

export function atBlock(rpc: Rpc, block: string, factory: string) {
  async function read<T>(
    to: string,
    abi: Interface,
    method: string,
    schema: z.ZodType<T>,
    args: unknown[] = [],
    overrides: unknown[] = [],
  ): Promise<Proof<T>> {
    const data = abi.encodeFunctionData(method, args);
    const result = await rpc("eth_call", [{ to, data, gas: "0x1e8480" }, block, ...overrides]);
    if (result.kind === "error") return result;
    if (typeof result.value !== "string") return failure("INCOMPLETE");
    const parsed = schema.safeParse(abi.decodeFunctionResult(method, result.value)[0]);
    return parsed.success ? ok(parsed.data) : failure("INCOMPLETE");
  }

  async function position(vault: string, shares: bigint, buy: boolean): Promise<Proof<Position>> {
    const [assets, amounts, cash] = await Promise.all([
      read(vault, vaultAbi, "constituents", z.array(address).min(1).max(10)),
      read(vault, vaultAbi, buy ? "previewDeposit" : "previewRedeem", z.array(z.bigint()).min(1).max(10), [shares]),
      read(vault, vaultAbi, "previewCash", z.bigint(), [shares, buy]),
    ]);
    if (assets.kind === "error") return assets;
    if (amounts.kind === "error") return amounts;
    if (cash.kind === "error") return cash;
    if (assets.value.length !== amounts.value.length) return failure("INCOMPLETE");
    return ok({ assets: assets.value, amounts: amounts.value, cash: cash.value });
  }

  async function positions(vault: string, action: NestedAction): Promise<Proof<Map<string, Position>>> {
    const buy = action.kind !== "redeem";
    const parent =
      action.kind === "create"
        ? ok({ assets: action.assets.map((a) => a.toLowerCase()), amounts: action.amounts.map(BigInt), cash: 0n })
        : await position(vault, BigInt(action.shares), buy);
    if (parent.kind === "error") return parent;
    const result = new Map([[vault, parent.value]]);
    let legs = parent.value.assets.length;
    for (const [i, asset] of parent.value.assets.entries()) {
      const child = await read(factory, factoryAbi, "isVault", z.boolean(), [asset]);
      if (child.kind === "error") return child;
      if (!child.value) continue;
      const depth = await read(asset, vaultAbi, "nestingDepth", z.bigint());
      if (depth.kind === "error") return depth;
      if (depth.value !== 0n) return failure("INVALID_ACTION");
      const shares = parent.value.amounts[i];
      if (!shares) continue;
      const nested = await position(asset, shares, buy);
      if (nested.kind === "error") return nested;
      legs += nested.value.assets.length - 1;
      if (legs > 20) return failure("INVALID_ACTION");
      result.set(asset, nested.value);
    }
    return ok(result);
  }

  function poolResolver(executor: string): ResolvePool {
    return async (asset, pool) => {
      const stock = await read(executor, pools, "stockPool", address, [asset]);
      if (stock.kind === "error") return stock;
      if (stock.value === pool) return ok("aero:" + pool);
      const [a, b, fee] = await Promise.all([
        read(pool, pools, "token0", address),
        read(pool, pools, "token1", address),
        read(pool, pools, "fee", z.bigint()),
      ]);
      if (a.kind === "error") return a;
      if (b.kind === "error") return b;
      if (fee.kind === "error") return fee;
      const canonical = await read(v3Factory, pools, "getPool", address, [a.value, b.value, fee.value]);
      if (canonical.kind === "error") return canonical;
      return canonical.value === pool && a.value < b.value
        ? ok(["v3", v3Factory, a.value, b.value, fee.value].join(":"))
        : failure("INCOMPLETE");
    };
  }

  async function approval(sender: string, target: string, amount: bigint, balance: bigint) {
    const data = tokenAbi.encodeFunctionData("approve", [target, amount]);
    const trace = await rpc("debug_traceCall", [
      { from: sender, to: usdc, data, gas: "0x30d40" },
      block,
      { tracer: "prestateTracer", tracerConfig: { diffMode: true } },
    ]);
    if (trace.kind === "error") return trace;
    const parsed = diff.safeParse(trace.value);
    if (!parsed.success) return failure("UNSUPPORTED");
    const stateDiff = parsed.data.post[usdc].storage;
    if (Object.keys(stateDiff).length !== 1 || Object.values(stateDiff)[0] !== toBeHex(amount, 32))
      return failure("UNSUPPORTED");
    const override = { [usdc]: { stateDiff } };
    const [allowance, funds] = await Promise.all([
      read(usdc, tokenAbi, "allowance", z.bigint(), [sender, target], [override]),
      read(usdc, tokenAbi, "balanceOf", z.bigint(), [sender], [override]),
    ]);
    if (allowance.kind === "error" || allowance.value !== amount || funds.kind === "error" || funds.value !== balance)
      return failure("UNSUPPORTED");
    return ok(override);
  }
  return { read, positions, poolResolver, approval };
}
