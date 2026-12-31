import { err, ok, type Option, type Result } from "@fusion/catalog-contracts";
import type { Context, Event } from "ponder:registry";
import { getContractAddress, isAddressEqual, parseAbi, zeroAddress, type Address } from "viem";
import { canonical, cloneCode, factoryAbi, type BindingClient, type Head } from "./deployment.js";
import { label, verifiedSalt } from "./initialization.js";
import { readEvidence } from "./receipts.js";
import type { LocalSource } from "./sources.js";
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
    | "INVALID_ESCROW"
    | "BINDING_HEAD_CHANGED"
    | "VAULT_UNAVAILABLE";
};

const vaultAbi = parseAbi([
  "function factory() view returns (address)",
  "function creator() view returns (address)",
  "function name() view returns (bytes)",
  "function symbol() view returns (bytes)",
  "function metadataURI() view returns (bytes)",
  "function settlementToken() view returns (address)",
  "function executor() view returns (address)",
  "function protocolRecipient() view returns (address)",
  "function feeEscrow() view returns (address)",
  "function fees() view returns (uint32,uint32,uint16)",
  "function token() view returns (address)",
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

const escrowAbi = parseAbi([
  "function vault() view returns (address)",
  "function settlement() view returns (address)",
  "function protocolRecipient() view returns (address)",
  "function creatorAdmin() view returns (address)",
]);

export type VerifiedSeed = Seed & {
  name: Option<string>;
  symbol: Option<string>;
  metadataUri: Option<string>;
  assets: Address[];
  head: Head;
  policy:
    | { version: 2 }
    | { version: 5; fees: readonly [number, number, number]; escrow: Address; protocolRecipient: Address };
};

export async function verifyCreation(
  client: BindingClient,
  factory: Address,
  event: Created,
  source: LocalSource | undefined,
): Promise<Result<VerifiedSeed, BindingError>> {
  if (!source && event.transactionReceipt?.status !== "success") return err({ code: "INVALID_RECEIPT" });
  const { transaction, block } = event;
  const receipt = await readEvidence(() => client.getTransactionReceipt({ hash: transaction.hash }));
  if (receipt.kind === "error") return receipt;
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
    receipt.value,
  );
  if (seed.kind === "error") return seed;

  const { vault, creator, amounts } = seed.value;
  try {
    const { number, hash } = await client.getBlock();
    const head = { number, hash };
    const at = { blockHash: hash, requireCanonical: true } as const;
    const contract = { ...at, address: vault, abi: vaultAbi };
    const registry = { ...at, address: factory, abi: factoryAbi };
    const [registration, implementation, code, parent, author, name, symbol, uri, assets, quote, executor] =
      await Promise.all([
        client.readContract({ ...registry, functionName: "vaultOf", args: [vault] }),
        client.readContract({ ...registry, functionName: "implementation" }),
        client.getCode({ ...at, address: vault }),
        client.readContract({ ...contract, functionName: "factory" }),
        client.readContract({ ...contract, functionName: "creator" }),
        client.readContract({ ...contract, functionName: "name" }),
        client.readContract({ ...contract, functionName: "symbol" }),
        client.readContract({ ...contract, functionName: "metadataURI" }),
        client.readContract({ ...contract, functionName: "constituents" }),
        client.readContract({ ...contract, functionName: "settlementToken" }),
        client.readContract({ ...contract, functionName: "executor" }),
      ]);
    if (
      code !== cloneCode(implementation) ||
      !isAddressEqual(registration, vault) ||
      !isAddressEqual(parent, factory) ||
      !isAddressEqual(author, creator) ||
      assets.length !== amounts.length ||
      new Set(assets).size !== assets.length ||
      assets.includes(zeroAddress) ||
      assets.includes(vault) ||
      (source &&
        (!isAddressEqual(source.contracts.implementation, implementation) ||
          !isAddressEqual(source.contracts.executor, executor) ||
          !isAddressEqual(source.settlementToken, quote)))
    ) {
      return err({ code: "INVALID_VAULT" });
    }

    let policy: VerifiedSeed["policy"] = { version: 2 };
    if (source?.executionVersion !== 2) {
      const [escrow, protocolRecipient, treasury, fees] = await Promise.all([
        client.readContract({ ...contract, functionName: "feeEscrow" }),
        client.readContract({ ...contract, functionName: "protocolRecipient" }),
        client.readContract({ ...registry, functionName: "protocolRecipient" }),
        client.readContract({ ...contract, functionName: "fees" }),
      ]);
      // In this implementation the first CREATE by the new clone constructs
      // its one escrow. Do not infer it from Credited or current recipients.
      if (escrow !== getContractAddress({ from: vault, nonce: 1n }) || protocolRecipient !== treasury)
        return err({ code: "INVALID_ESCROW" });
      const payment = { ...at, address: escrow, abi: escrowAbi };
      const [bytecode, owner, currency, protocol, admin] = await Promise.all([
        client.getCode({ ...at, address: escrow }),
        client.readContract({ ...payment, functionName: "vault" }),
        client.readContract({ ...payment, functionName: "settlement" }),
        client.readContract({ ...payment, functionName: "protocolRecipient" }),
        client.readContract({ ...payment, functionName: "creatorAdmin" }),
      ]);
      if (!bytecode || owner !== vault || currency !== quote || protocol !== protocolRecipient || admin !== creator)
        return err({ code: "INVALID_ESCROW" });
      policy = { version: 5, fees, escrow, protocolRecipient };
    }
    if (transaction.to && isAddressEqual(transaction.to, factory)) {
      const salt = verifiedSalt(transaction.input, seed.value, {
        name,
        symbol,
        uri,
        assets,
        fees: policy.version === 5 ? policy.fees : null,
      });
      if (
        !isAddressEqual(transaction.from, creator) ||
        salt.kind === "none" ||
        (await client.readContract({ ...registry, functionName: "predictVault", args: [creator, salt.value] })) !==
          vault
      )
        return err({ code: "INVALID_CREATION_INPUT" });
    }
    if (!(await canonical(client, head, block))) return err({ code: "BINDING_HEAD_CHANGED" });
    return ok({
      ...seed.value,
      head,
      name: label(name),
      symbol: label(symbol),
      metadataUri: label(uri),
      assets: [...assets],
      policy,
    });
  } catch {
    return err({ code: "VAULT_UNAVAILABLE" });
  }
}

export async function verifyNative(
  client: BindingClient,
  source: LocalSource,
  event: Event<"NativeFactory:PortfolioLaunched">,
): Promise<Result<void, BindingError>> {
  const { vault, token, creator } = event.args;
  const factory = source.contracts.factory;
  try {
    const head = await client.getBlock();
    const at = { blockHash: head.hash, requireCanonical: true } as const;
    const contract = { ...at, address: vault, abi: vaultAbi };
    const [registered, code, parent, author, share] = await Promise.all([
      client.readContract({ ...at, address: factory, abi: factoryAbi, functionName: "vaultOf", args: [token] }),
      client.getCode({ ...at, address: vault }),
      client.readContract({ ...contract, functionName: "factory" }),
      client.readContract({ ...contract, functionName: "creator" }),
      client.readContract({ ...contract, functionName: "token" }),
    ]);
    if (
      code !== cloneCode(source.contracts.implementation) ||
      !isAddressEqual(registered, vault) ||
      !isAddressEqual(parent, factory) ||
      !isAddressEqual(author, creator) ||
      !isAddressEqual(share, token)
    )
      return err({ code: "INVALID_VAULT" });
    if (!(await canonical(client, head, event.block))) return err({ code: "BINDING_HEAD_CHANGED" });
    return ok(undefined);
  } catch {
    return err({ code: "VAULT_UNAVAILABLE" });
  }
}
