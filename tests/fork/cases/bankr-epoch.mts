import { decodedEvent } from "../../helpers/event-log.cts";
import { getAddress } from "ethers";
import { recordValue } from "../../helpers/assert-values.cts";
import { present } from "../../../scripts/lib/values.cts";
import assert from "node:assert/strict";
import {
  AbiCoder,
  Addressable,
  Contract,
  JsonRpcSigner,
  ZeroAddress,
  parseEther,
} from "ethers";
import { ForkContext } from "./fixture.mts";

// The pinned oracle's verifiable creation transaction supplies its init code.
// Rebuild its original constructor arguments from chain before appending a row.
const oracleCreation =
  "0x5ae6473929190311a229996f16a4b2fbfd4eab05213cd6679ce2e19582cd85e8";
const router = "0x2626664c2603336E57B271c5C0b26F421741e481";
const weth = "0x4200000000000000000000000000000000000006";
const cbBtc = "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf";
const oldOracleAbi = [
  "function assets() view returns(address[])",
  "function v3Factory() view returns(address)",
  "function sequencerUptimeFeed() view returns(address)",
  "function TWAP_WINDOW() view returns(uint32)",
  "function SPOT_GUARD_TICKS() view returns(uint24)",
  "function DEPTH_CAP_BPS() view returns(uint16)",
  "function SEQUENCER_GRACE() view returns(uint32)",
  "function referencesHash(address) view returns(bytes32)",
  "function referenceOf(address) view returns(tuple(address asset,address feed,uint32 maxAge,address pool,uint128 minLiquidity))",
];
const hop =
  "tuple(address,address,tuple(address,address,uint24,int24,address))";
const route = "tuple(address quote,uint96 pileFloor," + hop + "[] hops)";
const epochAbi = [
  "function holderLeg() view returns(address)",
  "function activationFloor(uint8) view returns(uint256)",
  "function rewardStreamSecs() view returns(uint32)",
  "function syncBnkr()",
  "function reconcile()",
];
const erc = [
  "function balanceOf(address) view returns(uint256)",
  "function decimals() view returns(uint8)",
  "event Transfer(address indexed from,address indexed to,uint256 value)",
];

async function newReferences(
  qa: ForkContext,
  refs: string | Addressable,
  signer: JsonRpcSigner,
) {
  const { rpc } = qa;
  const original = new Contract(refs, oldOracleAbi, rpc);
  const [deployment, creation, factory, sequencer, assets, ...settings] =
    await Promise.all([
      rpc.getTransactionReceipt(oracleCreation),
      rpc.getTransaction(oracleCreation),
      original.v3Factory(),
      original.sequencerUptimeFeed(),
      original.assets(),
      original.TWAP_WINDOW(),
      original.SPOT_GUARD_TICKS(),
      original.DEPTH_CAP_BPS(),
      original.SEQUENCER_GRACE(),
    ]);
  assert.equal(deployment!.contractAddress, refs);
  assert.equal(creation!.to, null);
  assert(!assets.includes(cbBtc));
  const rows = await Promise.all(
    assets.map((asset: string) => original.referenceOf(asset)),
  );
  const types = [
    "address",
    "address",
    "tuple(uint32,uint24,uint16,uint32)",
    "tuple(address,address,uint32,address,uint128)[]",
  ];
  const encode = (values: unknown[]) =>
    AbiCoder.defaultAbiCoder()
      .encode(types, [factory, sequencer, settings, values])
      .slice(2);
  const prev = encode(rows);
  assert(
    creation!.data.endsWith(prev),
    "Published oracle init code no longer matches its constructor values",
  );
  const factoryV3 = new Contract(
    factory,
    ["function getPool(address,address,uint24) view returns(address)"],
    rpc,
  );
  const pool = await factoryV3.getPool(cbBtc, weth, 500);
  assert.notEqual(pool, ZeroAddress);
  const v3 = new Contract(
    pool,
    ["function liquidity() view returns(uint128)"],
    rpc,
  );
  const depth = await v3.liquidity();
  assert(depth > 0n);
  const data =
    creation!.data.slice(0, -prev.length) +
    encode([...rows, [cbBtc, ZeroAddress, 0, pool, depth]]);
  const receipt = await (await signer.sendTransaction({ data })).wait();
  assert.equal(receipt!.status, 1);
  const deployed = receipt!.contractAddress;
  assert.equal(await rpc.getCode(present(deployed)), await rpc.getCode(refs));
  assert.equal(
    await new Contract(present(deployed), oldOracleAbi, rpc).referencesHash(
      cbBtc,
    ),
    await original.referencesHash(ZeroAddress),
  );
  return {
    deployed,
    source: refs,
    initTransaction: oracleCreation,
    addedReference: cbBtc,
    referencePool: pool,
    hash: receipt!.hash,
  };
}

