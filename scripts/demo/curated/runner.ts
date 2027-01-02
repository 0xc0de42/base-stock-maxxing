import { ok, type Result } from "@fusion/catalog-contracts";
import { checkAppBlock, type AppBlockError } from "../seed/app-block";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Contract, Interface, JsonRpcProvider, ZeroHash } from "ethers";
import { z } from "zod";
import { baseFork } from "../../../packages/fusion-read/src/baseFork";
import { INDEX_FACTORY_ABI, INDEX_VAULT_ABI } from "../../../packages/fusion-read/src/indexAbi";
import { parseIndexDeployment } from "../../../packages/fusion-read/src/indexDeployment";
import { VAULT_FEE_DEFAULTS } from "../../../frontend/src/fusion/index/vaultFees";
import { parallel } from "../seed/batches";
import { stageCurated } from "./stages";
import { SeedClient, seedForkMetadata, seedWallet } from "../seed-client";
import type { Address } from "../../../frontend/src/fusion/live/types";
import { asAddress, hashValue } from "../../../frontend/src/fusion/live/units";
import { integer } from "../settings.cts";
import { validateAccounts } from "../funding.cts";
import { activity, asset, collection, identity, nested, resolvePicks } from "./collection";
import { recipes, creators, type Recipe } from "./recipes";
import { artwork, verifyImage } from "./artwork";
import { CollectionProvider, readRun, save, type Run } from "./journal";
import { confirm, processRecipe, type Runtime } from "./trades";
import { localOrigin, simulationTransport } from "./routes";
import { previousCollection, verifyPreviousCollection } from "./previous";
import { previousShowcase } from "../showcase-journal";
import { recovery, showcase } from "../showcase";
import { releaseNaming, type Naming } from "../batch/naming";
import { batchPaths } from "../batch/journal";
import { batchEndpoint } from "../batch/endpoints";
import { failureExit, isInterruption, reportBlockFailure } from "../batch/interruption";
import { originalStocks } from "../original-stocks";
import { describeRunLockError, holdRunLock, type RunLock } from "../run-lock";

const root = "/demo";
/** Fresh presets keep `/demo/curated/v1`; a release batch writes under `/demo/batches/<sha>/curated/`. */
interface Scope {
  dir: string; required?: string; lock: string; naming: Naming; wallet: string;
}
const freshScope = (wallet: string): Scope => ({ dir: join(root, "curated/v1"),
  required: join(root, "curated-required.json"), lock: join(root, "population/runner.lock"), naming: { kind: "fresh" }, wallet });
const config = z.object({ configured: z.literal(true), localWalletRpc: z.string(), manifest: z.unknown() });
const actions = z.enum(["plan", "add", "verify", "optional", "init", "seed"]);
const json = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));

async function inventory(client: SeedClient, tip: number, width: number) {
  const { contracts, deploymentBlock } = client.manifest;
  const iface = new Interface(INDEX_FACTORY_ABI);
  const topic = iface.getEvent("PortfolioCreated")?.topicHash;
  assert(topic);
  const addresses: Address[] = [];
  const owners: Address[] = [];
  for (let n = deploymentBlock; n <= tip; n += 2000) {
    const logs = await client.provider.getLogs({ address: contracts.factory, topics: [topic],
      fromBlock: n, toBlock: Math.min(tip, n + 1999) });
    for (const log of logs) {
      const created = iface.decodeEventLog("PortfolioCreated", log.data, log.topics);
      addresses.push(asAddress(created.vault));
      owners.push(asAddress(created.creator));
    }
  }
  const names = new Map<string, Address[]>();
  await parallel(addresses, width, async address => {
    const v = new Contract(address, INDEX_VAULT_ABI, client.provider);
    const labels: string[] = await Promise.all([v.name({ blockTag: tip }), v.symbol({ blockTag: tip })]);
    for (const label of labels) {
      const key = label.normalize("NFKC").toLowerCase();
      names.set(key, [...names.get(key) ?? [], address]);
    }
  });
  return { addresses, names, owners };
}

async function budget(ctx: Runtime, wallets: Address[], rows: Recipe[], write: boolean, width: number) {
  const caps = new Map<number, number>();
  const add = (id: number, amount: number, key: string) => {
    if (!ctx.run.operations[key]) caps.set(id, (caps.get(id) ?? 0) + amount);
  };
  for (const row of rows) {
    add(row.creator, 5, row.key + "-create");
    for (const p of activity(row.id).purchases) add(p.buyer, p.budget, row.key + "-" + p.key);
  }
  await parallel([...caps], width, async ([index, cap]) => {
    const ready = await seedWallet(ctx.rpc, ctx.client.manifest.settlementToken, wallets[index], BigInt(cap) * 1_000_000n);
    if (write && ready.kind === "error") throw new Error("Curated wallet " + index + " " + ready.error);
  });
}

