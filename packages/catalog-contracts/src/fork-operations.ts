import { z } from "zod";
import { routeStatusSchema } from "./vault-route.js";
import { indexIdentifier } from "./index-connections.js";
import { addressSchema, hashSchema, timestampSchema, uint256Schema } from "./primitives.js";

const hash = hashSchema.toLowerCase().refine((value) => !/^0x0+$/.test(value));
const address = addressSchema.toLowerCase().refine((value) => !/^0x0+$/.test(value));
export const fork = z.strictObject({
  profile: z.enum(["demo", "dev", "stage"]),
  chainId: z.literal(31337),
  scopeId: indexIdentifier,
  generationId: indexIdentifier,
  runtimeGeneration: z.string().regex(/^[0-9a-f]{64}$/),
  pinNumber: z.int().positive(),
  pinHash: hash,
  instanceId: hash,
  deploymentHash: hash,
  factory: address,
  executor: address,
  headHash: hash,
});
export type ForkProfile = z.output<typeof fork>;

export const verifier = z.strictObject({
  fork,
  implementation: z.literal("LocalClankerVaultExecution"),
  policy: z.literal(1),
  verifier: address,
});
export const readiness = z.strictObject({
  binding: verifier,
  observedAtMs: timestampSchema,
  expiresAtMs: timestampSchema,
});
export type VerifierReadiness = z.output<typeof readiness>;

// Public development account 16. Neither request bodies nor configuration
// select the signer. The launcher verifies this address against the node.
export const localVerifier = "0x2546bcd3c84621e976d8185a91a922ae77ecec30";
export const verifierLeaseMs = 30_000;

const pool = z.strictObject({
  currency0: address,
  currency1: address,
  fee: z.int().min(0).max(0xffffff),
  tickSpacing: z.int().min(1).max(0x7fffff),
  hooks: addressSchema.toLowerCase(),
});
const route = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("v3"),
    tokens: z.array(address).min(2).max(3),
    fees: z.array(z.int().positive().max(0xffffff)).min(1).max(2),
  }),
  z.strictObject({ kind: z.literal("v4"), pools: z.array(pool).min(1).max(2) }),
]);

// Private Fusion-to-launcher evidence for one explicit selection. Public
// requests contain only the identity in routeRequestSchema.
export const registrationEvidence = z.strictObject({
  fork,
  token: address,
  issuer: address,
  launch: z.strictObject({
    eventId: hash,
    blockNumber: z.int().positive(),
    blockHash: hash,
    transactionHash: hash,
    transactionIndex: z.int().nonnegative(),
    logIndex: z.int().nonnegative(),
  }),
  route,
  digest: hash,
  positionId: uint256Schema,
  expiresAtMs: timestampSchema,
});
export type RegistrationEvidence = z.output<typeof registrationEvidence>;

export const operation = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("readiness"), fork }),
  z.strictObject({ kind: z.literal("approval"), fork, hash }),
  z.strictObject({ kind: z.literal("register"), evidence: registrationEvidence }),
]);
export type ForkOperation = z.output<typeof operation>;

export const stageRemoval = z
  .strictObject({
    hash,
    sender: addressSchema,
    nonce: z.int().positive(),
    chainId: z.literal(31337),
    target: addressSchema,
    dataHash: hash,
    deploymentBlock: z.int().positive(),
    deploymentHash: hash,
    blockNumber: z.int().positive(),
    blockHash: hash,
    nextNonce: z.int().nonnegative(),
    status: z.literal("removed"),
    mode: z.literal("operator"),
    poolBefore: z.literal(1),
    poolAfter: z.literal(0),
  })
  .refine((proof) => proof.nextNonce < proof.nonce && proof.blockNumber >= proof.deploymentBlock);
export type StageRemoval = z.output<typeof stageRemoval>;

export const registrationReply = z.strictObject({ fork, token: address, digest: hash, status: routeStatusSchema });
export const approvalReply = z.strictObject({ fork, proof: stageRemoval });
export type OperationReply =
  | VerifierReadiness
  | z.output<typeof registrationReply>
  | z.output<typeof approvalReply>
  | "NO_EVIDENCE"
  | "UNVERIFIED"
  | "UNAVAILABLE";
