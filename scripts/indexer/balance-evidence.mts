import assert from "node:assert/strict";
import { createPublicClient, http, isAddressEqual, parseAbi, zeroAddress, type Address, type Hash } from "viem";
import * as schema from "../../packages/indexer/ponder.schema.js";
import { eventId } from "./anvil.mjs";
import type { Ponder } from "./local.mjs";

const vaultAbi = parseAbi([
  "function totalSupply() view returns (uint256)",
  "function closed() view returns (bool)",
  "function cashBalance() view returns (uint256)",
  "function balanceOf(address holder) view returns (uint256)",
  "function constituents() view returns (address[])",
  "function collateralBalance(address asset) view returns (uint256)",
  "function fees() view returns (uint32,uint32,uint16)",
  "function feeEscrow() view returns (address)",
]);
const escrowAbi = parseAbi([
  "function creatorRecipient() view returns (address)",
  "function settlement() view returns (address)",
  "function totalOwed() view returns (uint256)",
  "function owed(address recipient, address currency) view returns (uint256)",
]);
const events = parseAbi([
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "event FeeCharged(address indexed holder, bool indexed isDeposit, uint256 gross, uint256 totalFee, uint256 protocolFee, uint256 creatorFee, uint256 accumulationFee)",
  "event Closed()",
]);
const payments = parseAbi([
  "event Credited(address indexed recipient, address indexed currency, uint256 amount)",
  "event Claimed(address indexed recipient, address indexed currency, address indexed destination, uint256 amount)",
]);
const split = parseAbi([
  "function split(uint256 gross, uint32 rate, uint16 accumulationBps) pure returns (uint256,uint256,uint256,uint256)",
]);
type Vault = { vault: Address; factory: Address; escrow: Address | null };
type Head = { hash: Hash; number: bigint };

