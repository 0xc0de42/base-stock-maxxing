import { index, onchainTable, primaryKey, uniqueIndex, type PgColumnsBuilders } from "ponder";
import type { RegisteredPath } from "./src/route-proof.js";

const stream = (t: PgColumnsBuilders) => ({
  scopeId: t.text().notNull(),
  generationId: t.text().notNull(),
  streamId: t.text().notNull(),
});

const boundary = (t: PgColumnsBuilders) => ({
  ...stream(t),
  fromBlock: t.bigint().notNull(),
  throughBlock: t.bigint().notNull(),
  throughHash: t.hex().notNull(),
});

export const source = onchainTable(
  "source",
  (t) => ({
    ...stream(t),
    sourceId: t.text().notNull(),
    family: t.text().notNull(),
    version: t.integer().notNull(),
    emitter: t.hex().notNull(),
    originChain: t.integer().notNull(),
    rpcChain: t.integer().notNull(),
    deploymentBlock: t.bigint().notNull(),
    startBlock: t.bigint().notNull(),
    endBlock: t.bigint(),
    anchorHash: t.hex().notNull(),
    abiRevision: t.text().notNull(),
  }),
  (t) => ({
    pk: primaryKey({ columns: [t.scopeId, t.generationId, t.streamId, t.sourceId] }),
  }),
);

// A source declaration alone never signals coverage. Consumers subscribe to
// these rows only after all logs through the committed boundary have landed.
export const streamHead = onchainTable(
  "stream_head",
  (t) => ({
    ...boundary(t),
    revision: t.bigint().notNull(),
  }),
  (t) => ({
    pk: primaryKey({ columns: [t.scopeId, t.generationId, t.streamId] }),
  }),
);

export const checkpoint = onchainTable(
  "checkpoint",
  (t) => ({
    ...boundary(t),
    throughTimestamp: t.bigint().notNull(),
    previousHash: t.hex(),
    logCount: t.integer().notNull(),
    sourceCounts: t.jsonb().$type<Record<string, number>>().notNull(),
  }),
  (t) => ({
    pk: primaryKey({ columns: [t.scopeId, t.generationId, t.streamId, t.throughBlock] }),
  }),
);

export const eventLog = onchainTable(
  "event_log",
  (t) => ({
    ...stream(t),
    eventId: t.hex().notNull(),
    sourceId: t.text().notNull(),
    blockNumber: t.bigint().notNull(),
    blockHash: t.hex().notNull(),
    blockTimestamp: t.bigint().notNull(),
    transactionHash: t.hex().notNull(),
    transactionIndex: t.integer().notNull(),
    logIndex: t.integer().notNull(),
    emitter: t.hex().notNull(),
    kind: t.text().notNull(),
    topics: t.hex().array().notNull(),
    data: t.hex().notNull(),
  }),
  (t) => ({
    pk: primaryKey({ columns: [t.scopeId, t.generationId, t.streamId, t.eventId] }),
    position: uniqueIndex("event_position").on(
      t.scopeId,
      t.generationId,
      t.streamId,
      t.blockNumber,
      t.transactionIndex,
      t.logIndex,
    ),
    byTransaction: index("event_transaction").on(t.scopeId, t.generationId, t.streamId, t.transactionHash, t.logIndex),
    byEmitter: index("event_emitter").on(
      t.scopeId,
      t.generationId,
      t.streamId,
      t.emitter,
      t.blockNumber,
      t.transactionIndex,
      t.logIndex,
    ),
  }),
);

const executorEvent = (t: PgColumnsBuilders) => ({
  ...stream(t),
  eventId: t.hex().notNull(),
  executor: t.hex().notNull(),
  asset: t.hex().notNull(),
});

