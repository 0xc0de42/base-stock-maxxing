/** Commands and read-only probes for starting the indexed runtime around an existing fork, shared by the
 * manual Anvil restart (staging-anvil.mts) and the host's boot coordinator (host-runtime.mts). */
import { setTimeout as delay } from "node:timers/promises";
import { err, type Result } from "../../packages/catalog-contracts/src/result.js";
import type { PublicRuntime } from "../../packages/fusion-read/src/publicRuntime.js";
import { START_ORDER, anvilState, type AnvilState } from "./staging-anvil-policy.mjs";
import { ROOT_ENV, cancellation, issueCredential, jsonCommand, type Host } from "./staging-host.mjs";
import { shellQuote as q, type DeployError } from "./staging-policy.mjs";

/** Read-only: chain, head, pin block, factory code and the 20 public test accounts, from Anvil's own port. */
function anvilProbeSource(runtime: PublicRuntime, checkpoint: string): string {
  const pin = "0x" + runtime.pin.blockNumber.toString(16);
  return `const rpc = async (method, params) => { const r = await fetch('http://127.0.0.1:8545', { method: 'POST', redirect: 'error', headers: {'content-type':'application/json'}, body: JSON.stringify({jsonrpc:'2.0',id:1,method,params}), signal: AbortSignal.timeout(15000) }); if (!r.ok) throw new Error('probe'); const x = await r.json(); if (x.error || x.id !== 1) throw new Error('probe'); return x.result; };
(async () => { try {
 const chainId = await rpc('eth_chainId', []);
 const head = await rpc('eth_getBlockByNumber', ['latest', false]);
 const pin = await rpc('eth_getBlockByNumber', [${JSON.stringify(pin)}, false]);
 const checkpoint = await rpc('eth_getBlockByNumber', [${JSON.stringify(checkpoint)}, false]);
 const code = await rpc('eth_getCode', [${JSON.stringify(runtime.manifest.contracts.factory)}, 'latest']);
 const accounts = [];
 for (const address of (await rpc('eth_accounts', [])).slice(0, 20)) {
  const eth = await rpc('eth_getBalance', [address, 'latest']);
  const usdc = await rpc('eth_call', [{ to: ${JSON.stringify(runtime.manifest.settlementToken)}, data: '0x70a08231' + address.slice(2).toLowerCase().padStart(64, '0') }, 'latest']);
  accounts.push({ address, eth, usdc });
 }
 console.log(JSON.stringify({ chainId, head: { number: head.number, hash: head.hash }, pinHash: pin.hash, checkpointHash: checkpoint.hash,
  factoryCodeSha256: require('node:crypto').createHash('sha256').update(code).digest('hex'), factoryCodeSize: (code.length - 2) / 2, accounts }));
} catch { process.exitCode = 1; } })();`;
}

export async function probeAnvil(host: Host, anvil: string, runtime: PublicRuntime, checkpoint: string): Promise<Result<AnvilState, DeployError>> {
  const raw = await jsonCommand(host, `docker exec ${q(anvil)} node --input-type=commonjs -e ${q(anvilProbeSource(runtime, checkpoint))}`, "anvil-state");
  return raw.kind === "error" ? raw : anvilState(raw.value);
}

/** Retries a read-only readiness probe; containers report healthy before every listener answers.
 * A `fatal` code is an answer rather than a missing one, so waiting cannot improve it. */
export async function untilReady<T>(run: () => Promise<Result<T, DeployError>>, fallback: DeployError,
  fatal: readonly string[] = []): Promise<Result<T, DeployError>> {
  let last: Result<T, DeployError> = err(fallback);
  for (let attempt = 0; attempt < 12; attempt++) {
    last = await run();
    if (last.kind === "ok" || cancellation.signal.aborted || fatal.includes(last.error.code)) return last;
    await delay(5000, undefined, { signal: cancellation.signal });
  }
  return last;
}

/** Polls Anvil's own probe until it answers; the container is healthy only after its archive preflight and state load. */
export const probeUntilReady = (host: Host, anvil: string, runtime: PublicRuntime, checkpoint: string) =>
  untilReady(() => probeAnvil(host, anvil, runtime, checkpoint), { code: "ANVIL_NOT_READY" });

/** Selects a fresh index generation in compose.env. A restarted node has a new instance, so it never reuses one. */
export function selectGeneration(generation: string): string {
  const file = q(ROOT_ENV + "/compose.env");
  return `awk -v generation=${q(generation)} ` +
    q('/^INDEX_GENERATION_ID=/ { print "INDEX_GENERATION_ID=" generation; ids++; next } ' +
      '/^DATABASE_SCHEMA=/ { print "DATABASE_SCHEMA=ponder_" generation; schemas++; next } ' +
      '{ print } END { if (ids != 1 || schemas != 1) exit 1 }') + ` ${file} > ${file}.next\n` +
    `chmod 600 ${file}.next\nmv -Tf ${file}.next ${file}\n`;
}

/** A cold staging index can take more than ten minutes to backfill from the public archive.
 * Keep the wait within the coordinator's 25 minute application budget. */
export function up(deployed: string, service: (typeof START_ORDER)[number]): string {
  const start = `${deployed} up -d --no-deps --no-build --pull never --force-recreate`;
  if (service === "reader" || service === "caddy")
    return `timeout --signal=TERM --kill-after=15s 120 ${start} ${service}\n`;
  const seconds = service === "ponder" ? 1200 : 600;
  return `timeout --signal=TERM --kill-after=15s ${seconds + 30} ${start} --wait --wait-timeout ${seconds} ${service}\n`;
}

/** Binds the new generation, indexes it, publishes its verified views and only then starts the API and the
 * application, which share a credential issued for this release. */
export const indexedApplications = (deployed: string, release: string) =>
  `${deployed} --profile jobs run --rm --no-deps -T provision\n` + up(deployed, "ponder") +
  `${deployed} --profile jobs run --rm --no-deps -T publish\n` + up(deployed, "reader") +
  issueCredential(release) + up(deployed, "backend") + up(deployed, "frontend");