// Independent oracle for disposable test chains. Enumerate even zeroed holders
// from the contracts' logs and check every state getter at the exact same hash.
// No application reader or indexer code runs these additional RPC calls.
export async function verifyBalances(ponder: Ponder, rpc: string, head: Head, vaults: Vault[], feePolicy?: Address) {
  const client = createPublicClient({ transport: http(rpc), cacheTime: 0 });
  const at = { blockHash: head.hash, requireCanonical: true } as const;
  const { db } = ponder.client;
  const initial = await ponder.ready(head.hash);
  assert.equal(initial.throughBlock, head.number);
  const [states, assets, positions, transfers, charges, escrows, debts, credits, claims] = await Promise.all([
    db.select().from(schema.vaultState),
    db.select().from(schema.vaultAsset),
    db.select().from(schema.position),
    db.select().from(schema.shareTransfer),
    db.select().from(schema.feeCharge),
    db.select().from(schema.feeEscrow),
    db.select().from(schema.feeBalance),
    db.select().from(schema.feeCredit),
    db.select().from(schema.feeClaim),
  ]);
  assert.equal(states.length, vaults.length);
  assert.equal(escrows.length, vaults.filter((item) => item.escrow !== null).length);
  const checked = [];
  for (const { vault, factory, escrow } of vaults) {
    const address = vault.toLowerCase();
    const contract = { address: vault, abi: vaultAbi, ...at };
    const state = states.find((item) => item.vault === address);
    assert.ok(state);
    const [supply, closed, constituents, logs] = await Promise.all([
      client.readContract({ ...contract, functionName: "totalSupply" }),
      client.readContract({ ...contract, functionName: "closed" }),
      client.readContract({ ...contract, functionName: "constituents" }),
      client.getLogs({ address: vault, events, fromBlock: 0n, toBlock: head.number, strict: true }),
    ]);
    assert.equal(state.supply, supply);
    assert.equal(state.closed, closed);
    const cash = escrow === null ? null : await client.readContract({ ...contract, functionName: "cashBalance" });
    assert.equal(state.cashBalance, cash);
    const holdings = assets.filter((item) => item.vault === address).sort((a, b) => a.assetIndex - b.assetIndex);
    assert.equal(holdings.length, constituents.length);
    for (const [i, asset] of constituents.entries()) {
      const row = holdings[i];
      assert.equal(row.assetIndex, i);
      assert.equal(row.asset, asset.toLowerCase());
      const child = vaults.find((item) => isAddressEqual(item.vault, asset) && isAddressEqual(item.factory, factory));
      assert.equal(row.childVault, child?.vault.toLowerCase() ?? null);
      assert.equal(
        row.collateral,
        await client.readContract({ ...contract, functionName: "collateralBalance", args: [asset] }),
      );
    }

    const holders = new Set<Address>();
    const movements = transfers.filter((item) => item.vault === address);
    const fees = charges.filter((item) => item.vault === address);
    const terms = escrow ? await client.readContract({ ...contract, functionName: "fees" }) : null;
    let creatorEarnings = 0n;
    let payable = 0n;
    for (const [i, log] of logs.entries()) {
      if (log.eventName === "Transfer") {
        const { from, to, value } = log.args;
        const row = movements.find((item) => item.eventId === eventId(log));
        assert.ok(row);
        assert.equal(row.sender, from.toLowerCase());
        assert.equal(row.recipient, to.toLowerCase());
        assert.equal(row.shares, value);
        if (from !== zeroAddress) holders.add(from);
        if (to !== zeroAddress) holders.add(to);
      } else if (log.eventName === "FeeCharged") {
        assert.ok(terms);
        const row = fees.find((item) => item.eventId === eventId(log));
        assert.ok(row);
        assert.equal(row.holder, log.args.holder.toLowerCase());
        assert.equal(row.isDeposit, log.args.isDeposit);
        assert.equal(row.gross, log.args.gross);
        const amounts = [row.totalFee, row.protocolFee, row.creatorFee, row.accumulationFee];
        const { totalFee, protocolFee, creatorFee, accumulationFee } = log.args;
        assert.deepEqual(amounts, [totalFee, protocolFee, creatorFee, accumulationFee]);
        if (feePolicy) {
          const rate = row.isDeposit ? terms[0] : terms[1];
          const accumulation = logs[i + 1]?.eventName === "Closed" ? 0 : terms[2];
          const expected = await client.readContract({
            ...at,
            address: feePolicy,
            abi: split,
            functionName: "split",
            args: [row.gross, rate, accumulation],
          });
          assert.deepEqual(amounts, expected);
        }
        creatorEarnings += creatorFee;
        payable += protocolFee + creatorFee;
      }
    }
    assert.equal(movements.length, logs.filter((log) => log.eventName === "Transfer").length);
    assert.equal(fees.length, logs.filter((log) => log.eventName === "FeeCharged").length);
    const balances = positions.filter((item) => item.vault === address);
    assert.equal(balances.length, holders.size);
    assert.equal(
      balances.reduce((sum, item) => sum + item.balance, 0n),
      supply,
    );
    for (const holder of holders) {
      const balance = balances.find((item) => item.holder === holder.toLowerCase());
      assert.ok(balance);
      assert.equal(
        balance.balance,
        await client.readContract({ ...contract, functionName: "balanceOf", args: [holder] }),
      );
    }

    const binding = escrows.find((item) => item.vault === address);
    if (escrow) {
      assert.ok(binding);
      assert.equal(binding.escrow, escrow.toLowerCase());
      assert.equal(await client.readContract({ ...contract, functionName: "feeEscrow" }), escrow);
      const payment = { address: escrow, abi: escrowAbi, ...at };
      const currency = await client.readContract({ ...payment, functionName: "settlement" });
      const current = await client.readContract({ ...payment, functionName: "creatorRecipient" });
      const total = await client.readContract({ ...payment, functionName: "totalOwed" });
      assert.equal(binding.creatorRecipient, current.toLowerCase());
      const rows = debts.filter((item) => item.escrow === binding.escrow);
      const evidence = await client.getLogs({
        address: escrow,
        events: payments,
        fromBlock: 0n,
        toBlock: head.number,
        strict: true,
      });
      const paid = claims.filter((item) => item.escrow === binding.escrow);
      const funded = credits.filter((item) => item.escrow === binding.escrow);
      assert.equal(paid.length + funded.length, evidence.length);
      const recipients = new Set<Address>();
      for (const log of evidence) {
        const id = eventId(log);
        const row =
          log.eventName === "Credited"
            ? funded.find((row) => row.eventId === id)
            : paid.find((row) => row.eventId === id);
        assert.ok(row);
        assert.equal(row.recipient, log.args.recipient.toLowerCase());
        assert.equal(row.currency, currency.toLowerCase());
        assert.equal(row.amount, log.args.amount);
        if (log.eventName === "Claimed") {
          assert.ok("destination" in row);
          assert.equal(row.destination, log.args.destination.toLowerCase());
        }
        recipients.add(log.args.recipient);
      }
      assert.equal(rows.length, recipients.size);
      assert.equal(
        rows.reduce((sum, row) => sum + row.outstanding, 0n),
        total,
      );
      assert.equal(
        rows.reduce((sum, row) => sum + row.credited, 0n),
        payable,
      );
      for (const holder of recipients) {
        const row = rows.find((item) => isAddressEqual(item.recipient, holder));
        assert.ok(row);
        const recipient = row.recipient;
        assert.equal(row.currency, currency.toLowerCase());
        assert.equal(
          row.outstanding,
          await client.readContract({ ...payment, functionName: "owed", args: [recipient, currency] }),
        );
        const matches = (item: { escrow: Address; recipient: Address }) =>
          item.escrow === binding.escrow && item.recipient === recipient;
        assert.equal(
          row.credited,
          credits.filter(matches).reduce((sum, item) => sum + item.amount, 0n),
        );
        assert.equal(
          row.claimed,
          claims.filter(matches).reduce((sum, item) => sum + item.amount, 0n),
        );
        assert.equal(row.credited - row.claimed, row.outstanding);
      }
    } else assert.equal(binding, undefined);
    checked.push({ vault, supply, closed, cash, creatorEarnings, positions: holders.size, holdings: holdings.length });
  }
  assert.deepEqual(await ponder.ready(head.hash), initial);
  assert.equal((await client.getBlock({ blockNumber: head.number })).hash, head.hash);
  return checked;
}