async function execute(mode: "plan" | "add" | "verify" | "seed", origin: URL, rpc: CollectionProvider, app: JsonRpcProvider,
  scope: Scope): Promise<Result<void, AppBlockError>> {
  const { dir, required, naming } = scope;
  const file = join(dir, "run.json");
  const write = mode === "add" || mode === "seed";
  const width = integer(process.env.DEMO_RPC_READ_CONCURRENCY, "DEMO_RPC_READ_CONCURRENCY", 1, 16);
  const pin = baseFork();
  const response = await fetch(new URL("/api/config", origin), { redirect: "error", signal: AbortSignal.timeout(12_000) });
  const active = config.parse(await response.json());
  const manifest = parseIndexDeployment(active.manifest);
  assert(active.localWalletRpc === scope.wallet && manifest.executionVersion === 5 &&
    manifest.chainId === 31337 && manifest.routePolicyVersion !== undefined, "Expected the local indexed vault preset");
  assert.deepEqual(manifest, parseIndexDeployment(json(join(root, "indexed.json"))));
  const info = seedForkMetadata(pin.blockNumber).parse(await rpc.send("anvil_metadata", []));
  assert.equal((await rpc.getBlock(pin.blockNumber))?.hash, pin.blockHash);
  const wallets = (await validateAccounts(rpc)).map(w => asAddress(w.address));
  const simulate = simulationTransport(origin);
  rpc.scheduleSeedReads(width);
  const client = new SeedClient(manifest, rpc, simulate);
  const head = await client.block();
  const initialBlock = await checkAppBlock(app, head, rpc.stop);
  if (initialBlock.kind === "error") return initialBlock;
  await client.validate(head);
  const result = collection(recipes);
  assert(result.kind === "ok" && result.value.length === 17, "Invalid curated collection");
  const rows = result.value;
  const roster = await inventory(client, head.number, width);
  const deployment = await rpc.getBlock(manifest.deploymentBlock);
  assert(deployment?.hash);
  const saved = readRun(dir);
  const context = join(dir, "context.json");
  const priorContext = existsSync(context) ? json(context) : undefined;
  const bootstrap = z.object({ scenario: z.string().optional(), factory: z.string() }).parse(json(join(root, "bootstrap.json")));
  const legacy = naming.kind === "fresh" && bootstrap.scenario === previousShowcase;
  if (legacy) assert(!write && saved && priorContext, recovery);
  if (naming.kind === "fresh" && !legacy && bootstrap.factory === manifest.contracts.factory)
    assert.equal(bootstrap.scenario, showcase.version, recovery);
  if (mode === "seed") assert(!saved, recovery);
  const previous = legacy ? previousCollection(priorContext) : undefined;
  assert(previous?.kind !== "error", recovery);
  const definition = { pin, manifest, deployment: deployment.hash, wallets, stocks: originalStocks, fees: VAULT_FEE_DEFAULTS,
    ...(previous ? previous.value : { creators, recipes, artwork: rows.map(row => artwork(row, naming)),
      activity: rows.map(row => activity(row.id)) }),
    ...(naming.kind === "release" && { batch: naming.tag.sha, originals: naming.originals }) };
  const digest = hashValue(definition);
  console.log("Reviewed fee defaults", VAULT_FEE_DEFAULTS);
  if (!saved && required && existsSync(required)) {
    const marker = z.object({ status: z.enum(["planned", "started"]) }).parse(json(required));
    assert(marker.status === "planned", "Missing curated journal. Restore matching evidence.");
  }
  const run: Run = saved ?? { version: 1, identity: digest, start: head, instance: info.instanceId,
    baseline: roster.addresses, operations: {}, registrations: {}, routes: {}, exits: {} };
  assert.equal(run.identity, digest, recovery);
  if (!legacy) assert(!Object.keys(run.registrations).length && !Object.keys(run.routes).length, recovery);
  const start = await rpc.getBlock(run.start.number);
  assert(start && start.hash === run.start.hash, "Collection fork changed");
  assert.deepEqual(roster.addresses.slice(0, run.baseline.length), run.baseline, "Original vaults changed");
  const snapshot = { ...definition, owners: roster.owners.slice(0, run.baseline.length) };
  if (priorContext !== undefined || saved) assert.equal(hashValue(priorContext ?? null), hashValue(snapshot), recovery);
  if (run.instance !== info.instanceId) console.log("Anvil restarted. Rechecking canonical receipts.");
  if (head.timestamp < start.timestamp) console.warn("History unavailable. Fork timestamps decreased.");
  const ctx: Runtime = { rpc, client, run, instance: info.instanceId, naming,
    save() { assert(write); save(file, run); } };
  const confirmed = Object.keys(run.operations).filter(key => run.operations[key].state === "confirmed");
  await parallel(confirmed, width, key => confirm(ctx, key, false));
  for (const [key, op] of Object.entries(run.operations))
    if (op.state !== "confirmed") await confirm(ctx, key, write);
  const hashes = Object.values(run.operations).map(op => op.state === "confirmed" ? op.hash : undefined);
  assert.equal(new Set(hashes).size, hashes.length, "Duplicate transaction evidence");
  if (previous) {
    await verifyPreviousCollection(ctx, previous.value, wallets, width);
    return checkAppBlock(app, head, rpc.stop);
  }
  const issues = new Map<string, string>();
  const images = new Map<string, string>();
  await parallel(rows, width, async row => {
    rpc.stop?.throwIfAborted();
    const { name, symbol } = identity(row, naming);
    const known = run.operations[row.key + "-create"]?.vault;
    for (const label of [name, symbol]) {
      const matches = roster.names.get(label.normalize("NFKC").toLowerCase()) ?? [];
      if (known ? matches.length !== 1 || matches[0] !== known : matches.length > 0)
        issues.set(row.key, "IDENTITY_CONFLICT");
    }
    const art = await verifyImage(origin, row, naming);
    if (art.kind === "ok") images.set(row.key, art.value.metadataURI);
    else if (!issues.has(row.key)) issues.set(row.key, art.error);
  });
  // A deliberately stale, read-only probe must reach the simulation handler.
  const probe = await simulate({ kind: "deposit", vault: manifest.contracts.factory, sender: wallets[4],
    blockHash: ZeroHash, shares: "1", limit: "1", deadline: String(head.timestamp + 300) });
  const supported = probe.kind === "error" && probe.error.code === "STALE_HASH";
  if (!supported) console.warn("Ordered simulation unavailable. Rebuild the integrated app before expansion.");
  await budget(ctx, wallets, rows, write, width);
  if (write) {
    assert(supported && images.size === rows.length, "Deployment is missing simulation or curated artwork");
    assert(!issues.size, "Seed preflight failed. Blocked dependencies " +
      [...issues].map(([key, reason]) => key + " " + reason).join(", "));
    await client.warmStocks(await client.block(), width);
    mkdirSync(dir, { recursive: true });
    if (!existsSync(context)) save(context, snapshot);
    ctx.save();
    if (required) save(required, { status: "started", identity: digest });
    await stageCurated(ctx, rows, wallets, images, width);
  }
  const children = new Map<string, Address>();
  const report = new Map<string, unknown>();
  const failures: unknown[] = [];
  async function verifyRecipe(row: Recipe) {
    rpc.stop?.throwIfAborted();
    const { name, symbol } = identity(row, naming);
    const uri = images.get(row.key);
    let reason = issues.get(row.key);
    for (const pick of row.picks) {
      if (pick.kind === "child" && !children.has(pick.key)) reason ??= "AWAITING_" + pick.key;
    }
    const picks = resolvePicks(row, children);
    let status = "planned";
    let pending: string | undefined;
    if (!reason && uri && picks.kind === "ok" && (mode !== "plan" || run.operations[row.key + "-create"])) {
      try {
        const address = await processRecipe(ctx, { ...row, name, symbol }, picks.value, uri, wallets, write);
        children.set(row.key, address);
        status = "verified";
      } catch (error) {
        pending = Object.entries(run.operations).find(([, op]) => op.state !== "confirmed")?.[0];
        reason = pending ? "PENDING_RECEIPT" : failureCode(error);
        status = pending ? "pending" : "failed";
        failures.push(error);
        console.warn(symbol, reason);
      }
    }
    const summary = { name, symbol, creator: wallets[row.creator],
      address: children.get(row.key) ?? run.operations[row.key + "-create"]?.vault,
      status: reason && status === "planned" ? "blocked" : status, reason, pending, activity: activity(row.id),
      assets: row.picks.map(p => ({ key: p.key, address: asset(p, children), bps: p.bps })) };
    console.log(JSON.stringify(summary));
    report.set(row.key, summary);
    if (pending) throw new Error("Reconcile " + pending + " before continuing");
  }
  for (const layer of [rows.filter(row => !nested(row)), rows.filter(nested)]) {
    await parallel(layer, width, verifyRecipe);
    if (write) save(join(dir, "report.json"), rows.filter(row => report.has(row.key)).map(row => report.get(row.key)));
  }
  console.log("Curated", children.size, "verified of", rows.length, "•", roster.addresses.length, "vaults at start");
  if (mode !== "plan") {
    if (!supported || children.size !== rows.length || new Set(children.values()).size !== rows.length)
      // One final failure makes the whole result final. Only interruptions leave something to resume.
      throw new Error("Collection incomplete. Inspect the reported slots.",
        { cause: failures.find(failure => !isInterruption(failure)) ?? failures[0] });
    const tip = await client.block();
    const finalBlock = await checkAppBlock(app, tip, rpc.stop);
    if (finalBlock.kind === "error") return finalBlock;
    if (tip.timestamp < start.timestamp) console.warn("History unavailable. Fork timestamps decreased.");
  }
  return ok(undefined);
}

