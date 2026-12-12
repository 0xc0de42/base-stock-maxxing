"use strict";
import assert = require("node:assert/strict");
import {
  Contract,
  parseUnits,
  parseEther,
  formatUnits,
  toQuantity,
  JsonRpcProvider,
  JsonRpcSigner,
  ContractTransactionResponse,
} from "ethers";
import { accounts, assets, additionalSeedWallets, type DemoAsset } from "./accounts.cts";
import {
  parseFundingReport,
  type FundingReport,
  type SavedReceipt,
  type FundedAccount,
} from "./records.cts";
interface AccountsProvider {
  send(method: string, params: unknown[]): Promise<unknown>;
}
interface CodeProvider extends AccountsProvider {
  getCode(address: string): Promise<string>;
}
interface FundingReader extends CodeProvider {
  getTransactionReceipt(hash: string): Promise<{
    status: number | null;
    blockHash: string;
    blockNumber: number;
  } | null>;
}
const assetEntries: [string, DemoAsset][] = Object.entries(assets);
const abi = [
  "function balanceOf(address) view returns(uint256)",
  "function decimals() view returns(uint8)",
  "function mint(address,uint256)",
  "function deposit() payable",
  "function masterMinter() view returns(address)",
  "function configureMinter(address,uint256) returns(bool)",
  "function removeMinter(address) returns(bool)",
  "function l2Bridge() view returns(address)",
];
async function validateAccounts(provider: AccountsProvider) {
  const expected = accounts();
  const actual = await provider.send("eth_accounts", []);
  assert(
    Array.isArray(actual) && actual.every((value) => typeof value === "string"),
    "Expected public test accounts from RPC",
  );
  assert.deepEqual(
    actual.slice(0, 20).map((a: string) => a.toLowerCase()),
    expected.map((a: { address: string }) => a.address.toLowerCase()),
    "This preset requires the 20 public test accounts. Use a fresh demo directory/project; existing random-account runs are not migrated.",
  );
  return expected;
}
async function prepareAccounts(provider: CodeProvider) {
  const wallets = await validateAccounts(provider),
    initialization = [];
  // Public test addresses inherit EIP-7702 delegation from Base. Remove it only
  // on this disposable fork so incoming ETH stays in the demo wallet.
  for (const wallet of wallets) {
    const previousCode = await provider.getCode(wallet.address);
    assert(
      previousCode === "0x" || /^0xef0100[0-9a-f]{40}$/i.test(previousCode),
      "Unexpected contract code on a demo account; refusing to replace it.",
    );
    initialization.push({ address: wallet.address, previousCode });
  }
  for (const wallet of wallets) {
    await provider.send("anvil_setCode", [wallet.address, "0x"]);
    assert.equal(await provider.getCode(wallet.address), "0x");
  }
  return initialization;
}
async function walletBalances(provider: JsonRpcProvider, address: string): Promise<Record<string, string>> {
  const balance: Record<string, string> = {};
  for (const [symbol, asset] of assetEntries) {
    const raw = asset.address
      ? await new Contract(asset.address, abi, provider).balanceOf(address)
      : await provider.getBalance(address);
    balance[symbol] = formatUnits(raw, asset.decimals);
  }
  return balance;
}
async function balances(provider: JsonRpcProvider): Promise<FundedAccount[]> {
  const result = [];
  for (const account of await validateAccounts(provider)) {
    result.push({ ...account, balances: await walletBalances(provider, account.address) });
  }
  return result;
}

export function canFundFirstPurchase({ balances }: { balances: Record<string, string> }): boolean {
  return parseUnits(balances.USDC, 6) >= 5_000_000n && parseUnits(balances.ETH, 18) > 0n;
}

