import { Interface, keccak256, type TransactionReceipt } from "ethers";
import { FEE_VAULT_ABI, INDEX_VAULT_ABI, STRATEGY_FACTORY_ABI } from "../index/abi";
import { ERC20_ABI } from "./abi";
import type { Entry, Reader } from "./journal";
import { checkIndexLaunchReceipt, type LaunchEvidence } from "./launchReceipt";
import { validNonce } from "./receiptLookup";
import { checkStrategyFill } from "./strategyReceipt";
import { verifyStrategyWiring } from "../../../../packages/fusion-read/src/strategyWiring";
import { sameAddress } from "./units";
import type { BlockRef, TransactionStatus } from "./types";

const erc20 = new Interface([
  ...ERC20_ABI,
  "event Approval(address indexed owner,address indexed spender,uint256 amount)",
]);
const index = new Interface(INDEX_VAULT_ABI);
const feeVault = new Interface(FEE_VAULT_ABI);
const strategyFactory = new Interface(STRATEGY_FACTORY_ABI);

function verifyFill(reader: Reader, entry: Entry, receipt: TransactionReceipt, data: string): void {
  const { step, target, account } = entry;
  const event = (abi: Interface, name: string) => {
    const topic = abi.getEvent(name)?.topicHash;
    const logs = receipt.logs.filter((l) => sameAddress(l.address, target) && l.topics[0] === topic);
    if (logs.length !== 1) throw new Error("Receipt is missing a unique " + name + " event.");
    return abi.decodeEventLog(name, logs[0].data, logs[0].topics);
  };
  const requireMatch = (match: boolean) => {
    if (!match) throw new Error("Transaction mined, but its receipt does not verify the reviewed delivery.");
  };
  switch (step) {
    case "approval":
    case "reset": {
      const [spender, amount] = erc20.decodeFunctionData("approve", data);
      const fill = event(erc20, "Approval");
      requireMatch(sameAddress(fill.owner, account) && sameAddress(fill.spender, spender) && fill.amount === amount);
      return;
    }
    case "deposit":
    case "redeem":
    case "redeemInKind": {
      const deposit = step === "deposit",
        inKind = step === "redeemInKind";
      const withFee = reader.manifest.executionVersion === 5;
      const abi = withFee ? feeVault : index;
      const call = abi.decodeFunctionData(deposit ? "depositQuote" : inKind ? step : "redeemQuote", data);
      const fill = event(abi, deposit ? "Deposited" : "Redeemed");
      requireMatch(sameAddress(fill.holder, account) && fill.shares === call[0]);
      if (withFee) {
        const fee = event(abi, "FeeCharged");
        requireMatch(
          !inKind &&
            sameAddress(fee.holder, account) &&
            fee.isDeposit === deposit &&
            fee.totalFee > 0n &&
            fee.gross > fee.totalFee &&
            fee.totalFee === fee.protocolFee + fee.creatorFee + fee.accumulationFee &&
            (deposit ? fee.gross === fill.spentQuote : fee.gross === fill.receivedQuote + fee.totalFee),
        );
      }
      if (inKind) requireMatch(fill.receivedQuote === 0n && fill.amounts.length > 0);
      else if (deposit) requireMatch(fill.spentQuote > 0n && fill.spentQuote <= call[1]);
      else requireMatch(fill.receivedQuote >= call[1] && call[1] > 0n);
      return;
    }
    case "create":
      throw new Error("A launch requires registration evidence.");
  }
}

