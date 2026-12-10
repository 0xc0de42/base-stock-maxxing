"use strict";
// Disposable-demo integration check: spend every seeded asset and preserve that spend on restart.
import assert = require("node:assert/strict");
import fs = require("node:fs");
import path = require("node:path");
const { Contract, parseUnits } = require("../../frontend/node_modules/ethers");
import { connectFork } from "../../scripts/contracts/base-fork.cts";
import { accounts, assets } from "../../scripts/demo/accounts.cts";
import { validateAccounts } from "../../scripts/demo/funding.cts";
import { TransactionResponse } from "ethers";
(async () => {
  const provider = await connectFork();
  try {
    await validateAccounts(provider);
    const file = path.join(
      process.env.DEMO_STATE_DIR || "/demo",
      "funding-transfer-test.json",
    );
    assert(
      !fs.existsSync(file),
      "Transfer test already executed; use a fresh demo.",
    );
    const wallets = accounts(),
      signer = await provider.getSigner(19),
      receiver = wallets[18].address;
    const receipts = [];
    async function mined(tx: TransactionResponse) {
      for (let attempt = 0; attempt < 100; attempt++) {
        const receipt = await provider.getTransactionReceipt(tx.hash);
        if (receipt) {
          assert.equal(receipt.status, 1);
          return receipt;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error("Transfer receipt timed out.");
    }
    for (const [symbol, asset] of Object.entries(assets)) {
      const amount = parseUnits("1", asset.decimals);
      let tx;
      if ("address" in asset) {
        const token = new Contract(
          asset.address,
          [
            "function transfer(address,uint256) returns(bool)",
            "function balanceOf(address) view returns(uint256)",
          ],
          signer,
        );
        const before = await token.balanceOf(receiver),
          senderBefore = await token.balanceOf(signer.address);
        tx = await token.transfer(receiver, amount);
        const receipt = await mined(tx);
        assert.equal(receipt.status, 1);
        assert.equal(await token.balanceOf(receiver), before + amount);
        assert.equal(
          await token.balanceOf(signer.address),
          senderBefore - amount,
        );
      } else {
        const before = await provider.getBalance(receiver);
        tx = await signer.sendTransaction({ to: receiver, value: amount });
        await mined(tx);
        assert.equal(await provider.getBalance(receiver), before + amount);
      }
      receipts.push({ symbol, hash: tx.hash });
    }
    fs.writeFileSync(file, JSON.stringify(receipts, null, 2));
    console.log("Seeded ETH, USDC, USDT and WETH transfers passed.");
  } finally {
    provider.destroy();
  }
})().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
