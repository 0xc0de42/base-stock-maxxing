import { Interface, keccak256, type TransactionReceipt } from "ethers";
import { FEE_VAULT_ABI, INDEX_VAULT_ABI } from "../index/abi";
import { ERC20_ABI, EXECUTOR_ABI, VAULT_ABI } from "./abi";
import type { Entry, Reader } from "./journal";
import { checkIndexLaunchReceipt, recoverLaunchReceipt, type LaunchEvidence } from "./launchReceipt";
import { usdtInterface } from "./usdt";
import { sameAddress } from "./units";
import type { BlockRef, TransactionStatus } from "./types";

const erc20 = new Interface([...ERC20_ABI, "event Approval(address indexed owner,address indexed spender,uint256 amount)",
  "event Transfer(address indexed from,address indexed to,uint256 amount)"]);
const vault = new Interface(VAULT_ABI);
const index = new Interface(INDEX_VAULT_ABI);
const feeVault = new Interface(FEE_VAULT_ABI);
const executor = new Interface(EXECUTOR_ABI);
const router = new Interface([
  "event DepositedUsdt(address indexed user,address indexed vault,uint256 shares,uint256 usdtSpent,uint256 usdcSpent)",
  "event RedeemedUsdt(address indexed user,address indexed vault,uint256 shares,uint256 usdtReceived,uint256 usdcReceived)",
  "event QuickBuy(address indexed buyer,address indexed token,uint256 amountIn,uint256 received)",
]);

function verifyFill(reader: Reader, entry: Entry, receipt: TransactionReceipt, data: string): void {
  const { step, target, account } = entry;
  const event = (abi: Interface, name: string) => {
    const topic = abi.getEvent(name)?.topicHash;
    const logs = receipt.logs.filter(l => sameAddress(l.address, target) && l.topics[0] === topic);
    if (logs.length !== 1) throw new Error("Receipt is missing a unique " + name + " event.");
    return abi.decodeEventLog(name, logs[0].data, logs[0].topics);
  };
  const requireMatch = (match: boolean) => {
    if (!match) throw new Error("Transaction mined, but its receipt does not verify the reviewed delivery.");
  };
  switch (step) {
    case "approval": case "reset": {
      const [spender, amount] = erc20.decodeFunctionData("approve", data);
      const fill = event(erc20, "Approval");
      requireMatch(sameAddress(fill.owner, account) && sameAddress(fill.spender, spender) && fill.amount === amount);
      return;
    }
    case "quickBuy": {
      const fill = event(router, "QuickBuy");
      requireMatch(!!entry.fill && sameAddress(fill.buyer, account) && sameAddress(fill.token, entry.fill.token)
        && fill.amountIn === entry.fill.input && fill.received >= entry.fill.minimum);
      return;
    }
    case "depositUsdt": case "redeemUsdt": {
      const deposit = step === "depositUsdt";
      const call = usdtInterface.decodeFunctionData(step, data);
      const fill = event(router, deposit ? "DepositedUsdt" : "RedeemedUsdt");
      requireMatch(sameAddress(fill.user, account) && sameAddress(fill.vault, call[0]) && fill.shares === call[1]
        && (deposit ? fill.usdtSpent <= call[3] && fill.usdcSpent <= call[2] : fill.usdtReceived >= call[2]));
      return;
    }
    case "poolBuy": case "poolSell": {
      const [, , output, , minimum, recipient] = executor.decodeFunctionData("exactInput", data);
      const received = receipt.logs.filter(l => sameAddress(l.address, output) && l.topics[0] === erc20.getEvent("Transfer")?.topicHash)
        .reduce((sum, log) => {
          const transfer = erc20.decodeEventLog("Transfer", log.data, log.topics);
          return sameAddress(transfer.to, recipient) ? sum + BigInt(transfer.amount) : sum;
        }, 0n);
      requireMatch(sameAddress(account, recipient) && minimum > 0n && received >= minimum);
      return;
    }
    case "accumulate": case "retire": {
      if (step === "accumulate") requireMatch(event(vault, "Accumulated").scaleWad === vault.decodeFunctionData("executeAccumulation", data)[0]);
      else requireMatch(event(vault, "Retired").cashUsed === vault.decodeFunctionData("executeRetirement", data)[0]);
      return;
    }
    case "deposit": case "redeem": case "redeemInKind": case "depositInKind": case "depositQuote": case "redeemQuote": {
      const deposit = step.startsWith("deposit"), inKind = step.endsWith("InKind");
      const isIndex = "issuanceModel" in reader.manifest;
      const withFee = isIndex && reader.manifest.executionVersion === 5;
      const abi = withFee ? feeVault : isIndex ? index : vault;
      const call = abi.decodeFunctionData(step === "deposit" ? "depositQuote" : step === "redeem" ? "redeemQuote" : step, data);
      const fill = event(abi, (deposit ? "Deposited" : "Redeemed") + (isIndex ? "" : inKind ? "InKind" : "Quote"));
      requireMatch(sameAddress(fill.holder, account) && fill.shares === call[0]);
      if (withFee) {
        const fee = event(abi, "FeeCharged");
        requireMatch(!inKind && sameAddress(fee.holder, account) && fee.isDeposit === deposit
          && fee.totalFee > 0n && fee.gross > fee.totalFee
          && fee.totalFee === fee.protocolFee + fee.creatorFee + fee.accumulationFee
          && (deposit ? fee.gross === fill.spentQuote : fee.gross === fill.receivedQuote + fee.totalFee));
      }
      if (inKind) {
        if (isIndex) requireMatch(fill.receivedQuote === 0n && fill.amounts.length > 0);
        else {
          requireMatch(fill.amounts.length === call[1].length && fill.amounts.every((amount: bigint, i: number) =>
            deposit ? amount <= call[1][i] : amount >= call[1][i]));
          if (deposit) requireMatch(fill.strategyQuote <= call[2]);
          else {
            // minQuote covers strategy cash plus any settlement-token basket
            // constituent, while the event reports strategy cash separately.
            const deliveredQuote = receipt.logs.filter(log => sameAddress(log.address, reader.manifest.settlementToken)
              && log.topics[0] === erc20.getEvent("Transfer")?.topicHash).reduce((total, log) => {
              const transfer = erc20.decodeEventLog("Transfer", log.data, log.topics);
              return sameAddress(transfer.from, target) && sameAddress(transfer.to, account) ? total + BigInt(transfer.amount) : total;
            }, 0n);
            requireMatch(deliveredQuote >= call[2]);
          }
        }
      } else if (deposit) {
        const spent = isIndex ? fill.spentQuote : fill.spent;
        requireMatch(spent > 0n && spent <= call[1]);
      } else requireMatch((isIndex ? fill.receivedQuote : fill.received) >= call[1] && call[1] > 0n);
      return;
    }
    // Some revenue actions can legitimately transfer zero and emit no event.
    case "claimRevenue": case "claimRewards": case "forwardRevenue": case "forwardNativeRevenue": return;
    case "create": throw new Error("A launch requires registration evidence.");
  }
}

