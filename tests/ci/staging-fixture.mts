import { publicRuntime } from "../../packages/fusion-read/src/publicRuntime.js";
import { APP_ORIGIN, COMPOSE_PROJECT, HOST_ROOT, IMAGE_REPOSITORY, INGRESS_IMAGE, INGRESS_PORTS, VOLUMES,
  type Container, type Handoff, type Snapshot, type StagingOrigins } from "../../scripts/deploy/staging-policy.mjs";

export const ORIGINS: StagingOrigins = { backend: "https://api-stage.example.com", wallet: "https://rpc-stage.example.com" };

export function fixture(): Handoff {
  const parsed = publicRuntime({ chainId: 8453, blockNumber: 1, blockHash: "0x" + "ab".repeat(32) }, {
    schemaVersion: 1, issuanceModel: "deposit", executionVersion: 2, chainId: 31337, deploymentBlock: 2,
    settlementToken: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    contracts: { factory: "0x" + "1".repeat(40), implementation: "0x" + "2".repeat(40), executor: "0x" + "3".repeat(40) },
  });
  if (parsed.kind === "error") throw new Error("Invalid public-runtime fixture");
  const current = HOST_ROOT + "/releases/d1adc1a";
  const make = (service: string, digit: string): Container => ({ id: digit.repeat(64), imageId: "sha256:" + "f".repeat(64),
    imageRef: "fusion-staging:d1adc1a", service, running: true, health: null, startedAt: "2026-12-21T00:00:00.000000000Z", restarts: 0,
    networkMode: "container:" + "a".repeat(64), ports: [],
    configFiles: ["compose.yaml", "compose.stage.yaml", "compose.ingress.yaml"].map(file => current + "/deploy/" + file),
    environment: ["ENV=STAGING", "APP_ENV=stage"], mounts: [] });
  const anvil = make("anvil", "a");
  anvil.networkMode = "fusion-lightsail_default";
  anvil.health = "healthy";
  anvil.ports = INGRESS_PORTS.map(binding => ({ ...binding }));
  anvil.mounts = [{ type: "volume", name: "fusion-lightsail_chain", destination: "/demo", writable: true },
    { type: "volume", name: "fusion-lightsail_cache", destination: "/cache", writable: true }];
  const backend = make("backend", "b");
  backend.health = "healthy";
  backend.mounts = [{ type: "volume", name: "fusion-lightsail_chain", destination: "/demo", writable: false },
    { type: "volume", name: "fusion-lightsail_catalog", destination: "/var/lib/fusion", writable: true }];
  const gateway = make("gateway", "c");
  const ingress: Container = { ...make("caddy", "d"), imageRef: INGRESS_IMAGE, imageId: "sha256:" + "1".repeat(64), environment: [],
    mounts: [{ type: "bind", name: "", destination: "/etc/caddy/Caddyfile", writable: false },
      { type: "volume", name: VOLUMES[3], destination: "/data", writable: true }] };
  const before: Snapshot = { current, containers: { anvil, backend, gateway, ingress }, binarySha256: "2".repeat(64),
    origins: { app: APP_ORIGIN, ...ORIGINS },
    authorizedDeployments: ["dpl_Previous"], runtime: parsed.value, head: { number: "0x10", hash: "0x" + "3".repeat(64) } };
  return { version: 1, sourceSha: "4".repeat(40), image: IMAGE_REPOSITORY + "@sha256:" + "5".repeat(64),
    transaction: "12345-1", project: COMPOSE_PROJECT, before };
}