export async function additionalBalances(provider: JsonRpcProvider) {
  const result = [];
  for (const { address } of additionalSeedWallets) {
    const balances = await walletBalances(provider, address);
    result.push({ address, balances, canFundFirstPurchase: canFundFirstPurchase({ balances }) });
  }
  return result;
}
async function authority(
  provider: JsonRpcProvider,
  address: string,
  action: (signer: JsonRpcSigner) => Promise<void>,
) {
  const original = await provider.getBalance(address);
  await provider.send("anvil_impersonateAccount", [address]);
  try {
    await provider.send("anvil_setBalance", [
      address,
      toQuantity(parseEther("10")),
    ]);
    return await action(await provider.getSigner(address));
  } finally {
    await provider.send("anvil_setBalance", [address, toQuantity(original)]);
    await provider.send("anvil_stopImpersonatingAccount", [address]);
  }
}
async function fund(provider: JsonRpcProvider): Promise<FundingReport> {
  // Caller must first use connectFork(): loopback, Anvil, chain ID and pinned hash checks.
  const wallets = await validateAccounts(provider);
  const receipts: SavedReceipt[] = [];
  const wait = async (tx: Promise<ContractTransactionResponse>) => {
    const receipt = await (await tx).wait();
    assert(receipt && receipt.status === 1);
    receipts.push({
      hash: receipt.hash,
      blockNumber: receipt.blockNumber,
      blockHash: receipt.blockHash,
    });
  };
  for (const asset of assetEntries
    .map(([, asset]) => asset)
    .filter((asset): asset is DemoAsset & { address: string } =>
      Boolean(asset.address),
    )) {
    assert.notEqual(await provider.getCode(asset.address), "0x");
    assert.equal(
      await new Contract(asset.address, abi, provider).decimals(),
      BigInt(asset.decimals),
    );
    for (const wallet of wallets)
      assert.equal(
        await new Contract(asset.address, abi, provider).balanceOf(
          wallet.address,
        ),
        0n,
        "Fresh preset wallets must have zero token balances; never refill implicitly.",
      );
  }
  console.log("Funding 20 public accounts with USDC, USDT, WETH and ETH.");
  const usdc = new Contract(assets.USDC.address, abi, provider);
  const usdt = new Contract(assets.USDT.address, abi, provider);
  // Local-only privileged calls preserve ERC20 supply accounting and pool reserves.
  await authority(provider, await usdc.masterMinter(), async (master) => {
    const minter = await provider.getSigner(0),
      amount = parseUnits(assets.USDC.amount, 6);
    await wait(
      usdc.connect(master).getFunction("configureMinter")(
        wallets[0].address,
        amount * 20n,
      ),
    );
    try {
      for (const wallet of wallets)
        await wait(
          usdc.connect(minter).getFunction("mint")(wallet.address, amount),
        );
    } finally {
      await wait(
        usdc.connect(master).getFunction("removeMinter")(wallets[0].address),
      );
    }
  });
  await authority(provider, await usdt.l2Bridge(), async (bridge) => {
    for (const wallet of wallets)
      await wait(
        usdt.connect(bridge).getFunction("mint")(
          wallet.address,
          parseUnits(assets.USDT.amount, 6),
        ),
      );
  });
  for (const wallet of wallets) {
    await provider.send("anvil_setBalance", [
      wallet.address,
      toQuantity(parseEther("1101")),
    ]);
    await wait(
      new Contract(
        assets.WETH.address,
        abi,
        await provider.getSigner(wallet.index),
      ).deposit({ value: parseEther(assets.WETH.amount) }),
    );
    await provider.send("anvil_setBalance", [
      wallet.address,
      toQuantity(parseEther(assets.ETH.amount)),
    ]);
  }
  // Commit the final development balance changes into a block before checkpointing.
  await provider.send("evm_mine", []);
  const initial = await balances(provider);
  console.log("Verified initial allocation for all 20 public demo accounts.");
  for (const wallet of initial)
    for (const [symbol, asset] of assetEntries)
      assert.equal(
        parseUnits(wallet.balances[symbol], asset.decimals),
        parseUnits(asset.amount, asset.decimals),
      );
  return { version: 1, assets, initial, receipts };
}
async function verifyFunding(provider: FundingReader, raw: unknown) {
  const report = parseFundingReport(raw);
  assert.deepEqual(report.assets, assets);
  const expected = await validateAccounts(provider);
  for (const wallet of expected)
    assert.equal(
      await provider.getCode(wallet.address),
      "0x",
      "Demo wallet code changed since initialization.",
    );
  assert.equal(report.initial.length, 20);
  for (const [i, wallet] of report.initial.entries()) {
    assert.equal(wallet.address, expected[i].address);
    for (const [symbol, asset] of assetEntries)
      assert.equal(
        parseUnits(wallet.balances[symbol], asset.decimals),
        parseUnits(asset.amount, asset.decimals),
      );
  }
  assert.equal(report.receipts.length, 62);
  for (const saved of report.receipts) {
    const receipt = await provider.getTransactionReceipt(saved.hash);
    assert(
      receipt &&
        receipt.status === 1 &&
        receipt.blockHash === saved.blockHash &&
        receipt.blockNumber === saved.blockNumber,
      "Funding receipt does not match the saved chain.",
    );
  }
}
export { fund, balances, verifyFunding, validateAccounts, prepareAccounts };

/** Called once during fresh bootstrap, after the public test wallets are funded. */
export async function fundAdditionalWallets(provider: JsonRpcProvider): Promise<void> {
  assert.equal((await provider.getNetwork()).chainId, 31337n);
  const donor = await provider.getSigner(19);
  const transferAbi = [
    "function balanceOf(address) view returns(uint256)",
    "function transfer(address,uint256) returns(bool)",
  ];
  for (const wallet of additionalSeedWallets) {
    for (const [address, decimals, amount] of [
      [assets.USDC.address, 6, wallet.usdc],
      [assets.WETH.address, 18, wallet.weth],
    ] as const) {
      const token = new Contract(address, transferAbi, donor);
      const target = parseUnits(amount, decimals);
      const before: bigint = await token.balanceOf(wallet.address);
      if (before < target) {
        const receipt = await (await token.transfer(wallet.address, target - before)).wait();
        assert(receipt && receipt.status === 1, "Additional wallet funding failed");
      }
      assert((await token.balanceOf(wallet.address)) >= target);
    }
    const targetEth = parseEther(wallet.eth);
    if ((await provider.getBalance(wallet.address)) < targetEth)
      await provider.send("anvil_setBalance", [wallet.address, toQuantity(targetEth)]);
    assert(BigInt(await provider.send("eth_getBalance", [wallet.address, "latest"])) >= targetEth);
  }
  await provider.send("evm_mine", []);
}
