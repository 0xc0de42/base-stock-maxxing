import { present } from "../lib/values.cts";
("use strict");
import {
  Contract,
  JsonRpcSigner,
  ZeroAddress,
  formatEther,
  formatUnits,
  getAddress,
  parseEther,
  parseUnits,
  toQuantity,
} from "ethers";
import { connectFork, showDevAccount, fail } from "./base-fork.cts";

const ERC20 = [
  "function decimals() view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
  "function transfer(address, uint256) returns (bool)",
];

async function main() {
  const [asset, donor, amount, wallet, ...extra] = process.argv.slice(2);
  if (
    !asset ||
    !donor ||
    !amount ||
    extra.length ||
    (asset === "eth" && wallet)
  ) {
    throw new Error(
      "Usage: node scripts/contracts/fund-local.cts <token> <holder> <amount> [wallet]\n" +
        "       node scripts/contracts/fund-local.cts eth <wallet> <amount>",
    );
  }
  const provider = await connectFork();
  if (asset === "eth") {
    const recipient = getAddress(donor);
    const value = parseEther(amount);
    if (recipient === ZeroAddress || value <= 0n)
      throw new Error("Specify a wallet and a positive amount.");
    const signer = await provider.getSigner(0);
    if (recipient === (await signer.getAddress()))
      throw new Error(
        "The deployer already has local ETH. Use a different wallet.",
      );
    const before = await provider.getBalance(recipient);
    const tx = await signer.sendTransaction({ to: recipient, value });
    const receipt = await tx.wait();
    const after = await provider.getBalance(
      recipient,
      present(receipt).blockNumber,
    );
    if (after - before !== value) {
      throw new Error(
        `Transfer ${present(receipt).hash} increased the ETH balance by ${formatEther(after - before)} of the requested ${amount} ETH.`,
      );
    }
    console.log(
      `Funded ${recipient} with ${formatEther(value)} local ETH (${present(receipt).hash}).`,
    );
    return;
  }
  const tokenAddress = getAddress(asset);
  const holder = getAddress(donor);
  const recipient = wallet
    ? getAddress(wallet)
    : await showDevAccount(provider);
  if (
    recipient === holder ||
    recipient === ZeroAddress ||
    holder === ZeroAddress
  ) {
    throw new Error("Use different, nonzero holder and wallet addresses.");
  }
  if ((await provider.getCode(tokenAddress)) === "0x")
    throw new Error(`Token ${tokenAddress} has no code on this fork.`);
  const token = new Contract(tokenAddress, ERC20, provider);
  const decimals = await token.decimals();
  const value = parseUnits(amount, decimals);
  if (value <= 0n) throw new Error("Specify a positive token amount.");
  const holderBalance = await token.balanceOf(holder);
  if (holderBalance < value) {
    throw new Error(
      `Holder has only ${formatUnits(holderBalance, decimals)} units of ${tokenAddress}.`,
    );
  }

  const before: bigint = await token.balanceOf(recipient);
  const holderEth = await provider.getBalance(holder);
  const gasFloor = parseEther("0.01");
  await provider.send("anvil_impersonateAccount", [holder]);
  try {
    if (holderEth < gasFloor)
      await provider.send("anvil_setBalance", [holder, toQuantity(gasFloor)]);
    const transferable = token.connect(new JsonRpcSigner(provider, holder));
    if (
      !(await transferable.getFunction("transfer").staticCall(recipient, value))
    )
      throw new Error("Token transfer returned false.");
    const tx = await transferable.getFunction("transfer")(recipient, value);
    const receipt = await tx.wait();
    const after: bigint = await token.balanceOf(recipient, {
      blockTag: receipt.blockNumber,
    });
    if (after - before !== value) {
      throw new Error(
        `Transfer ${receipt.hash} delivered ${formatUnits(after - before, decimals)} of the requested ${amount} units.`,
      );
    }
    console.log(
      `Funded ${recipient} with ${formatUnits(value, decimals)} units of ${tokenAddress} (${receipt.hash}).`,
    );
    console.log(
      `Token balance after transfer: ${formatUnits(after, decimals)}`,
    );
  } finally {
    try {
      if (holderEth < gasFloor)
        await provider.send("anvil_setBalance", [
          holder,
          toQuantity(holderEth),
        ]);
    } finally {
      await provider.send("anvil_stopImpersonatingAccount", [holder]);
    }
  }
}

main().catch(fail);
