import assert from "node:assert/strict";
import { keccak256, maxUint256, parseAbi, stringToHex, type Address, type Hash } from "viem";
import { localSources } from "../../packages/indexer/src/sources.js";
import { bytecode, factory, shares, token, usdc } from "./anvil.mjs";
import { populate, type Fixture } from "./replay-fixture.mjs";

const legacy = parseAbi([
  "constructor(address quote, address executor)",
  "struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }",
  "struct Route { uint8 protocol; PoolKey[] v4; address[] tokens; uint24[] fees; }",
  "struct Creation { string name; string symbol; string metadataURI; bytes32 salt; address[] assets; uint256[] amounts; Route[] routes; uint256 maxQuote; uint256 deadline; }",
  "function createPortfolio(Creation creation) returns (address)",
]);
const vaultAbi = parseAbi([
  "function depositInKind(uint256 shares, uint256 deadline)",
  "function redeemInKind(uint256 shares, uint256 deadline)",
  "function depositQuote(uint256 shares, uint256 maxQuote, uint256 deadline) returns (uint256)",
  "function redeemQuote(uint256 shares, uint256 minQuote, uint256 deadline) returns (uint256)",
  "function transfer(address to, uint256 amount) returns (bool)",
  "function feeEscrow() view returns (address)",
  "function balanceOf(address holder) view returns (uint256)",
]);
const claimAbi = parseAbi(["function claimTo(address currency, address destination)"]);

// IndexVault permits a pure settlement-token basket. Its in-kind path does
// not invoke any executor method, and the V4 route must be empty.
async function createLegacy(fixture: Fixture, deadline: bigint) {
  const { client, sources, account, quote, receipt } = fixture;
  const executor = sources[0].contracts.executor;
  const launch = await receipt(
    client.deployContract({
      account,
      abi: legacy,
      bytecode: await bytecode("index/IndexFactory.sol/IndexFactory"),
      args: [quote, executor],
    }),
  );
  const address = launch.contractAddress;
  assert.ok(address);
  const implementation = await client.readContract({ address, abi: factory, functionName: "implementation" });
  const digest = async (address: Address) => {
    const code = await client.getCode({ address });
    assert.ok(code);
    return keccak256(code);
  };
  const all = localSources.parse([
    ...sources,
    {
      chainId: 31337,
      deploymentBlock: Number(launch.blockNumber),
      issuanceModel: "deposit",
      executionVersion: 2,
      settlementToken: quote,
      contracts: { factory: address, executor, implementation },
      anchorHash: launch.blockHash,
      codeHashes: {
        factory: await digest(address),
        implementation: await digest(implementation),
        executor: await digest(executor),
      },
    },
  ]);
  const salt = keccak256(stringToHex("legacy"));
  const vault = await client.readContract({
    address,
    abi: factory,
    functionName: "predictVault",
    args: [account, salt],
  });
  for (const spender of [address, vault]) {
    await receipt(
      client.writeContract({
        account,
        address: quote,
        abi: token,
        functionName: "approve",
        args: [spender, maxUint256],
      }),
    );
  }
  await receipt(
    client.writeContract({
      account,
      address,
      abi: legacy,
      functionName: "createPortfolio",
      args: [
        {
          name: "Quote",
          symbol: "USD",
          metadataURI: "",
          salt,
          assets: [quote],
          amounts: [usdc],
          routes: [{ protocol: 0, v4: [], tokens: [], fees: [] }],
          maxQuote: usdc,
          deadline,
        },
      ],
    }),
  );
  const inKind = (functionName: "depositInKind" | "redeemInKind", amount: bigint) =>
    receipt(client.writeContract({ account, address: vault, abi: vaultAbi, functionName, args: [amount, deadline] }));
  await inKind("depositInKind", 3n * 10n ** 18n);
  await inKind("redeemInKind", 10n ** 18n);
  return {
    sources: all,
    registration: { vault, factory: address, escrow: null },
    close: () => inKind("redeemInKind", 3n * 10n ** 18n),
  };
}

export async function balanceFixture(rpc: string) {
  const fixture = await populate(rpc);
  const { client, vaults, account, investor, treasury, quote, receipt, prepare } = fixture;
  const feePolicy = (
    await receipt(
      client.deployContract({
        account,
        abi: [],
        bytecode: await bytecode("test/VaultFeePolicyHarness.sol/VaultFeePolicyHarness"),
      }),
    )
  ).contractAddress;
  assert.ok(feePolicy);
  const deadline = (await client.getBlock()).timestamp + 3600n;
  const v2 = await createLegacy(fixture, deadline);
  const { vault, factory: address, escrow } = vaults[1];
  const parent = await prepare("open-parent", address);
  await receipt(
    client.writeContract({
      account,
      address,
      abi: factory,
      functionName: "createPortfolio",
      args: [{ ...parent.creation, assets: [vault, quote], amounts: [shares / 10n, 7n * usdc] }],
    }),
  );
  const parentEscrow = await client.readContract({ address: parent.vault, abi: vaultAbi, functionName: "feeEscrow" });
  const transfer = (from: Address, to: Address, amount: bigint) =>
    receipt(
      client.writeContract({
        account: from,
        address: vault,
        abi: vaultAbi,
        functionName: "transfer",
        args: [to, amount],
      }),
    );
  await transfer(investor, account, 10n ** 18n);
  await transfer(account, account, 17n);
  await transfer(account, treasury, 0n);
  await transfer(account, parent.vault, 11n); // Unsolicited child shares.
  const [asset] = parent.creation.assets;
  for (const address of [quote, asset]) {
    await receipt(
      client.writeContract({ account, address, abi: token, functionName: "mint", args: [vault, 200n * usdc] }),
    );
  }
  const trade = (functionName: "depositQuote" | "redeemQuote", units: bigint, limit: bigint) =>
    client.writeContract({
      account,
      address: vault,
      abi: vaultAbi,
      functionName,
      args: [units, limit, deadline],
      gas: 1_000_000n,
    });
  const reverted = await client.waitForTransactionReceipt({ hash: await trade("depositQuote", shares, 1n) });
  assert.equal(reverted.status, "reverted");
  assert.equal(reverted.logs.length, 0);
  // The cash contribution for one share unit must round up. The subsequent
  // odd-sized partial exit rounds its cash entitlement down.
  await receipt(trade("depositQuote", 1n, usdc));
  await receipt(trade("redeemQuote", 10n ** 18n + 1n, 1n));
  const claim = () =>
    receipt(
      client.writeContract({
        account: treasury,
        address: escrow,
        abi: claimAbi,
        functionName: "claimTo",
        args: [quote, investor],
      }),
    );
  return {
    client,
    feePolicy,
    treasury,
    investor,
    quote,
    asset,
    vault,
    escrow,
    claim,
    reverted,
    sources: v2.sources,
    registrations: [...vaults, { factory: address, vault: parent.vault, escrow: parentEscrow }, v2.registration],
    close: v2.close,
    legacy: v2.registration.vault,
    donation: { parent: parent.vault, shares: 11n },
    orphan: () => receipt(trade("depositQuote", 10n ** 18n + 1n, 2n * usdc)),
    balance: (token: Address, owner: Address, blockHash: Hash) =>
      client.readContract({
        address: token,
        abi: vaultAbi,
        functionName: "balanceOf",
        args: [owner],
        blockHash,
        requireCanonical: true,
      }),
  };
}
