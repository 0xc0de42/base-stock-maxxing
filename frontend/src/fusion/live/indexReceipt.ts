import { err, ok } from "@fusion/catalog-contracts";
import type { SeedBatch } from "./strategyReceipt";
import {
  Contract,
  Interface,
  ZeroAddress,
  type AbstractProvider,
  type Result as EventArgs,
  type TransactionReceipt,
  type TransactionResponse,
} from "ethers";
import { vaultFeeQuote } from "../index/feePolicy";
import type { IndexDeployment } from "../index/types";
import {
  FEE_VAULT_FACTORY_ABI,
  FEE_VAULT_ABI,
  INDEX_FACTORY_ABI,
  INDEX_VAULT_ABI,
  STRATEGY_FACTORY_ABI,
  STRATEGY_VAULT_ABI,
} from "../index/abi";
import { checkStrategyFill } from "./strategyReceipt";
import type { StrategyReview } from "./strategyReview";
import { decodeExecutionRoute } from "./executionRoutes";
import { asAddress, hashValue, sameAddress } from "./units";
import type { LaunchEvidence } from "./launchReceipt";
import type { Checked } from "./receiptFailure";
import type { Address } from "./types";

const registry = new Interface(INDEX_FACTORY_ABI);
const vault = new Interface(INDEX_VAULT_ABI);
const feeRegistry = new Interface(FEE_VAULT_FACTORY_ABI);
const feeVault = new Interface(FEE_VAULT_ABI);
const strategyRegistry = new Interface(STRATEGY_FACTORY_ABI);
const strategyVault = new Interface(STRATEGY_VAULT_ABI);
const shareToken = new Interface(["event Transfer(address indexed from,address indexed to,uint256 amount)"]);