function failureCode(error: unknown) {
  if (error instanceof Error) {
    const code = "simulationCode" in error ? error.simulationCode : "code" in error ? error.code : undefined;
    if (typeof code === "string" && /^[A-Z_]{2,48}$/.test(code)) return code;
    if (error.message === "Missing canonical operation") return "MISSING_OPERATION";
  }
  return "EXECUTION_FAILED";
}

/** `runner <mode>` or, for a release batch, `runner <mode> --batch <sha> --originals <count>`. */
function selectScope(args: string[]): { scope: Scope; origin: URL } | undefined {
  if (args.length === 0) {
    const selected = batchEndpoint(process.env);
    if (selected.kind === "error" || selected.value.kind !== "local") return undefined;
    return { scope: freshScope(selected.value.wallet), origin: selected.value.origin };
  }
  if (args.length !== 4 || args[0] !== "--batch" || args[2] !== "--originals" || !/^\d{1,4}$/.test(args[3])) return undefined;
  const naming = releaseNaming(args[1], Number(args[3]));
  const endpoint = batchEndpoint(process.env);
  if (naming.kind === "error" || naming.value.kind !== "release" || endpoint.kind === "error") return undefined;
  const paths = batchPaths(root, naming.value.tag.sha);
  return { origin: endpoint.value.origin, scope: { dir: paths.curatedRun,
    lock: join(paths.dir, "runner.lock"), naming: naming.value, wallet: endpoint.value.wallet } };
}