export interface MinedOutcome {
  status: TransactionStatus;
  block: BlockRef;
  evidence?: LaunchEvidence;
}
export async function verifyOutcome(reader: Reader, entry: Entry, receipt: TransactionReceipt): Promise<MinedOutcome> {
  const { manifest, provider } = reader;
  const [tx, network] = await Promise.all([provider.getTransaction(receipt.hash), provider.getNetwork()]);
  if (
    !tx ||
    receipt.blockNumber < entry.block.number ||
    tx.hash !== receipt.hash ||
    tx.blockNumber !== receipt.blockNumber ||
    tx.blockHash !== receipt.blockHash ||
    !tx.to ||
    !receipt.to ||
    !sameAddress(tx.to, receipt.to) ||
    !sameAddress(tx.from, entry.account) ||
    !sameAddress(receipt.from, entry.account) ||
    network.chainId !== BigInt(manifest.chainId) ||
    tx.chainId !== network.chainId ||
    !validNonce(tx.nonce) ||
    (entry.nonce !== undefined && tx.nonce !== entry.nonce) ||
    (receipt.status !== 0 && receipt.status !== 1)
  )
    throw new Error("Waiting for matching transaction and receipt evidence.");
  let status: TransactionStatus = receipt.status === 1 ? "confirmed" : "reverted";
  let evidence: LaunchEvidence | undefined;
  if (!sameAddress(tx.to, entry.target) || tx.value !== entry.value || keccak256(tx.data) !== entry.dataHash) {
    if (entry.nonce === undefined || receipt.hash === entry.hashes[0])
      throw new Error("The mined call differs from the reviewed transaction.");
    status = sameAddress(tx.to, tx.from) && tx.data === "0x" && tx.value === 0n ? "cancelled" : "replaced";
  } else if (status === "confirmed") {
    if (manifest.executionVersion === 6) {
      const review = entry.strategy;
      if (
        !review ||
        entry.value !== 0n ||
        review.quoteBlock.number > entry.block.number ||
        (entry.step !== "approval" && (entry.step !== review.kind || !sameAddress(review.target, entry.target))) ||
        (await provider.getBlock(review.quoteBlock.number))?.hash !== review.quoteBlock.hash ||
        (await provider.getBlock(entry.block.number))?.hash !== entry.block.hash
      )
        throw new Error("Missing or replaced strategy review block.");
      await verifyStrategyWiring(provider, manifest, receipt.blockNumber);
      if (entry.step === "create") {
        const [creation] = strategyFactory.decodeFunctionData("createPortfolio", tx.data);
        if (
          entry.intentId !== creation.salt ||
          creation.deadline !== BigInt(entry.expiresAt) ||
          creation.maxQuote !== review.maxUsdc
        )
          throw new Error("Strategy launch intent mismatch.");
      } else if (entry.step === "deposit" || entry.step === "redeem") {
        const method = entry.step === "deposit" ? "depositQuote" : "redeemQuote";
        const args = feeVault.decodeFunctionData(method, tx.data);
        if (
          feeVault.encodeFunctionData(method, args) !== tx.data ||
          args[2] !== BigInt(entry.expiresAt) ||
          (entry.step === "deposit" && args[1] !== review.maxUsdc)
        )
          throw new Error("The strategy trade does not match the reviewed limits.");
        await checkStrategyFill(
          { manifest, provider, receipt },
          entry.target,
          entry.account,
          args[0],
          { kind: entry.step, limit: args[1] },
          review,
        );
      } else if (
        entry.step !== "approval" ||
        review.kind === "redeem" ||
        !sameAddress(entry.target, manifest.settlementToken) ||
        erc20.encodeFunctionData("approve", [review.target, review.maxUsdc]) !== tx.data
      ) {
        throw new Error("Strategy approval does not match the reviewed purchase.");
      }
    }
    if (entry.step === "create") {
      if (!entry.launch) throw new Error("Missing reviewed launch identity.");
      // The exact calldata hash above commits the reviewed basket, routes, seed and
      // creator minimum. Decode those same terms on first submission and after reload.
      evidence = await checkIndexLaunchReceipt(
        { manifest, provider },
        receipt,
        entry.account,
        entry.launch.vault,
        tx,
        entry.strategy,
      );
      if (!sameAddress(evidence.share, entry.launch.share) || !sameAddress(evidence.vault, entry.launch.vault))
        throw new Error("The registered launch differs from the reviewed prediction.");
    } else if (manifest.executionVersion !== 6 || entry.step === "approval")
      verifyFill(reader, entry, receipt, tx.data);
  }
  const canonical = evidence?.block ?? (await provider.getBlock(receipt.blockNumber));
  if (!canonical?.hash || canonical.hash !== receipt.blockHash || canonical.number !== receipt.blockNumber)
    throw new Error("Waiting for the canonical transaction block.");
  // Immediate receipts skip pending nonce discovery. Save the verified nonce with the block for reorg recovery.
  entry.nonce = tx.nonce;
  return {
    status,
    block: { number: canonical.number, timestamp: canonical.timestamp, hash: canonical.hash },
    evidence,
  };
}
