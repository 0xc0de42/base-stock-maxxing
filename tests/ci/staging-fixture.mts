import { publicRuntime } from "../../packages/fusion-read/src/publicRuntime.js";
import { APP_ORIGIN, COMPOSE_PROJECT, HOST_ROOT, IMAGE_REPOSITORY, INGRESS_IMAGE, INGRESS_PORTS, VERCEL_TEAM, VERCEL_PROJECT, PREVIEW_FILE, POSTGRES_IMAGE, volume,
  type Container, type Handoff, type Snapshot, type StagingOrigins } from "../../scripts/deploy/staging-policy.mjs";

export const ORIGINS: StagingOrigins = { backend: "https://api-stage.example.com", wallet: "https://rpc-stage.example.com" };

export function fixture(): Handoff {
  const parsed = publicRuntime({ chainId: 8453, blockNumber: 1, blockHash: "0x" + "ab".repeat(32) }, {
    schemaVersion: 1, issuanceModel: "clanker-vault", executionVersion: 5, preview: "0x" + "4".repeat(40), routePolicyVersion: 1, chainId: 31337, deploymentBlock: 2,
    settlementToken: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    contracts: { factory: "0x" + "1".repeat(40), implementation: "0x" + "2".repeat(40), executor: "0x" + "3".repeat(40) },
  });
  if (parsed.kind === "error") throw new Error("Invalid public-runtime fixture");
  const current = HOST_ROOT + "/releases/d1adc1a";
  const make = (service: string, digit: string, ...keys: string[]): Container => ({ id: digit.repeat(64), imageId: "sha256:" + "f".repeat(64),
    imageRef: "fusion-staging:d1adc1a", service, running: true, health: null, startedAt: "2026-12-21T00:00:00.000000000Z", restarts: 0,
    networkMode: keys.length ? COMPOSE_PROJECT + "_" + keys[0] : "container:" + "a".repeat(64),
    networks: keys.map(key => COMPOSE_PROJECT + "_" + key), ports: [],
    configFiles: ["compose.yaml", "compose.stage.yaml", "compose.ingress.yaml", "release.override.json"].map(file => current + "/deploy/" + file),
    environment: ["ENV=STAGING", "APP_ENV=stage"], mounts: [] });
  const mount = (key: Parameters<typeof volume>[0], destination: string, writable = true) =>
    ({ type: "volume", name: volume(key), destination, writable });
  const bind = (destination: string, writable: boolean) => ({ type: "bind", name: destination, destination, writable });
  const anvil = make("anvil", "a", "database", "wallet", "sql");
  anvil.health = "healthy";
  anvil.mounts = [mount("chain", "/demo"), mount("cache", "/cache"), mount("runtime", "/run/fusion/stage/runtime", false),
    mount("operations", "/run/fusion/stage/operations"), bind("/run/fusion/stage/approval", false)];
  const backend = make("backend", "b", "api", "database", "sql");
  backend.health = "healthy";
  const binding = () => mount("binding", "/run/fusion/index", false);
  backend.mounts = [binding(), mount("identity", "/var/lib/fusion/metadata"), mount("runtime", "/run/fusion/stage/runtime"),
    mount("operations", "/run/fusion/stage/operations", false), bind("/run/fusion/stage/deployment", true), bind("/run/fusion/stage/preview", false)];
  const reader = make("reader", "c"), ponder = make("ponder", "e");
  reader.mounts = [binding()];
  ponder.health = "healthy";
  ponder.mounts = [binding()];
  const postgres = { ...make("postgres", "f", "database"), health: "healthy", imageRef: POSTGRES_IMAGE,
    mounts: [mount("postgres_data", "/var/lib/postgresql/data")], environment: [] };
  const ingress: Container = { ...make("caddy", "d", "api", "wallet"), imageRef: INGRESS_IMAGE, imageId: "sha256:" + "1".repeat(64), environment: [],
    ports: INGRESS_PORTS.map(binding => ({ ...binding })),
    mounts: [{ type: "bind", name: current + "/deploy/Caddyfile", destination: "/etc/caddy/Caddyfile", writable: false },
      mount("caddy_data", "/data")] };
  const before: Snapshot = { current, containers: { anvil, backend, reader, ponder, postgres, ingress }, binarySha256: "2".repeat(64), indexGeneration: "g1",
    origins: { app: APP_ORIGIN, ...ORIGINS },
    authorizedDeployments: ["dpl_Previous"], runtime: parsed.value, head: { number: "0x10", hash: "0x" + "3".repeat(64) } };
  return { version: 1, sourceSha: "4".repeat(40), image: IMAGE_REPOSITORY + "@sha256:" + "5".repeat(64),
    transaction: "12345-1", project: COMPOSE_PROJECT, before };
}

export const apiBindings = `VERCEL_OWNER_ID=${VERCEL_TEAM}\nVERCEL_PROJECT_ID=${VERCEL_PROJECT}\nPUBLIC_APP_ORIGIN=${APP_ORIGIN}\n` +
  `APP_ENV=stage\nBACKEND_AUTH_MODE=oidc\nSTAGE_DEPLOYMENT_IDS_FILE=${PREVIEW_FILE}\n`;

export function observations({ runtime, indexGeneration, head }: Snapshot) {
  const number = Number(head.number);
  const common = { version: 1, network: "fork", generation: runtime.generation, indexGeneration,
    coverage: { execution: { number, hash: head.hash }, local: { kind: "some", value: { throughBlock: number, throughHash: head.hash } },
      scheduled: { kind: "some", value: { throughBlock: number } } } };
  return {
    runtime: { ...runtime, ...common }, health: { ...common, status: "ok", catalogProtocolVersion: 1 },
    chain: { chainId: "0x7a69", walletChainId: "0x7a69", head, checkpointHash: head.hash, walletCheckpointHash: head.hash },
  };
}

export const inspected = (container: Container) => JSON.stringify({ ...container, project: COMPOSE_PROJECT, configFiles: container.configFiles.join(","),
  ports: container.ports.map(binding => ({ port: binding.port, binding: { HostIp: binding.hostIp, HostPort: binding.hostPort } })),
  mounts: container.mounts.map(mount => ({ Type: mount.type, Name: mount.name, Source: mount.name, Destination: mount.destination, RW: mount.writable })) });
