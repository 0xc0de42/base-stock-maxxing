import assert from "node:assert/strict";
import { Contract, formatUnits, parseUnits } from "ethers";
import { INDEX_ERC20_ABI } from "../../../packages/fusion-read/src/indexAbi";
import { VAULT_FIRST_PURCHASE, VAULT_FEE_DEFAULTS, vaultFeeInput } from "../../../frontend/src/fusion/index/vaultFees";
import type { Address } from "../../../frontend/src/fusion/live/types";
import { asAddress, hashValue } from "../../../frontend/src/fusion/live/units";
import { mineBatch, parallel, waves, type Prepared } from "../seed/batches";
import { activity, identity, nested, resolvePicks } from "./collection";
import { reviewRead } from "./read";
import type { Basket, Recipe } from "./recipes";
import { prepareApproval, prepareTrade, type Runtime } from "./trades";

// Expand nested liquidity dependencies. All non-stock routes share a lock
// because a registered multi-hop path may have the same intermediate pool.
export function dependencies(row: Basket, rows: readonly Basket[]): string[] {
  return row.picks.flatMap(pick => {
    if (pick.kind === "stock") return [pick.key];
    if (pick.kind === "clanker") return ["clanker"];
    const child = rows.find(r => r.key === pick.key);
    assert(child && !nested(child), "Expected a validated leaf recipe");
    return [child.key, ...dependencies(child, rows)];
  });
}

interface Budget { key: string; account: Address; spender: Address; cap: bigint }

export async function stageCurated(ctx: Runtime, rows: Recipe[], wallets: Address[], images: Map<string, string>, width: number) {
  const { rpc, client, run } = ctx;
  const { settlementToken: usdc, contracts: { factory } } = client.manifest;
  const payment = new Contract(usdc, INDEX_ERC20_ABI, rpc);
  const fees = vaultFeeInput(VAULT_FEE_DEFAULTS, 6);
  assert(fees.kind === "ok");
  const children = new Map<string, Address>();
  const cap = parseUnits(VAULT_FIRST_PURCHASE.budgetUsdc, 6);
  const vault = (row: Recipe) => {
    const creation = run.operations[row.key + "-create"];
    assert(creation?.state === "confirmed" && creation.kind === "create" && creation.account === wallets[row.creator]);
    return asAddress(creation.vault);
  };
  async function approve(budgets: Budget[]) {
    const needed = new Set<string>();
    await parallel(budgets, width, async item => {
      if (await payment.allowance(item.account, item.spender) !== item.cap) needed.add(item.key);
    });
    for (const group of waves(budgets.filter(item => needed.has(item.key)), width, item => [item.account + item.spender]))
      await mineBatch(rpc, usdc, ctx.instance, group.map(({ key, account, spender, cap }) =>
        () => prepareApproval(ctx, key, account, spender, cap)));
  }
  async function trade(pending: Recipe[], prepare: (row: Recipe) => Promise<Prepared>) {
    for (const group of waves(pending, width, row => dependencies(row, rows)))
      await mineBatch(rpc, usdc, ctx.instance, group.map(row => () => prepare(row)));
  }
  const creators = new Map<Address, bigint>();
  for (const row of rows) {
    const account = wallets[row.creator];
    creators.set(account, (creators.get(account) ?? 0n) + (run.operations[row.key + "-create"] ? 0n : cap));
  }
  await approve([...creators].map(([account, cap]) => ({ key: "creator-" + account, account, spender: factory, cap })));
  for (const layer of [rows.filter(row => !nested(row)), rows.filter(nested)]) {
    await trade(layer.filter(row => !run.operations[row.key + "-create"]), async row => {
      const picks = resolvePicks(row, children);
      const metadataURI = images.get(row.key);
      assert(picks.kind === "ok" && metadataURI);
      const q = await reviewRead(() => client.prepareCreate(wallets[row.creator], {
        ...identity(row, ctx.naming), metadataURI, picks: picks.value, fees: fees.value, ...VAULT_FIRST_PURCHASE,
        draftId: hashValue([run.identity, row.id]),
      }));
      return prepareTrade(ctx, row.key + "-create", q);
    });
    for (const row of layer) children.set(row.key, vault(row));
  }
  await approve([...creators.keys()].map(account => ({ key: "revoke-" + account, account, spender: factory, cap: 0n })));

  // Repeat buys and second buyers depend on the previous purchase for that vault.
  const orders = rows.map(row => activity(row.id).purchases);
  for (let step = 0; step < Math.max(...orders.map(list => list.length)); step++) {
    const pending = rows.filter((row, i) => orders[i][step] && !run.operations[row.key + "-" + orders[i][step].key]);
    const purchase = (row: Recipe) => {
      const order = activity(row.id).purchases[step];
      return { key: row.key + "-" + order.key, account: wallets[order.buyer], spender: vault(row),
        cap: parseUnits(String(order.budget), 6) };
    };
    await approve(pending.map(purchase));
    await trade(pending, async row => {
      const order = purchase(row);
      const q = await reviewRead(() => client.prepareDeposit(order.account, order.spender, formatUnits(order.cap, 6), "1"));
      return prepareTrade(ctx, order.key, q);
    });
  }
  for (const step of ["half", "exit"]) {
    await trade(rows.filter(row => activity(row.id).exit && !run.operations[row.key + "-" + step]), async row => {
      const buy = run.operations[row.key + "-buy"];
      assert(buy?.state === "confirmed" && buy.kind === "deposit");
      const acquired = BigInt(buy.shares);
      const quantity = step === "half" ? acquired / 2n : acquired - acquired / 2n;
      const expected = activity(row.id).purchases.reduce((sum, order) => {
        const op = run.operations[row.key + "-" + order.key];
        return sum + (op.account === buy.account ? BigInt(op.shares) : 0n);
      }, 0n) - (step === "exit" ? acquired / 2n : 0n);
      const shares = new Contract(vault(row), INDEX_ERC20_ABI, rpc);
      assert.equal(await shares.balanceOf(buy.account), expected, "Unexpected buyer shares");
      const q = await reviewRead(() => client.prepareRedeem({ account: asAddress(buy.account), address: vault(row), sharesText: formatUnits(quantity, 18), slippage: "1" }));
      return prepareTrade(ctx, row.key + "-" + step, q);
    });
  }
}
