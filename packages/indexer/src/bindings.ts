import { err, ok, type Result } from "@fusion/catalog-contracts";
import type { Context, Event } from "ponder:registry";
import { decodeFunctionData, getContractAddress, isAddressEqual, parseAbi, zeroAddress, type Address } from "viem";
import { inspectCreation, type Seed } from "./creation.js";

type Client = Context["client"];
type Created = Event<"FusionFactory:PortfolioCreated">;
type BindingError = {
  code:
    | "FACTORY_DEPLOYMENT_MISMATCH"
    | "UNSUPPORTED_FACTORY"
    | "FACTORY_UNAVAILABLE"
    | "RECEIPT_UNAVAILABLE"
    | "INVALID_RECEIPT"
    | "INVALID_FACTORY_LOG"
    | "INVALID_SEED"
    | "INVALID_CREATION_INPUT"
    | "INVALID_VAULT"
    | "VAULT_UNAVAILABLE";
};

const factoryAbi = parseAbi([
  "function executionVersion() view returns (uint256)",
  "function issuanceModel() view returns (string)",
  "function implementation() view returns (address)",
  "function vaultOf(address) view returns (address)",
  "function createPortfolio((string name, string symbol, string metadataURI, bytes32 salt, address[] assets, uint256[] amounts, uint256 maxQuote, uint256 deadline, (uint32 depositRate, uint32 withdrawalRate, uint16 accumulationBps) fees) c) returns (address)",
]);
const vaultAbi = parseAbi([
  "function factory() view returns (address)",
  "function creator() view returns (address)",
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function constituents() view returns (address[])",
]);

// Ponder defaults reads to the event block. Only V5's immutable or write-once
// fields are read here, using the current head even during a pruned replay.
const fixed = { cache: "immutable", retryEmptyResponse: false } as const;

export async function verifyFactory(
  client: Client,
  address: Address,
  anchor: Event<"Local:block">["block"],
): Promise<Result<void, BindingError>> {
  const contract = { ...fixed, address, abi: factoryAbi };
  try {
    // The isolated fixture deploys the factory directly. Inspect only this
    // block and its matching receipt. A deployment helper needs its own proof.
    const block = await client.getBlock({
      blockNumber: anchor.number,
      includeTransactions: true,
      retryEmptyResponse: false,
    });
    const deploy = block.transactions.find(
      (tx) => tx.to === null && isAddressEqual(getContractAddress({ from: tx.from, nonce: BigInt(tx.nonce) }), address),
    );
    if (block.hash !== anchor.hash || !deploy) return err({ code: "FACTORY_DEPLOYMENT_MISMATCH" });
    const [receipt, version, model, implementation] = await Promise.all([
      client.getTransactionReceipt({ hash: deploy.hash, retryEmptyResponse: false }),
      client.readContract({ ...contract, functionName: "executionVersion" }),
      client.readContract({ ...contract, functionName: "issuanceModel" }),
      client.readContract({ ...contract, functionName: "implementation" }),
    ]);
    if (
      receipt.status !== "success" ||
      receipt.blockHash !== anchor.hash ||
      receipt.blockNumber !== anchor.number ||
      receipt.transactionHash !== deploy.hash ||
      receipt.transactionIndex !== deploy.transactionIndex ||
      !receipt.contractAddress ||
      !isAddressEqual(receipt.contractAddress, address)
    )
      return err({ code: "FACTORY_DEPLOYMENT_MISMATCH" });
    if (version !== 5n || model !== "clanker-vault" || implementation === zeroAddress) {
      return err({ code: "UNSUPPORTED_FACTORY" });
    }
    return ok(undefined);
  } catch {
    return err({ code: "FACTORY_UNAVAILABLE" });
  }
}

type VerifiedSeed = Seed & { name: string; symbol: string };

export async function verifyCreation(
  client: Client,
  factory: Address,
  event: Created,
): Promise<Result<VerifiedSeed, BindingError>> {
  if (event.transactionReceipt?.status !== "success") return err({ code: "INVALID_RECEIPT" });
  const { transaction, block } = event;
  let receipt: unknown;
  try {
    receipt = await client.getTransactionReceipt({ hash: transaction.hash, retryEmptyResponse: false });
  } catch {
    return err({ code: "RECEIPT_UNAVAILABLE" });
  }
  const seed = inspectCreation(
    factory,
    {
      blockHash: block.hash,
      blockNumber: block.number,
      blockTimestamp: block.timestamp,
      from: transaction.from,
      to: transaction.to,
      transactionHash: transaction.hash,
      transactionIndex: transaction.transactionIndex,
      log: event.log,
    },
    receipt,
  );
  if (seed.kind === "error") return seed;

  const { vault, creator, amounts, spent } = seed.value;
  const contract = { ...fixed, address: vault, abi: vaultAbi };
  const registry = { ...fixed, address: factory, abi: factoryAbi };
  try {
    const [registration, implementation, code, parent, author, name, symbol, assets] = await Promise.all([
      client.readContract({ ...registry, functionName: "vaultOf", args: [vault] }),
      client.readContract({ ...registry, functionName: "implementation" }),
      client.getCode({ ...fixed, address: vault }),
      client.readContract({ ...contract, functionName: "factory" }),
      client.readContract({ ...contract, functionName: "creator" }),
      client.readContract({ ...contract, functionName: "name" }),
      client.readContract({ ...contract, functionName: "symbol" }),
      client.readContract({ ...contract, functionName: "constituents" }),
    ]);
    // OpenZeppelin Clones deploys an ERC-1167 minimal proxy. Recheck ancestry
    // after the latest reads, including when a salt is reused after a reorg.
    const clone = "0x363d3d373d3d3d363d73" + implementation.slice(2).toLowerCase() + "5af43d82803e903d91602b57fd5bf3";
    const canonical = await client.getBlock({ blockNumber: block.number, retryEmptyResponse: false });
    if (
      code !== clone ||
      canonical.hash !== block.hash ||
      !isAddressEqual(registration, vault) ||
      !isAddressEqual(parent, factory) ||
      !isAddressEqual(author, creator) ||
      assets.length !== amounts.length ||
      !name ||
      !symbol ||
      name.includes("\0") ||
      symbol.includes("\0") ||
      Buffer.byteLength(name) > 100 ||
      Buffer.byteLength(symbol) > 25
    )
      return err({ code: "INVALID_VAULT" });

    // Direct calls expose the original initialization fields. Never interpret
    // arbitrary outer calldata as a factory call, or fetch the metadata URI.
    if (transaction.to && isAddressEqual(transaction.to, factory)) {
      try {
        const input = decodeFunctionData({ abi: factoryAbi, data: transaction.input });
        if (input.functionName !== "createPortfolio") return err({ code: "INVALID_CREATION_INPUT" });
        const [creation] = input.args;
        if (
          !isAddressEqual(transaction.from, creator) ||
          creation.name !== name ||
          creation.symbol !== symbol ||
          creation.maxQuote < spent ||
          creation.amounts.length !== amounts.length ||
          creation.amounts.some((amount, i) => amount !== amounts[i]) ||
          creation.assets.length !== assets.length ||
          creation.assets.some((asset, i) => !isAddressEqual(asset, assets[i]))
        )
          return err({ code: "INVALID_CREATION_INPUT" });
      } catch {
        return err({ code: "INVALID_CREATION_INPUT" });
      }
    }
    return ok({ ...seed.value, name, symbol });
  } catch {
    return err({ code: "VAULT_UNAVAILABLE" });
  }
}