export const routeRegistration = onchainTable(
  "route_registration",
  (t) => ({
    ...executorEvent(t),
    factory: t.hex().notNull(),
    verifier: t.hex().notNull(),
    routePolicyVersion: t.integer().notNull(),
    issuer: t.hex().notNull(),
    routeDigest: t.hex().notNull(),
    positionId: t.bigint().notNull(),
    attestationPositionId: t.bigint(),
    route: t.jsonb().$type<RegisteredPath>().notNull(),
    evidence: t.text().$type<"calldata-and-state" | "state">().notNull(),
    bindingBlock: t.bigint().notNull(),
    bindingHash: t.hex().notNull(),
  }),
  (t) => ({
    pk: primaryKey({ columns: [t.scopeId, t.generationId, t.streamId, t.eventId] }),
    asset: uniqueIndex("registered_route_asset").on(t.scopeId, t.generationId, t.streamId, t.executor, t.asset),
  }),
);

export const clankerMarket = onchainTable(
  "clanker_market",
  (t) => ({
    ...executorEvent(t),
    poolId: t.hex().notNull(),
    tickSpacing: t.integer().notNull(),
    registrationEventId: t.hex().notNull(),
  }),
  (t) => ({
    pk: primaryKey({ columns: [t.scopeId, t.generationId, t.streamId, t.eventId] }),
    asset: uniqueIndex("clanker_market_asset").on(t.scopeId, t.generationId, t.streamId, t.executor, t.asset),
  }),
);

export const portfolio = onchainTable(
  "portfolio",
  (t) => ({
    ...stream(t),
    vault: t.hex().notNull(),
    sourceId: t.text().notNull(),
    factory: t.hex().notNull(),
    creator: t.hex().notNull(),
    token: t.hex().notNull(),
    creationEventId: t.hex().notNull(),
    seedEventId: t.hex().notNull(),
    initialShares: t.bigint().notNull(),
    initialSpend: t.bigint().notNull(),
    name: t.text(),
    symbol: t.text(),
    launchBlock: t.bigint().notNull(),
    isolated: t.boolean().notNull(),
  }),
  (t) => ({
    pk: primaryKey({ columns: [t.scopeId, t.generationId, t.streamId, t.vault] }),
    byFactory: index("portfolio_factory").on(t.scopeId, t.generationId, t.streamId, t.factory, t.launchBlock),
    creation: uniqueIndex("portfolio_creation").on(t.scopeId, t.generationId, t.streamId, t.creationEventId),
    seed: uniqueIndex("portfolio_seed").on(t.scopeId, t.generationId, t.streamId, t.seedEventId),
  }),
);

export const settlement = onchainTable(
  "settlement",
  (t) => ({
    ...stream(t),
    eventId: t.hex().notNull(),
    vault: t.hex().notNull(),
    kind: t.text().notNull(),
    actor: t.hex().notNull(),
    shares: t.bigint().notNull(),
    quote: t.bigint().notNull(),
    amounts: t.bigint().array().notNull(),
  }),
  (t) => ({
    pk: primaryKey({ columns: [t.scopeId, t.generationId, t.streamId, t.eventId] }),
    byVault: index("settlement_vault").on(t.scopeId, t.generationId, t.streamId, t.vault),
  }),
);

export const nativeRegistration = onchainTable(
  "native_registration",
  (t) => ({
    ...stream(t),
    eventId: t.hex().notNull(),
    factory: t.hex().notNull(),
    creator: t.hex().notNull(),
    vault: t.hex().notNull(),
    token: t.hex().notNull(),
    poolId: t.hex().notNull(),
    outstandingSupply: t.bigint().notNull(),
    creatorShares: t.bigint().notNull(),
    venue: t.hex().notNull(),
  }),
  (t) => ({
    pk: primaryKey({ columns: [t.scopeId, t.generationId, t.streamId, t.eventId] }),
    token: uniqueIndex("native_token").on(t.scopeId, t.generationId, t.streamId, t.factory, t.token),
    vault: uniqueIndex("native_vault").on(t.scopeId, t.generationId, t.streamId, t.factory, t.vault),
  }),
);

const binding = (t: PgColumnsBuilders) => ({
  ...stream(t),
  sourceId: t.text().notNull(),
  version: t.integer().notNull(),
  settlementToken: t.hex().notNull(),
  bindingBlock: t.bigint().notNull(),
  bindingHash: t.hex().notNull(),
});

