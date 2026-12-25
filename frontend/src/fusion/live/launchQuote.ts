import {
  AbiCoder,
  Contract,
  getCreate2Address,
  Interface,
  JsonRpcProvider,
  keccak256,
  toBeHex,
  ZeroAddress,
} from "ethers";
import type { LiveBackend } from "./backend";
import type { Address, PreparedAction } from "./types";
import { CLANKER_OPTIONS_TYPE } from "./venues/clanker-protocol";
import { sameAddress } from "./units";

const coder = AbiCoder.defaultAbiCoder();
const TAX_SCALE = 100_000_000n;
const ADAPTER = ["function nativeFactory() view returns(address)", "function nativeHook() view returns(address)"];
const LAUNCH_PARAMS =
  "tuple(address creator,tuple(address recipient,address admin,uint16 relativeWeightBps,bool isCreator)[] feeSlots,string tokenName,string tokenSymbol,string tokenContractURI,bytes32 creatorSalt,address quoteToken,uint64 expectedConfigVersion,uint64 deadline,bool metadataEditable,string[] metadataKeys,string[] metadataValues,tuple(uint32 buyTaxRate,uint32 sellTaxRate,uint32 creatorAllocationShare,uint32 burnAllocationShare,uint32 dividendAllocationShare,uint32 integratorAllocationShare,uint256 minimumDividendHolding) taxConfiguration,address creatorFeeRecipient,address integratorFeeRecipient,bool antiSnipeEnabled)";
const NATIVE = new Interface([
  `function createLaunchAndBuy(${LAUNCH_PARAMS} launchParams,tuple(address fundingToken,uint256 amountIn,uint256 minAmountOut,bytes routeData) launchBuyParams) payable returns(address token,bytes32 poolId,uint256 amountOut)`,
  `function launchTokenInitCodeHash(${LAUNCH_PARAMS} launchParams) view returns(bytes32)`,
  "function tokenDeployer() view returns(address)",
  "function launchBuyAdapter() view returns(address)",
  "function tickSpacing() view returns(int24)",
  "function nativeLaunchFee() view returns(uint256)",
]);
const ERC20 = new Interface([
  "function balanceOf(address) view returns(uint256)",
  "function allowance(address,address) view returns(uint256)",
]);
type Overrides = Record<string, { balance?: string; stateDiff?: Record<string, string> }>;

function rpc(backend: LiveBackend): JsonRpcProvider {
  if (!(backend.provider instanceof JsonRpcProvider)) throw new Error("Launch cost quoting needs a JSON-RPC provider.");
  return backend.provider;
}

// ERC-20 balance and allowance mapping slots, found by probing with state overrides.
const slotCache = new Map<string, { balance: number; allowance: number }>();
async function tokenSlots(provider: JsonRpcProvider, token: Address, block: string) {
  const cached = slotCache.get(token.toLowerCase());
  if (cached) return cached;
  const probe = "0x00000000000000000000000000000000000f0510";
  const marker = toBeHex(0x5eed_f00dn, 32);
  const read = async (data: string, slot: string) =>
    BigInt(
      await provider.send("eth_call", [{ to: token, data }, block, { [token]: { stateDiff: { [slot]: marker } } }]),
    );
  // Probe all candidate slots at once; the provider batches the calls.
  const candidates = Array.from({ length: 64 }, (_, s) => s);
  const [balances, allowances] = await Promise.all([
    Promise.all(candidates.map((s) => read(ERC20.encodeFunctionData("balanceOf", [probe]), balanceSlot(probe, s)))),
    Promise.all(
      candidates.map((s) =>
        read(ERC20.encodeFunctionData("allowance", [probe, probe]), allowanceSlot(probe, probe, s)),
      ),
    ),
  ]);
  const balance = balances.findIndex((v) => v === BigInt(marker)),
    allowance = allowances.findIndex((v) => v === BigInt(marker));
  if (balance < 0 || allowance < 0)
    throw new Error("Settlement token storage layout is not supported for launch quoting.");
  const slots = { balance, allowance };
  slotCache.set(token.toLowerCase(), slots);
  return slots;
}
const balanceSlot = (owner: string, slot: number) => keccak256(coder.encode(["address", "uint256"], [owner, slot]));
const allowanceSlot = (owner: string, spender: string, slot: number) =>
  keccak256(coder.encode(["address", "bytes32"], [spender, balanceSlot(owner, slot)]));

/**
 * Smallest reserve-and-creator purchase budget that buys `target` shares in the native launch buy,
 * found by simulating the exact native call the adapter makes for this prepared plan.
 */
