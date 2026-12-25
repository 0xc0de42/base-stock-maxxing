import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate as settled } from "node:timers/promises";
import {
  announcedAccounts,
  askWallet,
  authorizedAccounts,
  hasWalletCode,
  offersAccount,
  readWallet,
  WALLET_CODE,
  watchWallet,
  type InjectedProvider,
} from "../../../frontend/src/fusion/live/injectedWallet.ts";

const account = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const other = "0x1111111111111111111111111111111111111111";
const events = { accountsChanged() {}, chainChanged() {}, disconnect() {} };
const refuse = (): never => {
  throw new Error("extension conflict");
};

/** The warnings logged from now on, without their time and with only the message of an error. */
function warnings(t: TestContext) {
  const lines: Record<string, unknown>[] = [];
  t.mock.method(console, "warn", (line: string) => {
    const { time: _time, level: _level, error, ...rest } = JSON.parse(line);
    lines.push({ ...rest, message: error.message });
  });
  return lines;
}

test("a wallet extension throws on every listener: each is logged and nothing escapes", (t) => {
  const lines = warnings(t);
  const stop = watchWallet({ on: refuse, removeListener: refuse, request: async () => [] }, events);
  stop();
  const failed = (action: string) =>
    Object.keys(events).map((name) => ({
      event: "wallet.listener.failed",
      action,
      name,
      message: "extension conflict",
    }));
  assert.deepEqual(lines, [...failed("on"), ...failed("removeListener")]);
});

test("a wallet extension throws on one listener: the others still listen and are removed", (t) => {
  const lines = warnings(t);
  const listening = new Map<string, unknown>();
  const wallet: InjectedProvider = {
    on(name, handler) {
      if (name === "accountsChanged") refuse();
      listening.set(name, handler);
    },
    removeListener(name, handler) {
      if (listening.get(name) === handler) listening.delete(name);
    },
    request: async () => [],
  };
  const stop = watchWallet(wallet, events);
  assert.deepEqual(
    [...listening],
    [
      ["chainChanged", events.chainChanged],
      ["disconnect", events.disconnect],
    ],
  );
  stop();
  assert.equal(listening.size, 0);
  assert.equal(lines.length, 1);
});

test("a wallet without events is watched without a warning", (t) => {
  const lines = warnings(t);
  watchWallet({ request: async () => [] }, events)();
  assert.deepEqual(lines, []);
});

test("a wallet extension throws or rejects when asked: it is logged and no value is used", async (t) => {
  const lines = warnings(t);
  const used: unknown[] = [];
  const use = (value: unknown) => void used.push(value);
  readWallet({ request: refuse }, "eth_accounts", use);
  readWallet({ request: async () => refuse() }, "eth_chainId", use);
  readWallet({} as InjectedProvider, "eth_accounts", use);
  await settled();
  assert.deepEqual(used, []);
  assert.deepEqual(lines.map(({ event, method }) => [event, method]).sort(), [
    ["wallet.read.failed", "eth_accounts"],
    ["wallet.read.failed", "eth_accounts"],
    ["wallet.read.failed", "eth_chainId"],
  ]);
});

test("a wallet's answer is used, and an answer that can't be used is logged", async (t) => {
  const lines = warnings(t);
  const used: unknown[] = [];
  const wallet: InjectedProvider = { request: async ({ method }) => (method === "eth_chainId" ? "0x2105" : ["nope"]) };
  readWallet(wallet, "eth_chainId", (value) => void used.push(value));
  readWallet(wallet, "eth_accounts", refuse);
  await settled();
  assert.deepEqual(used, ["0x2105"]);
  assert.deepEqual(lines, [{ event: "wallet.read.failed", method: "eth_accounts", message: "extension conflict" }]);
});

test("a wallet that refuses a request answers with its message and code", async () => {
  const requests: unknown[] = [];
  const answers: InjectedProvider = { request: async (request) => (requests.push(request), "0x2105") };
  assert.deepEqual(await askWallet(answers, "eth_chainId"), { kind: "ok", value: "0x2105" });
  await askWallet(answers, "wallet_switchEthereumChain", [{ chainId: "0x7a69" }]);
  assert.deepEqual(requests, [
    { method: "eth_chainId" },
    { method: "wallet_switchEthereumChain", params: [{ chainId: "0x7a69" }] },
  ]);

  // A wallet rejects with a plain object as often as with an error.
  const declined = { code: 4001, message: "User rejected the request." };
  const refused = await askWallet({ request: () => Promise.reject(declined) }, "eth_requestAccounts");
  assert.deepEqual(refused, {
    kind: "error",
    error: { code: "REQUEST_FAILED", message: declined.message, cause: declined },
  });
  if (refused.kind !== "error") return assert.fail();
  assert.equal(hasWalletCode(refused.error, WALLET_CODE.unauthorized, WALLET_CODE.rejectedByUser), true);
  assert.equal(hasWalletCode(refused.error, WALLET_CODE.unknownChain), false);

  for (const wallet of [{ request: refuse }, {} as InjectedProvider]) {
    const failed = await askWallet(wallet, "eth_chainId");
    assert.equal(failed.kind === "error" && failed.error.code, "REQUEST_FAILED");
    assert.equal(failed.kind === "error" && hasWalletCode(failed.error, WALLET_CODE.rejectedByUser), false);
  }
});

test("a wallet's accounts are used only when they can be read", () => {
  assert.deepEqual(authorizedAccounts([account.toLowerCase(), other]), { kind: "ok", value: [account, other] });
  assert.deepEqual(authorizedAccounts(null), { kind: "ok", value: [] });
  const unreadable = authorizedAccounts([account, "nope"]);
  assert.equal(unreadable.kind === "error" && unreadable.error.code, "REQUEST_FAILED");

  assert.deepEqual(offersAccount([other, account.toLowerCase()], account), { kind: "ok", value: true });
  assert.deepEqual(offersAccount([other], account), { kind: "ok", value: false });
  assert.deepEqual(offersAccount(null, account), { kind: "ok", value: false });
  assert.equal(offersAccount(["nope", account], account).kind, "error");
});

test("announced accounts that are not all addresses count as no account", (t) => {
  const lines = warnings(t);
  assert.deepEqual(announcedAccounts([account.toLowerCase()]), [account]);
  assert.deepEqual(announcedAccounts([]), []);
  assert.deepEqual(announcedAccounts(undefined), []);
  assert.deepEqual(lines, []);
  // The first account is the active one, so a readable second one must not take its place.
  assert.deepEqual(announcedAccounts(["nope", account]), []);
  assert.deepEqual(announcedAccounts([null]), []);
  assert.deepEqual(
    lines.map(({ event }) => event),
    ["wallet.accounts.invalid", "wallet.accounts.invalid"],
  );
});
