import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { servesChain } from "../../../frontend/src/config/liveChain.ts";
import { walletNetwork } from "../../../frontend/src/fusion/live/wallet.ts";
import { readAppConfiguration } from "../../../frontend/src/fusion/shell/appConfiguration.ts";

const address = (n: number) => "0x" + n.toString(16).padStart(40, "0");
const answer = (chainId: number) => ({ configured: true, localWalletRpc: "http://127.0.0.1:8545", manifest: {
  schemaVersion: 1, issuanceModel: "deposit", executionVersion: 2, chainId, deploymentBlock: 34,
  settlementToken: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  contracts: { factory: address(8), implementation: address(9), executor: address(16) } } });

function build(t: TestContext, mode: string | undefined) {
  const before = process.env.NEXT_PUBLIC_FUSION_ENV;
  t.after(() => {
    if (before === undefined) delete process.env.NEXT_PUBLIC_FUSION_ENV;
    else process.env.NEXT_PUBLIC_FUSION_ENV = before;
  });
  if (mode === undefined) delete process.env.NEXT_PUBLIC_FUSION_ENV;
  else process.env.NEXT_PUBLIC_FUSION_ENV = mode;
}

test("the live build opens a deployment on Base and refuses the fork", (t) => {
  build(t, "production");
  const live = readAppConfiguration(answer(8453));
  assert(live.kind === "ok");
  assert.equal(live.value.localWalletRpc, undefined, "a live page never offers a local network");
  const fork = readAppConfiguration(answer(31337));
  assert(fork.kind === "error");
  assert.match(fork.error.message, /Base mainnet \(chain 8453\) only/);
  assert.deepEqual([8453, 31337, 84532, 1].map(servesChain), [true, false, false, false]);
});

test("other builds keep working on the fork", (t) => {
  build(t, undefined);
  assert.equal(readAppConfiguration(answer(31337)).kind, "ok");
  assert.deepEqual([8453, 31337, 84532].map(servesChain), [true, true, false]);
});

test("a wallet without Base can add it, and a fork is offered only with its own address", () => {
  assert.deepEqual(walletNetwork(8453),
    { chainName: "Base", rpcUrls: ["https://mainnet.base.org"], blockExplorerUrls: ["https://basescan.org"] });
  assert.equal(walletNetwork(31337), undefined);
  assert.deepEqual(walletNetwork(31337, "http://127.0.0.1:8545")?.rpcUrls, ["http://127.0.0.1:8545"]);
});

test("no style in the app needs !important", () => {
  const files = (directory: string): string[] => readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? files(join(directory, entry.name)) : /\.(tsx?|css)$/.test(entry.name) ? [join(directory, entry.name)] : []);
  const root = new URL("../../../frontend/", import.meta.url).pathname;
  const used = [...files(join(root, "src")), ...files(join(root, "app"))].filter((file) =>
    /!important|["'`\s]![a-z][a-z-]*-[[\w]/.test(readFileSync(file, "utf8")));
  assert.deepEqual(used, []);
});