/** Match the initial funding event, since a later deposit in this block may already have changed the holdings. */
export async function checkIndexLaunchReceipt({
  reader,
  receipt,
  account,
  predictedVault,
  supplied,
  review,
}: {
  reader: { provider: AbstractProvider; manifest: IndexDeployment; seedBatch?: SeedBatch };
  receipt: TransactionReceipt;
  account: Address;
  predictedVault: Address;
  supplied?: TransactionResponse;
  review?: StrategyReview;
}): Promise<Checked<LaunchEvidence>> {
  const { provider, manifest } = reader,
    { factory } = manifest.contracts;
  const withFee = manifest.executionVersion !== 2;
  const registryAbi = manifest.executionVersion === 6 ? strategyRegistry : withFee ? feeRegistry : registry;
  const vaultAbi = manifest.executionVersion === 6 ? strategyVault : withFee ? feeVault : vault;
  const at = { blockTag: receipt.blockNumber };
  const tx = supplied ?? (await provider.getTransaction(receipt.hash));
  if (
    receipt.status !== 1 ||
    !receipt.to ||
    !sameAddress(receipt.to, factory) ||
    !sameAddress(receipt.from, account) ||
    !tx ||
    tx.hash !== receipt.hash ||
    tx.blockHash !== receipt.blockHash ||
    tx.blockNumber !== receipt.blockNumber ||
    !tx.to ||
    !sameAddress(tx.to, factory) ||
    !sameAddress(tx.from, account) ||
    tx.chainId !== BigInt(manifest.chainId) ||
    tx.value !== 0n
  )
    return err({ code: "CALL_MISMATCH", message: "Index launch transaction identity mismatch." });
  const call = registryAbi.parseTransaction({ data: tx.data });
  if (call?.name !== "createPortfolio")
    return err({ code: "CALL_MISMATCH", message: "Expected an index portfolio creation." });
  const config = call.args[0];
  const unique = (abi: Interface, name: string, address: Address): Checked<EventArgs> => {
    const topic = abi.getEvent(name)?.topicHash;
    const matches = receipt.logs.filter((l) => sameAddress(l.address, address) && l.topics[0] === topic);
    if (matches.length !== 1)
      return err({ code: "EVENT_MISSING", message: "A unique index launch event is required." });
    return ok(abi.decodeEventLog(name, matches[0].data, matches[0].topics));
  };
  const creation = unique(registryAbi, "PortfolioCreated", factory);
  if (creation.kind === "error") return creation;
  const created = creation.value;
  // A later transfer in this block can change balanceOf. The vault's own mint
  // event identifies exactly how many shares the creator received at launch.
  const minting = unique(shareToken, "Transfer", predictedVault);
  if (minting.kind === "error") return minting;
  const mint = minting.value;
  if (mint.from !== ZeroAddress || !sameAddress(mint.to, account) || mint.amount !== created.shares)
    return err({ code: "DELIVERY_MISMATCH", message: "Index launch funding mismatch." });
  const funding = unique(vaultAbi, "Deposited", predictedVault);
  if (funding.kind === "error") return funding;
  const deposited = funding.value;
  const charge = withFee ? unique(vaultAbi, "FeeCharged", predictedVault) : ok(undefined);
  if (charge.kind === "error") return charge;
  const fee = charge.value;
  if (fee && manifest.executionVersion === 5) {
    const expected = vaultFeeQuote(created.spent, config.fees.depositRate, config.fees.accumulationBps);
    if (
      !sameAddress(fee.holder, account) ||
      !fee.isDeposit ||
      fee.gross !== created.spent ||
      fee.totalFee !== expected.total ||
      fee.protocolFee !== expected.protocol ||
      fee.creatorFee !== expected.creator ||
      fee.accumulationFee !== expected.accumulation
    )
      return err({ code: "DELIVERY_MISMATCH", message: "Vault launch fee mismatch." });
  }
  if (
    !sameAddress(created.creator, account) ||
    !sameAddress(created.token, predictedVault) ||
    !sameAddress(created.vault, predictedVault) ||
    created.spent <= 0n ||
    created.spent > config.maxQuote ||
    created.shares !== (BigInt(created.spent) - BigInt(fee?.totalFee ?? 0n)) * 10n ** 12n ||
    !sameAddress(deposited.holder, account) ||
    deposited.shares !== created.shares ||
    deposited.spentQuote !== created.spent ||
    hashValue(deposited.amounts) !== hashValue(config.amounts)
  )
    return err({ code: "DELIVERY_MISMATCH", message: "Index launch funding mismatch." });
  const f = new Contract(factory, registryAbi, provider);
  const v = new Contract(predictedVault, vaultAbi, provider);
  const [predicted, registered, owner, creator, parent, quote, executor, assets] = await Promise.all([
    f.predictVault(account, config.salt, at),
    f.isVault(predictedVault, at),
    f.vaultOf(predictedVault, at),
    v.creator(at),
    v.factory(at),
    v.settlementToken(at),
    v.executor(at),
    v.constituents(at),
  ]);
  if (
    !registered ||
    !sameAddress(predicted, predictedVault) ||
    !sameAddress(owner, predictedVault) ||
    !sameAddress(creator, account) ||
    !sameAddress(parent, factory) ||
    !sameAddress(quote, manifest.settlementToken) ||
    !sameAddress(executor, manifest.contracts.executor) ||
    !assets.length ||
    assets.length > 10 ||
    hashValue(assets) !== hashValue(config.assets)
  )
    return err({ code: "REGISTRATION_MISMATCH", message: "Index registration mismatch." });
  if (withFee) {
    const stored = await v.fees(at);
    if (
      stored.depositRate !== config.fees.depositRate ||
      stored.withdrawalRate !== config.fees.withdrawalRate ||
      stored.accumulationBps !== config.fees.accumulationBps
    )
      return err({ code: "REGISTRATION_MISMATCH", message: "Vault launch fee policy changed." });
    if (manifest.executionVersion === 6) {
      if (strategyRegistry.encodeFunctionData("createPortfolio", call.args) !== tx.data)
        return err({ code: "CALL_MISMATCH", message: "Invalid strategy launch calldata." });
      const fill = await checkStrategyFill({
        context: { provider, manifest, receipt, seedBatch: reader.seedBatch },
        address: predictedVault,
        holder: account,
        shares: created.shares,
        purchase: { kind: "create", weights: call.args[1], limit: config.maxQuote },
        review,
      });
      if (fill.kind === "error") return fill;
    }
  } else {
    const routes = await Promise.all(
      Array.from(assets, async (asset) => decodeExecutionRoute(await v.executionRoute(asset, at))),
    );
    if (routes.some((route, i) => hashValue(route) !== hashValue(decodeExecutionRoute(config.routes[i]))))
      return err({ code: "REGISTRATION_MISMATCH", message: "Index launch routes changed." });
  }
  const block = await provider.getBlock(receipt.blockNumber);
  if (!block?.hash || block.hash !== receipt.blockHash || block.number !== receipt.blockNumber)
    return err({ code: "BLOCK_CHANGED", message: "Index launch receipt block changed." });
  return ok({
    issuanceModel: "deposit",
    vault: asAddress(predictedVault),
    share: asAddress(predictedVault),
    factory,
    account,
    chainId: manifest.chainId,
    hash: receipt.hash,
    block: { number: receipt.blockNumber, hash: block.hash, timestamp: block.timestamp },
  });
}