async function main() {
  const mode = actions.parse(process.argv[2]);
  assert(process.env.DEMO_INDEXED_PRESET === "1" && process.env.FUSION_BASE_FORK_FILE === "/demo/fork.json");
  const selected = selectScope(process.argv.slice(3));
  assert(selected, "Expected a local demo or a valid release batch");
  const { scope } = selected;
  const required = scope.required;
  const file = join(scope.dir, "run.json");
  if (mode === "init") {
    assert(required, "Release batches have no curated marker");
    writeFileSync(required, JSON.stringify({ status: "planned" }), { flag: "wx", flush: true });
    return;
  }
  if (mode === "optional" && (!required || !existsSync(required)) && !existsSync(file)) return;
  const origin = selected.origin, url = localOrigin(process.env.RPC_URL);
  assert(url, "Expected loopback demo ports");
  const batchStallTime = integer(process.env.RPC_BATCH_STALL_MS, "RPC_BATCH_STALL_MS", 0, 120000);
  let lock: RunLock | undefined;
  if (mode === "add" || mode === "seed") {
    mkdirSync(dirname(scope.lock), { recursive: true });
    const held = await holdRunLock(scope.lock);
    if (held.kind === "error") throw new Error(describeRunLockError(scope.lock, held.error));
    lock = held.value;
  }
  const rpc = new CollectionProvider(url.href, undefined, { cacheTimeout: -1, pollingInterval: 150, batchStallTime });
  rpc.stop = lock?.signal;
  const app = new JsonRpcProvider(new URL("/api/rpc", origin).href, undefined, { cacheTimeout: -1, batchStallTime });
  try {
    const result = await execute(mode === "optional" ? "verify" : mode, origin, rpc, app, scope);
    if (result.kind === "error") process.exitCode = reportBlockFailure(result.error);
  } finally {
    rpc.destroy();
    app.destroy();
    await lock?.release();
  }
}
main().catch((error: unknown) => {
  const readable = error instanceof Error && (!("code" in error) || error.code === "ERR_ASSERTION")
    && !/https?:|0x[a-f0-9]{80}/i.test(error.message);
  console.error(readable ? error.message.split("\n")[0].slice(0, 500) : failureCode(error));
  process.exitCode = failureExit(error);
});