export const factoryBinding = onchainTable(
  "factory_binding",
  (t) => ({
    ...binding(t),
    executor: t.hex().notNull(),
    implementation: t.hex().notNull(),
    factoryCodeHash: t.hex().notNull(),
    executorCodeHash: t.hex().notNull(),
    implementationCodeHash: t.hex().notNull(),
    routePolicyVersion: t.integer(),
    forkInstance: t.hex(),
    pinBlock: t.bigint(),
    pinHash: t.hex(),
  }),
  (t) => ({
    pk: primaryKey({ columns: [t.scopeId, t.generationId, t.streamId, t.sourceId] }),
  }),
);

export const vaultBinding = onchainTable(
  "vault_binding",
  (t) => ({
    ...binding(t),
    vault: t.hex().notNull(),
    creationEventId: t.hex().notNull(),
    implementation: t.hex().notNull(),
    assets: t.hex().array().notNull(),
    metadataUri: t.text(),
    depositRate: t.integer(),
    withdrawalRate: t.integer(),
    accumulationBps: t.integer(),
  }),
  (t) => ({
    pk: primaryKey({ columns: [t.scopeId, t.generationId, t.streamId, t.vault] }),
  }),
);

export const feeEscrow = onchainTable(
  "fee_escrow",
  (t) => ({
    ...binding(t),
    escrow: t.hex().notNull(),
    vault: t.hex().notNull(),
    creationEventId: t.hex().notNull(),
    protocolRecipient: t.hex().notNull(),
    initialCreatorRecipient: t.hex().notNull(),
    creatorRecipient: t.hex().notNull(),
  }),
  (t) => ({
    pk: primaryKey({ columns: [t.scopeId, t.generationId, t.streamId, t.escrow] }),
    vault: uniqueIndex("escrow_vault").on(t.scopeId, t.generationId, t.streamId, t.vault),
  }),
);

const payment = (t: PgColumnsBuilders) => ({
  ...stream(t),
  eventId: t.hex().notNull(),
  escrow: t.hex().notNull(),
  recipient: t.hex().notNull(),
  currency: t.hex().notNull(),
  amount: t.bigint().notNull(),
});

export const feeCredit = onchainTable("fee_credit", payment, (t) => ({
  pk: primaryKey({ columns: [t.scopeId, t.generationId, t.streamId, t.eventId] }),
}));

export const feeClaim = onchainTable(
  "fee_claim",
  (t) => ({
    ...payment(t),
    destination: t.hex().notNull(),
  }),
  (t) => ({
    pk: primaryKey({ columns: [t.scopeId, t.generationId, t.streamId, t.eventId] }),
  }),
);

export const recipientChange = onchainTable(
  "recipient_change",
  (t) => ({
    ...stream(t),
    eventId: t.hex().notNull(),
    escrow: t.hex().notNull(),
    previousRecipient: t.hex().notNull(),
    nextRecipient: t.hex().notNull(),
  }),
  (t) => ({
    pk: primaryKey({ columns: [t.scopeId, t.generationId, t.streamId, t.eventId] }),
  }),
);

export const feeBalance = onchainTable(
  "fee_balance",
  (t) => ({
    ...stream(t),
    escrow: t.hex().notNull(),
    recipient: t.hex().notNull(),
    currency: t.hex().notNull(),
    credited: t.bigint().notNull(),
    claimed: t.bigint().notNull(),
    outstanding: t.bigint().notNull(),
    lastEventId: t.hex().notNull(),
  }),
  (t) => ({
    pk: primaryKey({ columns: [t.scopeId, t.generationId, t.streamId, t.escrow, t.recipient, t.currency] }),
  }),
);

const vaultKey = (t: PgColumnsBuilders) => ({
  ...stream(t),
  vault: t.hex().notNull(),
});

