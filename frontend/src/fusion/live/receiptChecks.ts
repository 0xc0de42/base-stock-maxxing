import { err, ok } from "@fusion/catalog-contracts";
import { Interface, keccak256, type Result as EventArgs, type TransactionReceipt } from "ethers";
import { indexedVault } from "../../../../packages/fusion-read/src/indexDeployment";
import { FACTORY_INTERFACES, FEE_VAULT_ABI, INDEX_VAULT_ABI } from "../index/abi";
import { ERC20_ABI } from "./abi";
import type { Entry, Reader } from "./journal";
import { checkIndexLaunchReceipt, type LaunchEvidence } from "./launchReceipt";
import type { Checked } from "./receiptFailure";
import { validNonce } from "./receiptLookup";
import { checkStrategyFill } from "./strategyReceipt";
import { verifyVaultWiring } from "../../../../packages/fusion-read/src/vaultWiring";
import { sameAddress } from "./units";
import type { BlockRef, TransactionStatus } from "./types";

const erc20 = new Interface([
  ...ERC20_ABI,
  "event Approval(address indexed owner,address indexed spender,uint256 amount)",
]);
const index = new Interface(INDEX_VAULT_ABI);
const feeVault = new Interface(FEE_VAULT_ABI);

function verifyFill(reader: Reader, entry: Entry, receipt: TransactionReceipt, data: string): Checked<void> {
  const { step, target, account } = entry;
  const event = (abi: Interface, name: string): Checked<EventArgs> => {
    const topic = abi.getEvent(name)?.topicHash;
    const logs = receipt.logs.filter((l) => sameAddress(l.address, target) && l.topics[0] === topic);
    if (logs.length !== 1)
      return err({ code: "EVENT_MISSING", message: "Receipt is missing a unique " + name + " event." });
    return ok(abi.decodeEventLog(name, logs[0].data, logs[0].topics));
  };
  const checkMatch = (match: boolean): Checked<void> =>
    match
      ? ok(undefined)
      : err({
          code: "DELIVERY_MISMATCH",
          message: "Transaction mined, but its receipt does not verify the reviewed delivery.",
        });
  switch (step) {
    case "approval":
    case "reset": {
      const [spender, amount] = erc20.decodeFunctionData("approve", data);
      const approval = event(erc20, "Approval");
      if (approval.kind === "error") return approval;
      const fill = approval.value;
      return checkMatch(
        sameAddress(fill.owner, account) && sameAddress(fill.spender, spender) && fill.amount === amount,
      );
    }
    case "deposit":
    case "redeem":
    case "redeemInKind": {
      const deposit = step === "deposit",
        inKind = step === "redeemInKind";
      const withFee = reader.manifest.executionVersion === 5;
      const abi = withFee ? feeVault : index;
      const call = abi.decodeFunctionData(deposit ? "depositQuote" : inKind ? step : "redeemQuote", data);
      const delivery = event(abi, deposit ? "Deposited" : "Redeemed");
      if (delivery.kind === "error") return delivery;
      const fill = delivery.value;
      const delivered = checkMatch(sameAddress(fill.holder, account) && fill.shares === call[0]);
      if (delivered.kind === "error") return delivered;
      if (withFee) {
        const charge = event(abi, "FeeCharged");
        if (charge.kind === "error") return charge;
        const fee = charge.value;
        const charged = checkMatch(
          !inKind &&
            sameAddress(fee.holder, account) &&
            fee.isDeposit === deposit &&
            fee.totalFee > 0n &&
            fee.gross > fee.totalFee &&
            fee.totalFee === fee.protocolFee + fee.creatorFee + fee.accumulationFee &&
            (deposit ? fee.gross === fill.spentQuote : fee.gross === fill.receivedQuote + fee.totalFee),
        );
        if (charged.kind === "error") return charged;
      }
      if (inKind) return checkMatch(fill.receivedQuote === 0n && fill.amounts.length > 0);
      if (deposit) return checkMatch(fill.spentQuote > 0n && fill.spentQuote <= call[1]);
      return checkMatch(fill.receivedQuote >= call[1] && call[1] > 0n);
    }
    case "create":
      return err({ code: "REVIEW_MISMATCH", message: "A launch requires registration evidence." });
  }
}

