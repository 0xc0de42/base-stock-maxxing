import assert from "node:assert/strict";
import test from "node:test";
import { numberToHex, zeroAddress } from "viem";
import type { LocalEvent } from "../src/events.js";
import { verifyFills } from "../src/fills.js";
import { transition, type VaultEvent } from "../src/vault-accounting.js";

const holder = numberToHex(1, { size: 20 });
const recipient = numberToHex(2, { size: 20 });
const currency = numberToHex(3, { size: 20 });
const open = { supply: 9n, cashBalance: 5n, closed: false };
const empty = { supply: 0n, cashBalance: 0n, closed: false };
const escrow = { protocolRecipient: recipient, creatorRecipient: recipient };
const mint = { eventName: "Transfer", args: { from: zeroAddress, to: holder, value: 2n } } as const;
const burn = { eventName: "Transfer", args: { from: holder, to: zeroAddress, value: 2n } } as const;
const close = { eventName: "Closed", args: [] } as const;
const fee = {
  eventName: "FeeCharged",
  args: { holder, isDeposit: true, gross: 100n, totalFee: 5n, protocolFee: 1n, creatorFee: 2n, accumulationFee: 2n },
} as const;
const deposit = { eventName: "Deposited", args: { holder, shares: 2n, spentQuote: 100n, amounts: [95n] } } as const;
const exit = { eventName: "Redeemed", args: { holder, shares: 2n, receivedQuote: 0n, amounts: [95n] } } as const;

await test("cash uses the pre-transfer ratio with exact ceiling on mint and floor on burn", () => {
  assert.deepEqual(transition(open, mint), { kind: "ok", value: { ...open, supply: 11n, cashBalance: 7n } });
  assert.deepEqual(transition(open, burn), { kind: "ok", value: { ...open, supply: 7n, cashBalance: 4n } });
  assert.deepEqual(transition(empty, mint), { kind: "ok", value: { ...empty, supply: 2n } });
  assert.deepEqual(transition(open, fee), { kind: "ok", value: { ...open, cashBalance: 7n } });
  const huge = 2n ** 200n;
  const large = { ...open, supply: huge, cashBalance: huge - 1n };
  assert.deepEqual(transition(large, mint), {
    kind: "ok",
    value: { ...large, supply: huge + 2n, cashBalance: huge + 1n },
  });
  const spend = {
    eventName: "CashReinvested",
    args: { operator: holder, proportionalShares: 2n, spentQuote: 5n, amounts: [5n] },
  } as const;
  assert.deepEqual(transition(open, spend), { kind: "ok", value: { ...open, cashBalance: 0n } });
  for (const invalid of [spend, burn, mint, fee] satisfies VaultEvent[]) {
    assert.equal(transition({ ...empty, closed: true }, invalid).kind, "error");
  }
  assert.equal(transition({ ...open, cashBalance: 4n }, spend).kind, "error");
  assert.equal(transition(empty, burn).kind, "error");
  assert.equal(transition(empty, { ...fee, args: { ...fee.args, isDeposit: false } }).kind, "error");
  assert.equal(transition(open, close).kind, "error");
});

await test("every V5 fill requires its own transfer, ordered credits and matching net or gross quote", () => {
  const credit = (amount: bigint): LocalEvent => ({ eventName: "Credited", args: { recipient, currency, amount } });
  const valid = [mint, credit(1n), credit(2n), fee, deposit];
  const check = (events: LocalEvent[], split = events.length) =>
    verifyFills(open, { escrow, records: events.map((event, i) => ({ event, transactionIndex: i < split ? 0 : 1 })) });
  assert.equal(check([...valid, ...valid]).kind, "ok");
  assert.equal(check(valid, 4).kind, "error");
  assert.equal(check([mint, credit(3n), fee, deposit]).kind, "error");
  assert.equal(check([mint, credit(2n), credit(1n), fee, deposit]).kind, "error");
  assert.equal(check([mint, deposit]).kind, "error");
  assert.equal(check([burn, ...valid.slice(1)]).kind, "error");
  const zero = { ...fee, args: { ...fee.args, totalFee: 0n, protocolFee: 0n, creatorFee: 0n, accumulationFee: 0n } };
  assert.equal(check([mint, zero, deposit]).kind, "ok");
  assert.equal(check([mint, credit(1n), zero, deposit]).kind, "error");
  const withdrawal = { ...fee, args: { ...fee.args, isDeposit: false } };
  const net = { ...exit, args: { ...exit.args, receivedQuote: 95n } };
  assert.equal(check([burn, credit(1n), credit(2n), withdrawal, net]).kind, "ok");
  assert.equal(check([burn, credit(1n), credit(2n), withdrawal, exit]).kind, "error");
});

await test("V2 burns can close before an in-kind settlement and never receive V5 fees", () => {
  const ended = { ...empty, closed: true, cashBalance: null };
  const check = (events: LocalEvent[]) =>
    verifyFills(ended, { escrow: null, records: events.map((event) => ({ transactionIndex: 0, event })) });
  assert.equal(transition(ended, exit).kind, "ok");
  assert.equal(transition({ ...open, cashBalance: null }, fee).kind, "error");
  assert.equal(check([burn, close, exit]).kind, "ok");
  assert.equal(check([burn, exit]).kind, "error");
  assert.equal(check([burn, exit, close]).kind, "error");
  assert.equal(check([burn, close]).kind, "error");
  assert.equal(verifyFills(empty, { escrow, records: [] }).kind, "error");
});