export async function quoteLaunchBudget(backend: LiveBackend, plan: PreparedAction, target: bigint): Promise<bigint> {
  const native = plan.nativePlan;
  if (!native) throw new Error("A prepared native launch is required for cost quoting.");
  const provider = rpc(backend),
    manifest = backend.manifest,
    quote = manifest.settlementToken;
  const block = toBeHex(native.block.number),
    at = { blockTag: native.block.number };
  const adapter = new Contract(manifest.contracts.adapter, ADAPTER, provider);
  const [factoryAddress, hook] = await Promise.all([adapter.nativeFactory(at), adapter.nativeHook(at)]);
  const factory = new Contract(factoryAddress, NATIVE, provider);
  const [deployer, buyer, spacing, fee, slots] = await Promise.all([
    factory.tokenDeployer(at),
    factory.launchBuyAdapter(at),
    factory.tickSpacing(at),
    factory.nativeLaunchFee(at),
    tokenSlots(provider, quote, block),
  ]);
  const c = native.launchConfig,
    vault = native.predictedVault;
  const [o] = coder.decode([CLANKER_OPTIONS_TYPE], c.protocolData);
  // Mirrors FusionClankerAdapter._params.
  const params = {
    creator: vault,
    feeSlots: [{ recipient: vault, admin: vault, relativeWeightBps: 10_000, isCreator: false }],
    tokenName: c.name,
    tokenSymbol: c.symbol,
    tokenContractURI: c.metadataURI,
    creatorSalt: keccak256(coder.encode(["address", "bytes32"], [vault, c.salt])),
    quoteToken: quote,
    expectedConfigVersion: o.expectedConfigVersion,
    deadline: c.deadline,
    metadataEditable: o.metadataEditable,
    metadataKeys: [],
    metadataValues: [],
    taxConfiguration: {
      buyTaxRate: o.buyTaxRate,
      sellTaxRate: o.sellTaxRate,
      creatorAllocationShare: TAX_SCALE - o.dividendAllocationShare,
      burnAllocationShare: 0,
      dividendAllocationShare: o.dividendAllocationShare,
      integratorAllocationShare: 0,
      minimumDividendHolding: o.minimumDividendHolding,
    },
    creatorFeeRecipient: vault,
    integratorFeeRecipient: ZeroAddress,
    antiSnipeEnabled: o.antiSnipeEnabled,
  };
  const scoped = keccak256(coder.encode(["address", "bytes32"], [manifest.contracts.adapter, params.creatorSalt]));
  const token = getCreate2Address(deployer, scoped, await factory.launchTokenInitCodeHash(params, at));
  if (!sameAddress(token, native.predictedToken))
    throw new Error("Launch cost quote does not match the prepared token.");
  const route = coder.encode(
    ["tuple(uint8,address,address,address,uint24,int24,address,bytes)[]"],
    [[[2, quote, token, ZeroAddress, 0, spacing, hook, "0x"]]],
  );
  const bought = async (amountIn: bigint): Promise<bigint> => {
    const funded = toBeHex(amountIn, 32);
    const overrides: Overrides = {
      [quote]: {
        stateDiff: {
          [balanceSlot(manifest.contracts.adapter, slots.balance)]: funded,
          [allowanceSlot(manifest.contracts.adapter, buyer, slots.allowance)]: funded,
        },
      },
      [manifest.contracts.adapter]: { balance: toBeHex(BigInt(fee) + 10n ** 18n) },
    };
    const data = NATIVE.encodeFunctionData("createLaunchAndBuy", [
      params,
      { fundingToken: quote, amountIn, minAmountOut: 1n, routeData: route },
    ]);
    const result = await provider.send("eth_call", [
      { from: manifest.contracts.adapter, to: factoryAddress, data, value: toBeHex(fee) },
      block,
      overrides,
    ]);
    return BigInt(NATIVE.decodeFunctionResult("createLaunchAndBuy", result).amountOut);
  };
  // Bracket by powers of ten, then narrow with parallel probes to 0.01% (or one raw unit).
  // Each round is one batched request, which keeps the quote fast behind the app's RPC proxy.
  const unit = 10n ** BigInt((await backend.readToken(quote)).decimals);
  const enough = async (amounts: bigint[]) => (await Promise.all(amounts.map(bought))).map((out) => out >= target);
  const decades = Array.from({ length: 16 }, (_, k) => (unit * 10n ** BigInt(k)) / 1000n).filter((v) => v > 0n);
  const first = (await enough(decades)).indexOf(true);
  if (first < 0) throw new Error("The native pool cannot supply the reserve and creator allocation.");
  let lo = first > 0 ? decades[first - 1] : 0n,
    hi = decades[first];
  while (hi - lo > 1n && (hi - lo) * 10_000n > hi) {
    const points = Array.from({ length: 8 }, (_, i) => lo + ((hi - lo) * BigInt(i + 1)) / 9n).filter(
      (v) => v > lo && v < hi,
    );
    if (!points.length) break;
    const ok = await enough(points);
    const at = ok.indexOf(true);
    if (at >= 0) {
      hi = points[at];
      if (at > 0) lo = points[at - 1];
    } else lo = points[points.length - 1];
  }
  return hi;
}

/** Gas for the prepared launch, with pending approvals (and any missing balance) applied as overrides. */
export async function estimateLaunchGas(
  backend: LiveBackend,
  plan: PreparedAction,
): Promise<{ gas: bigint; cost?: bigint }> {
  const provider = rpc(backend),
    block = toBeHex(plan.binding.block.number);
  const overrides: Overrides = {};
  for (const approval of plan.approvals) {
    if (approval.allowance >= approval.amount && approval.balance >= approval.amount) continue;
    const slots = await tokenSlots(provider, approval.token.address, block);
    const key = approval.token.address;
    overrides[key] = {
      stateDiff: {
        ...overrides[key]?.stateDiff,
        [allowanceSlot(plan.binding.account, approval.spender, slots.allowance)]: toBeHex(approval.amount, 32),
        // Estimate for an unfunded wallet too; the balance blocker is reported separately.
        ...(approval.balance < approval.amount && {
          [balanceSlot(plan.binding.account, slots.balance)]: toBeHex(approval.amount, 32),
        }),
      },
    };
  }
  const tx = {
    from: plan.binding.account,
    to: plan.transaction.to,
    data: plan.transaction.data,
    value: toBeHex(plan.transaction.value),
  };
  const [gas, fees] = await Promise.all([
    provider.send("eth_estimateGas", [tx, block, overrides]),
    provider.getFeeData(),
  ]);
  const unit = fees.maxFeePerGas ?? fees.gasPrice;
  return { gas: BigInt(gas), cost: unit === null ? undefined : BigInt(gas) * unit };
}