// Simulate only the external protocol owner's published rollover on a disposable
// fork. The reward deposit, distribution, holder exit and claim use test wallets.
export async function fundAndCloseEpoch(
  qa: ForkContext,
  tracker: Contract,
  holder: string,
) {
  const { rpc } = qa;
  const tester = await qa.signer(4),
    epoch = new Contract(tracker.target, epochAbi, tester);
  const leg = new Contract(
    await epoch.holderLeg(),
    [
      "function ledger() view returns(address)",
      "function references() view returns(address)",
      "function clearRoute(address)",
      "function routes() view returns(" + route + "[])",
      "function swapBnkr(address,address," + route + "[])",
    ],
    rpc,
  );
  const nativeFactory = await new Contract(
    await leg.ledger(),
    ["function factory() view returns(address)"],
    rpc,
  ).factory();
  assert.equal(nativeFactory, qa.manifest.native.factory);
  const owner = await new Contract(
    nativeFactory,
    ["function owner() view returns(address)"],
    rpc,
  ).owner();
  const oldAsset = await tracker.assetOf(2);
  const [id, next] = await tracker.bnkrEpoch();
  assert.equal(next, ZeroAddress);
  const log: Record<string, unknown> = (qa.result.closedEpochFixture = {
    setup: "Disposable pinned fork, owner-operated external rollover",
    owner,
    ownerHasCode: (await rpc.getCode(owner)) !== "0x",
    holderLeg: leg.target,
    distributor: tracker.target,
    oldAsset,
    epoch: id,
  });
  const floor = await epoch.activationFloor(2);
  const budget = parseEther("1");
  const wrapped = new Contract(
    weth,
    [
      "function deposit() payable",
      "function approve(address,uint256) returns(bool)",
    ],
    tester,
  );
  await (await wrapped.deposit({ value: budget })).wait();
  await (await wrapped.approve(router, budget)).wait();
  const exchange = new Contract(
    router,
    [
      "function exactOutputSingle(tuple(address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountOut,uint256 amountInMaximum,uint160 sqrtPriceLimitX96)) payable returns(uint256)",
    ],
    tester,
  );
  const token = new Contract(oldAsset, erc, rpc);
  const before = await token.balanceOf(tracker.target);
  const fill = await (
    await exchange.exactOutputSingle([
      weth,
      oldAsset,
      10000,
      tracker.target,
      floor,
      budget,
      0,
    ])
  ).wait();
  assert.equal((await token.balanceOf(tracker.target)) - before, floor);
  const activated = await (await epoch.reconcile({ gasLimit: 2500000 })).wait();
  assert.equal(activated.status, 1);
  await rpc.send("evm_increaseTime", [
    Number(await epoch.rewardStreamSecs()) + 1,
  ]);
  await rpc.send("evm_mine", []);
  assert(
    (await tracker.earned(2, holder)) > 0n,
    "Holder must earn the old BNKR before rollover",
  );
  log.activation = { floor, deposit: fill.hash, reconcile: activated.hash };
  const refs = (log.references = await newReferences(
    qa,
    await leg.references(),
    tester,
  ));
  const routes = await leg.routes();
  await rpc.send("anvil_impersonateAccount", [owner]);
  try {
    const operator = leg.connect(new JsonRpcSigner(rpc, owner));
    const operatorTransactions: {
      action: string;
      quote?: string;
      hash: string;
    }[] = [];
    log.operatorTransactions = operatorTransactions;
    for (const r of routes.filter(
      (r: { hops: unknown[]; quote: string }) => r.hops.length,
    )) {
      const receipt = await (
        await operator.getFunction("clearRoute")(r.quote)
      ).wait();
      operatorTransactions.push({
        action: "Clear superseded conversion route",
        quote: r.quote,
        hash: receipt.hash,
      });
    }
    const rolled = await (
      await operator.getFunction("swapBnkr")(cbBtc, refs.deployed, [])
    ).wait();
    operatorTransactions.push({
      action: "Roll native BNKR to referenced cbBTC",
      hash: rolled.hash,
    });
  } finally {
    await rpc.send("anvil_stopImpersonatingAccount", [owner]);
  }
  const closed = await (await epoch.syncBnkr()).wait();
  const [open] = await tracker.bnkrEpoch();
  assert.equal(open, id + 1n);
  const [asset, , amount] = await tracker.pastBnkr(id, holder);
  assert.equal(asset, oldAsset);
  assert(amount > 0n);
  log.closed = { hash: closed.hash, block: closed.blockNumber, open, amount };
  return { id, token, amount };
}

export async function claimFormerEpoch(
  qa: ForkContext,
  vault: `0x${string}` | undefined,
  tracker: Contract,
  holder: string,
  { id, token, amount }: Awaited<ReturnType<typeof fundAndCloseEpoch>>,
) {
  const backend = qa.backend(3);
  const before = await token.balanceOf(holder);
  const review = await backend.prepareAction(getAddress(holder), {
    kind: "claimRewards",
    vault: present(vault),
  });
  assert.equal(review.simulation, "passed", JSON.stringify(review.blockers));
  assert.equal(review.transaction.to, tracker.target);
  assert.equal(
    review.transaction.data,
    tracker.interface.encodeFunctionData("claimPastBnkr", [holder, id]),
  );
  const result = await backend.execute(review);
  const receipt = await qa.rpc.getTransactionReceipt(result.hash);
  assert.equal(receipt!.status, 1);
  assert.equal(receipt!.from, holder);
  const [payout] = await token.queryFilter(
    token.filters.Transfer(tracker.target, holder),
    receipt!.blockNumber,
    receipt!.blockNumber,
  );
  assert.equal(payout?.transactionHash, receipt!.hash);
  assert.equal(decodedEvent(payout).args.value, amount);
  assert.equal((await token.balanceOf(holder)) - before, amount);
  assert.equal((await tracker.pastBnkr(id, holder))[2], 0n);
  recordValue(qa.result.closedEpochFixture).payout = {
    asset: token.target,
    decimals: Number(await token.decimals()),
    formerHolder: holder,
    amount,
    calldata: review.transaction.data,
    hash: receipt!.hash,
    block: receipt!.blockNumber,
    remaining: 0n,
  };
}