export const vaultState = onchainTable(
  "vault_state",
  (t) => ({
    ...vaultKey(t),
    supply: t.bigint().notNull(),
    closed: t.boolean().notNull(),
    cashBalance: t.bigint(), // V2 has no retained cash account.
    lastEventId: t.hex().notNull(),
  }),
  (t) => ({
    pk: primaryKey({ columns: [t.scopeId, t.generationId, t.streamId, t.vault] }),
  }),
);

export const vaultAsset = onchainTable(
  "vault_asset",
  (t) => ({
    ...vaultKey(t),
    assetIndex: t.integer().notNull(),
    asset: t.hex().notNull(),
    childVault: t.hex(),
    collateral: t.bigint().notNull(),
    lastEventId: t.hex().notNull(),
  }),
  (t) => ({
    pk: primaryKey({ columns: [t.scopeId, t.generationId, t.streamId, t.vault, t.assetIndex] }),
    asset: uniqueIndex("vault_asset_address").on(t.scopeId, t.generationId, t.streamId, t.vault, t.asset),
  }),
);

export const position = onchainTable(
  "position",
  (t) => ({
    ...vaultKey(t),
    holder: t.hex().notNull(),
    balance: t.bigint().notNull(),
    lastEventId: t.hex().notNull(),
  }),
  (t) => ({
    pk: primaryKey({ columns: [t.scopeId, t.generationId, t.streamId, t.vault, t.holder] }),
    byHolder: index("position_holder").on(t.scopeId, t.generationId, t.streamId, t.holder, t.vault),
  }),
);

export const shareTransfer = onchainTable(
  "share_transfer",
  (t) => ({
    ...vaultKey(t),
    eventId: t.hex().notNull(),
    sender: t.hex().notNull(),
    recipient: t.hex().notNull(),
    shares: t.bigint().notNull(),
  }),
  (t) => ({
    pk: primaryKey({ columns: [t.scopeId, t.generationId, t.streamId, t.eventId] }),
    byVault: index("share_transfer_vault").on(t.scopeId, t.generationId, t.streamId, t.vault),
  }),
);

export const feeCharge = onchainTable(
  "fee_charge",
  (t) => ({
    ...vaultKey(t),
    eventId: t.hex().notNull(),
    holder: t.hex().notNull(),
    isDeposit: t.boolean().notNull(),
    gross: t.bigint().notNull(),
    totalFee: t.bigint().notNull(),
    protocolFee: t.bigint().notNull(),
    creatorFee: t.bigint().notNull(),
    accumulationFee: t.bigint().notNull(),
  }),
  (t) => ({
    pk: primaryKey({ columns: [t.scopeId, t.generationId, t.streamId, t.eventId] }),
    byVault: index("fee_charge_vault").on(t.scopeId, t.generationId, t.streamId, t.vault),
  }),
);

export const launchWindow = onchainTable(
  "launch_window",
  (t) => ({
    ...stream(t),
    hours: t.integer().notNull(),
    cutoff: t.bigint().notNull(),
    startBlock: t.bigint().notNull(),
    startHash: t.hex().notNull(),
    pinNumber: t.bigint().notNull(),
    pinHash: t.hex().notNull(),
    pinTimestamp: t.bigint().notNull(),
    factories: t.hex().array().notNull(),
  }),
  (t) => ({ pk: primaryKey({ columns: [t.scopeId, t.generationId, t.streamId] }) }),
);

export const clankerLaunch = onchainTable(
  "clanker_launch",
  (t) => ({
    ...stream(t),
    eventId: t.hex().notNull(),
    token: t.hex().notNull(),
    factory: t.hex().notNull(),
    version: t.text().notNull(),
    positionId: t.bigint(),
    paired: t.hex(),
    pairType: t.text(),
    poolId: t.hex(),
    position: t.jsonb().$type<{ token0: string; token1: string; fee: number }>(),
    name: t.text(),
    symbol: t.text(),
  }),
  (t) => ({
    pk: primaryKey({ columns: [t.scopeId, t.generationId, t.streamId, t.eventId] }),
    byToken: index("launch_token").on(t.scopeId, t.generationId, t.streamId, t.token),
  }),
);
