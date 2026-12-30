import assert from "node:assert/strict";
import {
  getAddress,
  getContractAddress,
  keccak256,
  maxUint256,
  parseAbi,
  type Address,
  type TransactionReceipt,
} from "viem";
import { depositFactories } from "../../backend/src/assets/deployment.js";
import { localSources } from "../../packages/indexer/src/sources.js";
import { deployV5, factory, shares, token, usdc, type Deployment } from "./anvil.mjs";

const vaultAbi = parseAbi([
  "function feeEscrow() view returns (address)",
  "function depositQuote(uint256 shares, uint256 maxQuote, uint256 deadline) returns (uint256)",
  "function redeemQuote(uint256 shares, uint256 minQuote, uint256 deadline) returns (uint256)",
  "function reinvestCash(uint256 proportionalShares, uint256 maxCash, uint256 deadline) returns (uint256)",
  "function transfer(address to, uint256 amount) returns (bool)",
  "function totalSupply() view returns (uint256)",
]);
const escrowAbi = parseAbi([
  "function setCreatorRecipient(address recipient)",
  "function claimTo(address currency, address destination)",
  "function totalOwed() view returns (uint256)",
  "function owed(address recipient, address currency) view returns (uint256)",
]);

// Keep the mock quote token local. The public manifest decoder requires real
// Base USDC, but factory ordering must be identical to the application.
async function identities(deployment: Deployment, active: TransactionReceipt) {
  const { client, quote, executor, anchor } = deployment;
  async function manifest(tx: TransactionReceipt) {
    const address = tx.contractAddress;
    assert.ok(address);
    const implementation = await client.readContract({ address, abi: factory, functionName: "implementation" });
    return {
      schemaVersion: 1,
      chainId: 31337,
      issuanceModel: "clanker-vault",
      executionVersion: 5,
      deploymentBlock: Number(tx.blockNumber),
      settlementToken: quote,
      contracts: { factory: address, implementation, executor },
    } as const;
  }
  async function digest(address: Address) {
    const code = await client.getCode({ address });
    assert.ok(code && code !== "0x");
    return keccak256(code);
  }
  const history = depositFactories({ ...(await manifest(active)), previousVaultDeployments: [await manifest(anchor)] });
  return localSources.parse(
    await Promise.all(
      history.map(async (item) => {
        const { contracts, deploymentBlock, chainId, executionVersion, issuanceModel, settlementToken } = item;
        const tx = [active, anchor].find((tx) => tx.contractAddress === contracts.factory);
        assert.ok(tx);
        return {
          contracts,
          deploymentBlock,
          chainId,
          executionVersion,
          issuanceModel,
          settlementToken,
          anchorHash: tx.blockHash,
          codeHashes: {
            factory: await digest(contracts.factory),
            implementation: await digest(contracts.implementation),
            executor: await digest(contracts.executor),
          },
        };
      }),
    ),
  );
}

