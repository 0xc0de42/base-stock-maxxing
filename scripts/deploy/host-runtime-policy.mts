/** Pure decisions for the host's boot and shutdown coordinator (host-runtime.mts): what a clean shutdown
 * record binds, and whether the machine that boots still matches it. */
import { z } from "zod";
import { err, ok, type Result } from "../../packages/catalog-contracts/src/result.js";
import { decodeRuntime, type PublicRuntime } from "../../packages/fusion-read/src/publicRuntime.js";
import { anvilStateSchema, chainReady, type AnvilState } from "./staging-anvil-policy.mjs";
import { HOST_ROOT, VOLUMES, configuredOrigins, containerId, imageId, releasePath, type Container, type DeployError, type Snapshot,
  type StagingOrigins } from "./staging-policy.mjs";

const STATE_ROOT = `${HOST_ROOT}/state`;
/** Exists only after a verified clean shutdown. A boot renames it away before it starts anything. */
export const SHUTDOWN_RECORD = `${STATE_ROOT}/clean-shutdown.json`;
export const CONSUMED_RECORD = `${STATE_ROOT}/consumed-shutdown.json`;

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const identity = z.strictObject({ id: z.string().refine(containerId), imageId: z.string().refine(imageId), startedAt: z.string().min(1) });
const SERVICES = ["anvil", "backend", "frontend", "reader", "ponder", "postgres", "ingress"] as const;
export type ServiceIdentities = Record<(typeof SERVICES)[number], z.infer<typeof identity>>;

/** Everything on disk that must be the same at the next boot. Collected once at shutdown and once at boot. */
const installationSchema = z.strictObject({
  current: z.string().refine(releasePath),
  binarySha256: digest,
  /** The release's Compose files and every role setting, so an edited host needs an operator. */
  settingsSha256: digest,
  /** The flushed chain state, its fork pin and its deployment manifest. */
  chainSha256: digest,
  volumes: z.array(z.string().regex(/^[a-z_-]+ \S+$/)).length(VOLUMES.length),
});
export type Installation = z.infer<typeof installationSchema>;

/** Parses the inspection script's lines: release, binary, settings and chain digests, then one line per volume. */
export function installation(output: string): Result<Installation, DeployError> {
  const [current, binarySha256, settingsSha256, chainSha256, ...volumes] = output.trim().split("\n");
  const parsed = installationSchema.safeParse({ current, binarySha256, settingsSha256, chainSha256, volumes });
  return parsed.success && VOLUMES.every((name, index) => parsed.data.volumes[index]?.startsWith(name + " "))
    ? ok(parsed.data) : err({ code: "HOST_INSTALLATION_INVALID" });
}

export interface ShutdownRecord {
  version: 1;
  installation: Installation;
  containers: ServiceIdentities;
  /** PostgreSQL's cluster identifier: a different or reinitialized database never passes as this one. */
  databaseSystem: string;
  origins: StagingOrigins;
  indexGeneration: string;
  runtime: PublicRuntime;
  state: AnvilState;
}

const recordSchema = z.strictObject({
  version: z.literal(1),
  installation: installationSchema,
  containers: z.strictObject({ anvil: identity, backend: identity, frontend: identity, reader: identity, ponder: identity, postgres: identity, ingress: identity }),
  databaseSystem: z.string().regex(/^\d{10,20}$/),
  origins: z.strictObject({ app: z.string(), wallet: z.string() }),
  indexGeneration: z.string().regex(/^g[a-f0-9]{1,37}$/),
  runtime: z.unknown(),
  state: anvilStateSchema,
});

export function shutdownRecord(input: unknown): Result<ShutdownRecord, DeployError> {
  const invalid = err({ code: "SHUTDOWN_RECORD_INVALID" });
  const parsed = recordSchema.safeParse(input);
  if (!parsed.success) return invalid;
  const runtime = decodeRuntime(parsed.data.runtime), origins = configuredOrigins(parsed.data.origins.app, parsed.data.origins.wallet);
  if (runtime.kind === "error" || origins.kind === "error" || chainReady(parsed.data.state, runtime.value).kind === "error") return invalid;
  return ok({ ...parsed.data, runtime: runtime.value, origins: origins.value });
}

export function serviceIdentities(containers: Snapshot["containers"]): ServiceIdentities {
  const of = ({ id, imageId, startedAt }: Container) => ({ id, imageId, startedAt });
  return { anvil: of(containers.anvil), backend: of(containers.backend), frontend: of(containers.frontend), reader: of(containers.reader),
    ponder: of(containers.ponder), postgres: of(containers.postgres), ingress: of(containers.ingress) };
}

/**
 * Whether the stopped machine is the one the record describes. A container that started after the shutdown,
 * for any reason, has another start time and makes the record stale.
 */
export function resumable(record: ShutdownRecord, current: Installation, containers: Container[]): Result<void, DeployError> {
  if (JSON.stringify(current.volumes) !== JSON.stringify(record.installation.volumes)) return err({ code: "SHUTDOWN_VOLUMES_CHANGED" });
  if (current.current !== record.installation.current || current.binarySha256 !== record.installation.binarySha256 ||
    current.settingsSha256 !== record.installation.settingsSha256) return err({ code: "SHUTDOWN_INSTALLATION_CHANGED" });
  if (current.chainSha256 !== record.installation.chainSha256) return err({ code: "SHUTDOWN_CHECKPOINT_CHANGED" });
  if (containers.length !== SERVICES.length) return err({ code: "SHUTDOWN_CONTAINERS_CHANGED" });
  for (const service of SERVICES) {
    const expected = record.containers[service];
    const found = containers.find(container => container.id === expected.id);
    if (!found || found.running || found.imageId !== expected.imageId || found.startedAt !== expected.startedAt)
      return err({ code: "SHUTDOWN_CONTAINERS_CHANGED" });
  }
  return ok(undefined);
}
