import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { AbiCoder, keccak256 } from "ethers";
import {
  createTestClient,
  http,
  isHex,
  maxUint256,
  parseAbi,
  parseEventLogs,
  publicActions,
  stringToHex,
  keccak256 as saltHash,
  walletActions,
  type Hash,
  type Log,
} from "viem";
import { foundry } from "viem/chains";

export const scopeId = "fixture:v5";
export const usdc = 10n ** 6n;
export const shares = 98n * 10n ** 18n;
export const spent = 100n * usdc;
export const amounts = [98n * usdc];

export const token = parseAbi([
  "constructor(string name, uint8 decimals)",
  "function mint(address account, uint256 amount)",
  "function approve(address spender, uint256 amount) returns (bool)",
]);
export const factory = parseAbi([
  "constructor(address quote, address executor, address treasury)",
  "struct Fees { uint32 depositRate; uint32 withdrawalRate; uint16 accumulationBps; }",
  "struct Creation { string name; string symbol; string metadataURI; bytes32 salt; address[] assets; uint256[] amounts; uint256 maxQuote; uint256 deadline; Fees fees; }",
  "function createPortfolio(Creation creation) returns (address)",
  "function predictVault(address creator, bytes32 salt) view returns (address)",
  "function executionVersion() pure returns (uint256)",
  "function implementation() view returns (address)",
  "event PortfolioCreated(address indexed creator, address indexed vault, address indexed token, uint256 shares, uint256 spent)",
]);
const deposit = parseAbi([
  "event Deposited(address indexed holder, uint256 shares, uint256 spentQuote, uint256[] amounts)",
]);

export async function bytecode(path: string) {
  const artifact: unknown = JSON.parse(await readFile(`contracts/artifacts/contracts/${path}.json`, "utf8"));
  assert.ok(artifact && typeof artifact === "object" && "bytecode" in artifact && isHex(artifact.bytecode));
  return artifact.bytecode;
}

// Independent of the handler's viem encoding and the consumer's page decoder.
export function eventId(log: Log) {
  return keccak256(
    AbiCoder.defaultAbiCoder().encode(
      ["string", "bytes32", "bytes32", "address", "uint256"],
      [scopeId, log.blockHash, log.transactionHash, log.address, log.logIndex],
    ),
  );
}

// Mirror contracts/test/clanker-vault.js on a fresh Anvil, using only its unlocked test accounts.
export async function deployV5(rpcUrl: string) {
  const client = createTestClient({ chain: foundry, mode: "anvil", transport: http(rpcUrl), cacheTime: 0 })
    .extend(publicActions)
    .extend(walletActions);
  assert.equal(await client.getChainId(), 31337);
  const [account, investor, treasury] = await client.getAddresses();
  async function receipt(tx: Promise<Hash> | Hash) {
    const mined = await client.waitForTransactionReceipt({ hash: await tx, pollingInterval: 25, timeout: 10_000 });
    assert.equal(mined.status, "success");
    return mined;
  }
  async function deploy(tx: Promise<Hash>) {
    const result = await receipt(tx);
    assert.ok(result.contractAddress);
    return result.contractAddress;
  }

  const testToken = await bytecode("test/FusionCoreMocks.sol/FusionTestToken");
  const makeToken = (name: string) =>
    deploy(client.deployContract({ account, abi: token, bytecode: testToken, args: [name, 6] }));
  const quote = await makeToken("USDC");
  const asset = await makeToken("STOCK");
  const executor = await deploy(
    client.deployContract({
      account,
      abi: parseAbi(["constructor(address quote, address asset)"]),
      bytecode: await bytecode("test/ClankerVaultExecutionMock.sol/ClankerVaultExecutionMock"),
      args: [quote, asset],
    }),
  );
  const factoryCode = await bytecode("vault/ClankerVaultFactory.sol/ClankerVaultFactory");
  const deployFactory = () =>
    receipt(client.deployContract({ account, abi: factory, bytecode: factoryCode, args: [quote, executor, treasury] }));
  const anchor = await deployFactory();
  assert.ok(anchor.contractAddress);
  const address = anchor.contractAddress;
  assert.equal(await client.readContract({ address, abi: factory, functionName: "executionVersion" }), 5n);
  for (const recipient of [account, investor, executor]) {
    await receipt(
      client.writeContract({
        account,
        address: quote,
        abi: token,
        functionName: "mint",
        args: [recipient, 1_000n * usdc],
      }),
    );
  }
  await receipt(
    client.writeContract({
      account,
      address: asset,
      abi: token,
      functionName: "mint",
      args: [executor, 1_000n * usdc],
    }),
  );
  await receipt(
    client.writeContract({ account, address: quote, abi: token, functionName: "approve", args: [address, maxUint256] }),
  );

  async function prepare(saltName: string, destination = address) {
    const salt = saltHash(stringToHex(saltName));
    const vault = await client.readContract({
      address: destination,
      abi: factory,
      functionName: "predictVault",
      args: [account, salt],
    });
    const creation = {
      name: "Stock Basket",
      symbol: "STOK",
      metadataURI: "ipfs://test",
      salt,
      assets: [asset],
      amounts,
      maxQuote: 120n * usdc,
      deadline: (await client.getBlock()).timestamp + 1_000n,
      fees: { depositRate: 2_000_000, withdrawalRate: 2_000_000, accumulationBps: 7_000 },
    };
    return { vault, creation };
  }
  async function create(saltName: string, destination = address) {
    const { vault, creation } = await prepare(saltName, destination);
    const tx = await receipt(
      client.writeContract({
        account,
        address: destination,
        abi: factory,
        functionName: "createPortfolio",
        args: [creation],
      }),
    );
    const seeds = parseEventLogs({ abi: deposit, logs: tx.logs });
    const launches = parseEventLogs({ abi: factory, logs: tx.logs });
    assert.equal(seeds.length, 1);
    assert.equal(launches.length, 1);
    const [seed] = seeds;
    const [launch] = launches;
    assert.equal(seed.address.toLowerCase(), vault.toLowerCase());
    assert.equal(launch.address.toLowerCase(), destination.toLowerCase());
    assert.deepEqual(seed.args, { holder: account, shares, spentQuote: spent, amounts });
    assert.deepEqual(launch.args, { creator: account, vault, token: vault, shares, spent });
    assert.ok(seed.logIndex < launch.logIndex);
    const block = await client.getBlock({ blockHash: tx.blockHash });
    return {
      vault: vault.toLowerCase(),
      creator: account.toLowerCase(),
      seedId: eventId(seed),
      eventId: eventId(launch),
      logs: [seed, launch],
      block,
    };
  }
  return {
    client,
    address,
    anchor,
    create,
    prepare,
    deployFactory,
    receipt,
    quote,
    executor,
    account,
    investor,
    treasury,
  };
}
export type Deployment = Awaited<ReturnType<typeof deployV5>>;
export type Creation = Awaited<ReturnType<Deployment["create"]>>;