export async function populate(rpc: string) {
  const deployment = await deployV5(rpc);
  const { account, investor, treasury, quote, client, receipt, prepare, deployFactory } = deployment;
  const approve = (spender: Address) =>
    receipt(
      client.writeContract({
        account,
        address: quote,
        abi: token,
        functionName: "approve",
        args: [spender, maxUint256],
      }),
    );
  const previous = await deployment.create("earlier");
  const active = await deployFactory();
  const address = active.contractAddress;
  assert.ok(address);
  const sources = await identities(deployment, active);
  await approve(address);
  const { vault, creation } = await prepare("current", address);
  await approve(vault);

  // Use sequential nonces so the same block contains the factory callback, a
  // recipient change and a second settlement. Verify the escrow prediction
  // against the actual binding before accepting any of its logs as evidence.
  const escrow = getContractAddress({ from: vault, nonce: 1n });
  const deposit = (deadline: bigint, nonce?: number) =>
    client.writeContract({
      account,
      address: vault,
      abi: vaultAbi,
      functionName: "depositQuote",
      args: [shares, 120n * usdc, deadline],
      nonce,
      gas: 1_000_000n,
    });
  const nonce = await client.getTransactionCount({ address: account });
  await client.setAutomine(false);
  try {
    const seed = await client.writeContract({
      account,
      address,
      abi: factory,
      functionName: "createPortfolio",
      args: [creation],
      nonce,
      gas: 5_000_000n,
    });
    const change = await client.writeContract({
      account,
      address: escrow,
      abi: escrowAbi,
      functionName: "setCreatorRecipient",
      args: [treasury],
      nonce: nonce + 1,
      gas: 100_000n,
    });
    const second = await deposit(creation.deadline, nonce + 2);
    await client.mine({ blocks: 1 });
    const batch = await Promise.all([seed, change, second].map(receipt));
    assert.deepEqual(
      batch.map((tx) => tx.transactionIndex),
      [0, 1, 2],
    );
    assert.ok(batch.every((tx) => tx.blockHash === batch[0].blockHash));
  } finally {
    await client.setAutomine(true);
  }
  const binding = (address: Address, blockNumber?: bigint) =>
    client.readContract({ address, abi: vaultAbi, functionName: "feeEscrow", blockNumber });
  assert.equal(await binding(vault), escrow);
  await receipt(
    client.writeContract({
      account,
      address: escrow,
      abi: escrowAbi,
      functionName: "claimTo",
      args: [quote, investor],
    }),
  );
  await receipt(
    client.writeContract({
      account,
      address: vault,
      abi: vaultAbi,
      functionName: "transfer",
      args: [investor, 10n ** 18n],
    }),
  );

  // One unit of principal rounds the entire fee into retained cash. A valid
  // escrow exists even though no credit can be used to discover it.
  const tiny = await prepare("no-credits", address);
  await receipt(
    client.writeContract({
      account,
      address,
      abi: factory,
      functionName: "createPortfolio",
      args: [{ ...tiny.creation, amounts: [1n] }],
    }),
  );
  const emptyEscrow = await binding(tiny.vault);
  assert.equal(await client.readContract({ address: emptyEscrow, abi: escrowAbi, functionName: "totalOwed" }), 0n);

  // A parent's creation and reinvestment each cause an already registered
  // child to settle. The child must not be replayed a second time.
  const parent = await prepare("nested", address);
  await receipt(
    client.writeContract({
      account,
      address,
      abi: factory,
      functionName: "createPortfolio",
      args: [{ ...parent.creation, assets: [vault, quote], amounts: [shares / 2n, 49n * usdc] }],
    }),
  );
  await receipt(
    client.writeContract({
      account,
      address: parent.vault,
      abi: vaultAbi,
      functionName: "reinvestCash",
      args: [5n * 10n ** 17n, usdc, creation.deadline],
    }),
  );
  const supply = await client.readContract({ address: parent.vault, abi: vaultAbi, functionName: "totalSupply" });
  await receipt(
    client.writeContract({
      account,
      address: parent.vault,
      abi: vaultAbi,
      functionName: "redeemQuote",
      args: [supply, 1n, creation.deadline],
    }),
  );

  // An unrelated genuine escrow emits identical topics inside the interval.
  const outside = (await deployFactory()).contractAddress;
  assert.ok(outside);
  await approve(outside);
  const ignored = await deployment.create("unapproved", outside);
  // Finalize the launch blocks before taking the database backup. Otherwise
  // Ponder legitimately rewinds every row on restart and looks like a rebuild.
  await client.setNextBlockTimestamp({ timestamp: ignored.block.timestamp + 300n });
  await client.mine({ blocks: 1 });
  const earlier = getAddress(previous.vault);
  const earlierEscrow = await binding(earlier, previous.block.number);
  const vaults = [
    { factory: deployment.address, vault: earlier, escrow: earlierEscrow },
    { factory: address, vault, escrow },
    { factory: address, vault: tiny.vault, escrow: emptyEscrow },
    { factory: address, vault: parent.vault, escrow: await binding(parent.vault) },
  ];
  return {
    client,
    prepare,
    receipt,
    quote,
    sources,
    vaults,
    account,
    treasury,
    investor,
    ignoredEscrow: await binding(getAddress(ignored.vault)),
    async debts(blockHash: TransactionReceipt["blockHash"]) {
      return Promise.all(
        vaults.map(async ({ escrow }) => {
          const contract = { address: escrow, abi: escrowAbi, blockHash, requireCanonical: true } as const;
          const total = await client.readContract({ ...contract, functionName: "totalOwed" });
          const amounts = await Promise.all(
            [account, treasury].map(async (recipient) => ({
              recipient: recipient.toLowerCase(),
              amount: await client.readContract({ ...contract, functionName: "owed", args: [recipient, quote] }),
            })),
          );
          assert.equal(amounts[0].amount + amounts[1].amount, total);
          return { escrow: escrow.toLowerCase(), amounts, total };
        }),
      );
    },
    missing: { hash: previous.logs[1].transactionHash, block: previous.block.number },
    expiredBinding: () => binding(earlier, previous.block.number),
    async advance() {
      await client.mine({ blocks: 64, interval: 10 });
      const time = (await client.getBlock()).timestamp + 86_401n;
      await client.setNextBlockTimestamp({ timestamp: time });
      await receipt(deposit(time + 100n));
    },
  };
}
export type Fixture = Awaited<ReturnType<typeof populate>>;
