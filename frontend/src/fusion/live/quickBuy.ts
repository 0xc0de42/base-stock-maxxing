import { AbiCoder, Contract, Interface, type TransactionReceipt } from "ethers";
import { VAULT_ABI, ERC20_ABI } from "./abi";
import type { LiveBackend } from "./backend";
import { requireExecution } from "./deployment";
import { journalScope } from "./journal";
import { trackedTransaction } from "./recovery";
import { resolveQuickBuyRoute } from "./quickBuyRoutes";
import type { Address, BlockRef, Hex, Progress, UnsignedCall } from "./types";
import { asAddress, errorMessage, hashValue, minOutput, requireRaw, sameAddress } from "./units";

export interface QuickBuyInput {
  account: Address;
  token: Address;
  amountIn: bigint;
  slippageBps: number;
}

export interface QuickBuyProgress extends Progress {
  kind: "approval" | "swap" | "settlement";
  expectedOut?: bigint;
  minOut?: bigint;
  decimals?: number;
  received?: bigint;
  route?: string;
}

const vaultEvents = new Interface(VAULT_ABI);
const depositedTopic = vaultEvents.getEvent("DepositedQuote")!.topicHash;
const erc20 = new Interface(ERC20_ABI);
const routerEvents = new Interface([
  "event QuickBuy(address indexed buyer,address indexed token,uint256 amountIn,uint256 received)",
]);
const fillTopic = routerEvents.getEvent("QuickBuy")!.topicHash;
const quoteLifetime = 120;
const active = new Set<string>();

/** The reviewed router measures the buyer's token balance before and after this swap. */
function receivedInSwap(receipt: TransactionReceipt, router: Address, input: QuickBuyInput): bigint {
  const fills = receipt.logs.filter((log) => sameAddress(log.address, router) && log.topics[0] === fillTopic);
  if (fills.length !== 1) return 0n;
  const fill = routerEvents.decodeEventLog("QuickBuy", fills[0].data, fills[0].topics);
  return sameAddress(fill.buyer, input.account) &&
    sameAddress(fill.token, input.token) &&
    fill.amountIn === input.amountIn
    ? fill.received
    : 0n;
}