export interface MinedOutcome {
  status: TransactionStatus;
  block: BlockRef;
  evidence?: LaunchEvidence;
}
/** A refused receipt is an error to handle. A failed RPC read rejects, so that the caller can retry it. */
export async function verifyOutcome(
  reader: Reader,
  entry: Entry,
  receipt: TransactionReceipt,
): Promise<Checked<MinedOutcome>> {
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
    return err({
      code: "WAITING_FOR_EVIDENCE",
      message: "Waiting for matching transaction and receipt evidence.",
    });
  let status: TransactionStatus = receipt.status === 1 ? "confirmed" : "reverted";
  let evidence: LaunchEvidence | undefined;
  if (!sameAddress(tx.to, entry.target) || tx.value !== entry.value || keccak256(tx.data) !== entry.dataHash) {
    if (entry.nonce === undefined || receipt.hash === entry.hashes[0])
      return err({ code: "CALL_MISMATCH", message: "The mined call differs from the reviewed transaction." });
    status = sameAddress(tx.to, tx.from) && tx.data === "0x" && tx.value === 0n ? "cancelled" : "replaced";
  } else if (status === "confirmed") {
    const review = entry.terms;
    if (review || manifest.executionVersion === 6) {
      if (
        !review ||
        (manifest.executionVersion === 6) !== !!review.weights ||
        manifest.executionVersion === 2 ||
        entry.value !== 0n ||
        review.quoteBlock.number > entry.block.number ||
        (entry.step !== "approval" && (entry.step !== review.kind || !sameAddress(review.target, entry.target))) ||
        (await provider.getBlock(review.quoteBlock.number))?.hash !== review.quoteBlock.hash ||
        (await provider.getBlock(entry.block.number))?.hash !== entry.block.hash
      )
        return err({ code: "REVIEW_MISMATCH", message: "Missing or replaced strategy review block." });
      // A deployment can be replaced after the transaction. Its vaults then have no preview to verify.
      const indexed = indexedVault(manifest);
      if (indexed) await verifyVaultWiring(provider, indexed, receipt.blockNumber);
      if (entry.step === "create") {
        const [creation] = FACTORY_INTERFACES[manifest.executionVersion].decodeFunctionData("createPortfolio", tx.data);
        if (
          entry.intentId !== creation.salt ||
          creation.deadline !== BigInt(entry.expiresAt) ||
          creation.maxQuote !== review.maxUsdc
        )
          return err({ code: "CALL_MISMATCH", message: "Strategy launch intent mismatch." });
      } else if (entry.step === "deposit" || entry.step === "redeem") {
        const method = entry.step === "deposit" ? "depositQuote" : "redeemQuote";
        const args = feeVault.decodeFunctionData(method, tx.data);
        if (
          feeVault.encodeFunctionData(method, args) !== tx.data ||
          args[2] !== BigInt(entry.expiresAt) ||
          (entry.step === "deposit" && args[1] !== review.maxUsdc)
        )
          return err({ code: "CALL_MISMATCH", message: "The strategy trade does not match the reviewed limits." });
        const fill = await checkStrategyFill({
          context: { manifest, provider, receipt },
          address: entry.target,
          holder: entry.account,
          shares: args[0],
          purchase: { kind: entry.step, limit: args[1] },
          review,
        });
        if (fill.kind === "error") return fill;
      } else if (
        entry.step !== "approval" ||
        review.kind === "redeem" ||
        !sameAddress(entry.target, manifest.settlementToken) ||
        erc20.encodeFunctionData("approve", [review.target, review.maxUsdc]) !== tx.data
      ) {
        return err({ code: "CALL_MISMATCH", message: "Strategy approval does not match the reviewed purchase." });
      }
    }
    if (entry.step === "create") {
      if (!entry.launch) return err({ code: "REVIEW_MISMATCH", message: "Missing reviewed launch identity." });
      // The exact calldata hash above commits the reviewed basket, routes, seed and
      // creator minimum. Decode those same terms on first submission and after reload.
      const launch = await checkIndexLaunchReceipt({
        reader: { manifest, provider },
        receipt,
        account: entry.account,
        predictedVault: entry.launch.vault,
        supplied: tx,
        review,
      });
      if (launch.kind === "error") return launch;
      evidence = launch.value;
      if (!sameAddress(evidence.share, entry.launch.share) || !sameAddress(evidence.vault, entry.launch.vault))
        return err({
          code: "REVIEW_MISMATCH",
          message: "The registered launch differs from the reviewed prediction.",
        });
    } else if (!review || entry.step === "approval") {
      const fill = verifyFill(reader, entry, receipt, tx.data);
      if (fill.kind === "error") return fill;
    }
  }
  const canonical = evidence?.block ?? (await provider.getBlock(receipt.blockNumber));
  if (!canonical?.hash || canonical.hash !== receipt.blockHash || canonical.number !== receipt.blockNumber)
    return err({ code: "WAITING_FOR_EVIDENCE", message: "Waiting for the canonical transaction block." });
  // Immediate receipts skip pending nonce discovery. Save the verified nonce with the block for reorg recovery.
  entry.nonce = tx.nonce;
  return ok({
    status,
    block: { number: canonical.number, timestamp: canonical.timestamp, hash: canonical.hash },
    evidence,
  });
}