export interface MinedOutcome { status: TransactionStatus; block: BlockRef; evidence?: LaunchEvidence }
export async function verifyOutcome(reader: Reader, entry: Entry, receipt: TransactionReceipt): Promise<MinedOutcome> {
  const { manifest, provider } = reader;
  const [tx, network] = await Promise.all([provider.getTransaction(receipt.hash), provider.getNetwork()]);
  if (!tx || receipt.blockNumber < entry.block.number || tx.hash !== receipt.hash || tx.blockNumber !== receipt.blockNumber || tx.blockHash !== receipt.blockHash
      || !tx.to || !receipt.to || !sameAddress(tx.to, receipt.to) || !sameAddress(tx.from, entry.account)
      || !sameAddress(receipt.from, entry.account) || network.chainId !== BigInt(manifest.chainId) || tx.chainId !== network.chainId
      || (entry.nonce !== undefined && tx.nonce !== entry.nonce) || (receipt.status !== 0 && receipt.status !== 1))
    throw new Error("Waiting for matching transaction and receipt evidence.");
  let status: TransactionStatus = receipt.status === 1 ? "confirmed" : "reverted";
  let evidence: LaunchEvidence | undefined;
  if (!sameAddress(tx.to, entry.target) || tx.value !== entry.value || keccak256(tx.data) !== entry.dataHash) {
    if (entry.nonce === undefined || receipt.hash === entry.hashes[0]) throw new Error("The mined call differs from the reviewed transaction.");
    status = sameAddress(tx.to, tx.from) && tx.data === "0x" && tx.value === 0n ? "cancelled" : "replaced";
  } else if (status === "confirmed") {
    if (entry.step === "create") {
      if (!entry.launch) throw new Error("Missing reviewed launch identity.");
      // The exact calldata hash above commits the reviewed basket, routes, seed and
      // creator minimum. Decode those same terms on first submission and after reload.
      evidence = "issuanceModel" in manifest
        ? await checkIndexLaunchReceipt({ manifest, provider }, receipt, entry.account, entry.launch.vault, tx)
        : await recoverLaunchReceipt({ manifest, provider }, receipt, entry.account, tx);
      if (!sameAddress(evidence.share, entry.launch.share) || !sameAddress(evidence.vault, entry.launch.vault))
        throw new Error("The registered launch differs from the reviewed prediction.");
    } else verifyFill(reader, entry, receipt, tx.data);
  }
  if (evidence) return { status, block: evidence.block, evidence };
  const canonical = await provider.getBlock(receipt.blockNumber);
  if (!canonical?.hash || canonical.hash !== receipt.blockHash || canonical.number !== receipt.blockNumber)
    throw new Error("Waiting for the canonical transaction block.");
  return { status, block: { number: canonical.number, timestamp: canonical.timestamp, hash: canonical.hash }, evidence };
}