export async function runQuickBuy(
  backend: LiveBackend,
  input: QuickBuyInput,
  onProgress: (p: QuickBuyProgress) => void = () => {},
  isCurrent: (scope?: string) => boolean = () => true,
) {
  const account = asAddress(input.account),
    token = asAddress(input.token);
  const amountIn = requireRaw(input.amountIn),
    { slippageBps } = input;
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 2000)
    throw new Error("Invalid Quick Buy slippage");
  const { provider, manifest } = backend;
  requireExecution(manifest);
  const chain = manifest.chainId,
    deployment = hashValue(manifest);
  const key = await journalScope(backend, account);
  if (active.has(key)) throw new Error("Another Quick Buy is already in progress");
  active.add(key);
  const current = (scope = key) => {
    if (scope !== key || !isCurrent(scope) || deployment !== hashValue(backend.manifest))
      throw new Error("Quick Buy stopped because the wallet or deployment changed.");
  };
  async function block(minimum = 0): Promise<BlockRef> {
    current();
    const [network, head] = await Promise.all([provider.getNetwork(), provider.getBlock("latest")]);
    if (network.chainId !== BigInt(chain)) throw new Error("Quick Buy RPC network changed.");
    const latest = head && head.number < minimum ? await provider.getBlock(minimum) : head;
    if (!latest?.hash || latest.number < minimum)
      throw new Error("RPC is behind the confirmed approval. Refresh before buying.");
    return { number: latest.number, hash: latest.hash, timestamp: latest.timestamp };
  }
  async function readRpc<T>(source: "Quote RPC" | "Wallet RPC", read: () => Promise<T>): Promise<T> {
    current();
    try {
      return await read();
    } catch (error) {
      if (/RPC endpoint returned too many errors/i.test(errorMessage(error))) {
        throw new Error(`${source} is temporarily unavailable. Select Buy to try again.`);
      }
      throw error;
    }
  }
  async function quote(minimumBlock = 0) {
    return readRpc("Quote RPC", async () => {
      onProgress({ kind: "swap", stage: "validating", message: "Finding an executable quote…" });
      const at = await block(minimumBlock);
      const expiresWall = Date.now() + quoteLifetime * 1000;
      const route = await resolveQuickBuyRoute(
        provider,
        manifest,
        token,
        account,
        amountIn,
        at,
        backend.deployments,
        backend,
      );
      if ((await provider.getBlock(at.number))?.hash !== at.hash)
        throw new Error("Quote block reorganized. Request a fresh Quick Buy.");
      current();
      return { at, route, expiresWall };
    });
  }
  async function send(
    call: UnsignedCall,
    at: BlockRef,
    expires: number,
    expiresWall: number,
    progress: QuickBuyProgress,
  ) {
    const tx = { ...call, from: account, chainId: chain };
    const signer = await readRpc("Wallet RPC", async () => {
      onProgress({ kind: progress.kind, stage: "validating", message: "Checking the quoted block with your wallet…" });
      const signer = await backend.signerForAccount(account, chain);
      const walletBlock = await signer.provider?.getBlock(at.number);
      if (!walletBlock?.hash)
        throw new Error("Wallet RPC does not recognize the quoted deployment block. Refresh before buying.");
      if (walletBlock.hash !== at.hash)
        throw new Error(
          `Wallet fork mismatch at block ${at.number}. Select the app’s RPC in your wallet, then select Buy again.`,
        );
      return signer;
    });
    const gas = await provider.estimateGas(tx);
    const latest = await block(at.number);
    if (latest.timestamp >= expires || (await provider.getBlock(at.number))?.hash !== at.hash)
      throw new Error("Quick Buy quote expired or reorganized. Request a fresh quote.");

    current();
    if (Date.now() >= expiresWall) throw new Error("Quick Buy quote expired. Request a fresh quote.");
    onProgress(progress);
    const step =
      progress.kind === "approval"
        ? "approval"
        : progress.kind === "settlement"
          ? "claimRevenue"
          : call.data.startsWith(vaultEvents.getFunction("depositQuote")?.selector ?? "invalid")
            ? "depositQuote"
            : "quickBuy";
    return trackedTransaction(
      backend,
      {
        account,
        step,
        block: at,
        expiresAt: expires,
        call,
        review: hashValue([deployment, input, call, at]),
        ...(step === "quickBuy" && progress.minOut && { fill: { token, input: amountIn, minimum: progress.minOut } }),
      },
      signer,
      (p) => onProgress({ ...p, kind: progress.kind }),
      (scope) => {
        current(scope);
        if (Date.now() >= expiresWall) throw new Error("Quick Buy quote expired. Request a fresh quote.");
      },
      gas + gas / 5n,
    );
  }
  try {
    current();
    // Collection is permissionless and pays the vault, never the buyer. Settle once,
    // then obtain the first share quote from the newly accounted backing.
    if (backend.nativeIssuanceSettlement) {
      const at = await block();
      const settlement = await readRpc("Quote RPC", () => backend.nativeIssuanceSettlement(token, at));
      if (settlement) {
        const cash = new Contract(manifest.settlementToken, ERC20_ABI, provider);
        if ((await cash.balanceOf(account, { blockTag: at.number })) < amountIn)
          throw new Error("Insufficient USDC balance for Quick Buy.");
        await provider.call({ ...settlement, from: account, blockTag: at.number });
        const receipt = await send(settlement, at, at.timestamp + quoteLifetime, Date.now() + quoteLifetime * 1000, {
          kind: "settlement",
          stage: "writing",
          message: "Confirm collecting pending portfolio fees. This uses network gas and does not spend your USDC.",
        });
        if (!receipt.to || !sameAddress(receipt.to, settlement.to) || !sameAddress(receipt.from, account))
          throw new Error("Portfolio fee collection receipt does not match the wallet request.");
        onProgress({
          kind: "settlement",
          stage: "success",
          transactionStatus: "confirmed",
          hash: receipt.hash,
          message: "Portfolio fees collected. Preparing a fresh share quote…",
        });
        await block(receipt.blockNumber);
      }
    }
    let { at, route, expiresWall } = await quote();
    const firstMin = minOutput(route.expectedOut, slippageBps);
    const usdc = new Contract(manifest.settlementToken, ERC20_ABI, provider);
    const overrides = { blockTag: at.number };
    onProgress({ kind: "swap", stage: "validating", message: "Checking USDC balance and allowance…" });
    const [balance, allowance] = await Promise.all([
      usdc.balanceOf(account, overrides),
      usdc.allowance(account, route.spender, overrides),
    ]);
    if (balance < amountIn) throw new Error("Insufficient USDC balance for Quick Buy.");
    if (allowance < amountIn) {
      const approval: UnsignedCall = {
        to: manifest.settlementToken,
        data: erc20.encodeFunctionData("approve", [route.spender, amountIn]) as Hex,
        value: 0n,
      };
      if (!(await usdc.approve.staticCall(route.spender, amountIn, { from: account })))
        throw new Error("USDC approval simulation failed.");
      const receipt = await send(approval, at, at.timestamp + quoteLifetime, expiresWall, {
        kind: "approval",
        stage: "approving",
        expectedOut: route.expectedOut,
        minOut: firstMin,
        decimals: route.decimals,
        route: route.label,
      });
      onProgress({ kind: "approval", stage: "success", transactionStatus: "confirmed", hash: receipt.hash });
      if (!receipt.to || !sameAddress(receipt.to, manifest.settlementToken) || !sameAddress(receipt.from, account))
        throw new Error("Approval receipt does not match the wallet request.");
      const previousRoute = route;
      ({ at, route, expiresWall } = await quote(receipt.blockNumber));
      if ((await provider.getBlock(receipt.blockNumber))?.hash !== receipt.blockHash)
        throw new Error("Approval block changed. Review the allowance before buying again.");
      if (
        !sameAddress(route.spender, previousRoute.spender) ||
        previousRoute.buildTransaction(1n, at.timestamp + quoteLifetime).data !==
          route.buildTransaction(1n, at.timestamp + quoteLifetime).data
      )
        throw new Error("Swap route changed after approval. Request a fresh Quick Buy.");
      if ((await usdc.allowance(account, route.spender, { blockTag: at.number })) < amountIn)
        throw new Error("USDC allowance is still insufficient after approval.");
    }
    if (route.expectedOut < firstMin)
      throw new Error("Price moved beyond your slippage limit. Request a fresh Quick Buy.");
    const freshMin = minOutput(route.expectedOut, slippageBps);
    const minOut = freshMin > firstMin ? freshMin : firstMin;
    const deadline = at.timestamp + quoteLifetime;
    const call = route.buildTransaction(minOut, deadline);
    const details = { decimals: route.decimals, route: route.label, expectedOut: route.expectedOut, minOut };
    if (!sameAddress(call.to, route.spender) || call.value !== 0n)
      throw new Error("Swap does not match the approved router and USDC input.");
    onProgress({ ...details, kind: "swap", stage: "simulating" });
    const simulated = await provider.call({ ...call, from: account, blockTag: at.number });
    const simulatedAmount: bigint = AbiCoder.defaultAbiCoder().decode(["uint256"], simulated)[0];
    if (route.kind === "issuance" ? simulatedAmount > amountIn : simulatedAmount < minOut)
      throw new Error("Swap simulation is below the minimum output.");
    const receipt = await send(call, at, deadline, expiresWall, { ...details, kind: "swap", stage: "writing" });
    let received = 0n,
      spent = amountIn;
    if (route.kind === "issuance") {
      const logs = receipt.logs.filter((log) => sameAddress(log.address, call.to) && log.topics[0] === depositedTopic);
      if (logs.length === 1) {
        const fill = vaultEvents.decodeEventLog("DepositedQuote", logs[0].data, logs[0].topics);
        if (sameAddress(fill.holder, account) && fill.spent <= amountIn && fill.shares === minOut) {
          received = fill.shares;
          spent = fill.spent;
        }
      }
    } else received = receivedInSwap(receipt, call.to, { account, token, amountIn, slippageBps });
    if (!receipt.to || !sameAddress(receipt.to, call.to) || !sameAddress(receipt.from, account) || received < minOut) {
      const message = "Swap mined, but the wallet receipt does not verify the minimum token delivery.";
      onProgress({ ...details, kind: "swap", stage: "failed", hash: receipt.hash, message });
      throw new Error(message);
    }
    onProgress({
      ...details,
      kind: "swap",
      stage: "success",
      hash: receipt.hash,
      received,
      transactionStatus: "confirmed",
    });
    return {
      hash: receipt.hash,
      blockNumber: receipt.blockNumber,
      received,
      decimals: route.decimals,
      spent,
      refund: amountIn - spent,
      issuance: route.kind === "issuance",
    };
  } finally {
    active.delete(key);
  }
}
