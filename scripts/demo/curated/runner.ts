import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Contract, Interface, JsonRpcProvider, ZeroHash, formatUnits } from "ethers";
import { z } from "zod";
import { hashSchema } from "@fusion/catalog-contracts";
import { baseFork } from "../../../packages/fusion-read/src/baseFork";
import { INDEX_FACTORY_ABI, INDEX_VAULT_ABI, INDEX_ERC20_ABI } from "../../../packages/fusion-read/src/indexAbi";
import { parseIndexDeployment } from "../../../packages/fusion-read/src/indexDeployment";
import stocks from "../../../backend/src/catalog/cstockPools.json";
import { VAULT_FEE_DEFAULTS } from "../../../frontend/src/fusion/index/vaultFees";
import { IndexClient } from "../../../frontend/src/fusion/index/client";
import type { Address } from "../../../frontend/src/fusion/live/types";
import { asAddress, hashValue } from "../../../frontend/src/fusion/live/units";
import { integer } from "../settings.cts";
import { validateAccounts } from "../funding.cts";
import { activity, asset, collection, identity, resolvePicks } from "./collection";
import { recipes, creators, clanker, type Recipe } from "./recipes";
import { artwork, verifyImage } from "./artwork";
import { CollectionProvider, readRun, save, type Run } from "./journal";
import { confirm, processRecipe, type Runtime } from "./trades";
import { localOrigin, routes, simulationTransport } from "./routes";

const root = "/demo";
const dir = join(root, "curated/v1");
const required = join(root, "curated-required.json");
const file = join(dir, "run.json");
const config = z.object({ configured: z.literal(true), localWalletRpc: z.string(), manifest: z.unknown() });
const actions = z.enum(["plan", "add", "verify", "optional", "init"]);
const json = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));

async function inventory(client: IndexClient, tip: number) {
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
  for (let i = 0; i < addresses.length; i += 12) {
    await Promise.all(addresses.slice(i, i + 12).map(async address => {
      const v = new Contract(address, INDEX_VAULT_ABI, client.provider);
      const labels: string[] = await Promise.all([v.name({ blockTag: tip }), v.symbol({ blockTag: tip })]);
      for (const label of labels) {
        const key = label.normalize("NFKC").toLowerCase();
        names.set(key, [...names.get(key) ?? [], address]);
      }
    }));
  }
  return { addresses, names, owners };
}

async function budget(ctx: Runtime, wallets: Address[], rows: Recipe[], write: boolean) {
  const caps = new Map<number, number>();
  const add = (id: number, amount: number, key: string) => {
    if (!ctx.run.operations[key]) caps.set(id, (caps.get(id) ?? 0) + amount);
  };
  for (const row of rows) {
    add(row.creator, 5, row.key + "-create");
    for (const p of activity(row.id).purchases) add(p.buyer, p.budget, row.key + "-" + p.key);
  }
  const token = new Contract(ctx.client.manifest.settlementToken, INDEX_ERC20_ABI, ctx.rpc);
  for (const [index, cap] of caps) {
    const account = wallets[index];
    const [balance, gas, nonce, pending] = await Promise.all([token.balanceOf(account), ctx.rpc.getBalance(account),
      ctx.rpc.getTransactionCount(account), ctx.rpc.getTransactionCount(account, "pending")]);
    const ready = balance >= BigInt(cap) * 1_000_000n && gas > 0n && nonce === pending;
    console.log("Wallet", index, account, "cap", cap, "USDC, available", formatUnits(balance, 6),
      "gas balance", formatUnits(gas, 18), "ETH", ready ? "ready" : "blocked");
    if (write) assert(ready, "Check wallet balance and pending transactions");
  }
}

async function execute(mode: "plan" | "add" | "verify", origin: URL, rpc: CollectionProvider, app: JsonRpcProvider) {
  const write = mode === "add";
  const pin = baseFork();
  const response = await fetch(new URL("/api/config", origin), { redirect: "error", signal: AbortSignal.timeout(12_000) });
  const active = config.parse(await response.json());
  const manifest = parseIndexDeployment(active.manifest);
  assert(active.localWalletRpc === process.env.RPC_URL && manifest.executionVersion === 6 &&
    manifest.chainId === 31337 && manifest.routePolicyVersion === 1, "Expected the local V6 preset");
  assert.deepEqual(manifest, parseIndexDeployment(json(join(root, "indexed.json"))));
  const info = z.object({ instanceId: hashSchema, chainId: z.literal(31337),
    forkedNetwork: z.object({ forkBlockNumber: z.literal(pin.blockNumber) }) }).parse(await rpc.send("anvil_metadata", []));
  assert.equal((await rpc.getBlock(pin.blockNumber))?.hash, pin.blockHash);
  const wallets = (await validateAccounts(rpc)).map(w => asAddress(w.address));
  const simulate = simulationTransport(origin);
  const client = new IndexClient(manifest, rpc, simulate);
  const head = await client.block();
  assert.equal((await app.getBlock(head.number))?.hash, head.hash);
  await client.validate(head);
  const result = collection(recipes);
  assert(result.kind === "ok" && result.value.length === 36, "Invalid curated collection");
  const rows = result.value;
  const roster = await inventory(client, head.number);
  const deployment = await rpc.getBlock(manifest.deploymentBlock);
  assert(deployment?.hash);
  const definition = { pin, manifest, deployment: deployment.hash, wallets, creators, clanker, stocks: stocks.pools,
    recipes, artwork: rows.map(artwork), activity: rows.map(row => activity(row.id)), fees: VAULT_FEE_DEFAULTS };
  const digest = hashValue(definition);
  console.log("Reviewed fee defaults", VAULT_FEE_DEFAULTS);
  const saved = readRun(dir);
  if (!saved && existsSync(required)) {
    const marker = z.object({ status: z.enum(["planned", "started"]) }).parse(json(required));
    assert(marker.status === "planned", "Missing curated journal. Restore matching evidence.");
  }
  const run: Run = saved ?? { version: 1, identity: digest, start: head, instance: info.instanceId,
    baseline: roster.addresses, operations: {}, registrations: {}, routes: {}, exits: {} };
  assert.equal(run.identity, digest, "Collection definition or deployment changed");
  const start = await rpc.getBlock(run.start.number);
  assert(start && start.hash === run.start.hash, "Collection fork changed");
  assert.deepEqual(roster.addresses.slice(0, run.baseline.length), run.baseline, "Original vaults changed");
  const context = join(dir, "context.json");
  const snapshot = { ...definition, owners: roster.owners.slice(0, run.baseline.length) };
  if (existsSync(context)) assert.equal(hashValue(json(context)), hashValue(snapshot), "Saved collection changed");
  if (run.instance !== info.instanceId) console.log("Anvil restarted. Rechecking canonical receipts.");
  if (head.timestamp < start.timestamp) console.warn("History unavailable. Fork timestamps decreased.");
  const ctx: Runtime = { rpc, client, run, instance: info.instanceId,
    save() { assert(write); save(file, run); } };
  const confirmed = Object.keys(run.operations).filter(key => run.operations[key].state === "confirmed");
  for (let i = 0; i < confirmed.length; i += 8)
    await Promise.all(confirmed.slice(i, i + 8).map(key => confirm(ctx, key, false)));
  for (const [key, op] of Object.entries(run.operations))
    if (op.state !== "confirmed") await confirm(ctx, key, write);
  const hashes = Object.values(run.operations).map(op => op.state === "confirmed" ? op.hash : undefined);
  assert.equal(new Set(hashes).size, hashes.length, "Duplicate transaction evidence");
  const issues = new Map<string, string>();
  const images = new Map<string, string>();
  for (const row of rows) {
    const { name, symbol } = identity(row);
    const known = run.operations[row.key + "-create"]?.vault;
    for (const label of [name, symbol]) {
      const matches = roster.names.get(label.normalize("NFKC").toLowerCase()) ?? [];
      if (known ? matches.length !== 1 || matches[0] !== known : matches.length > 0)
        issues.set(row.key, "IDENTITY_CONFLICT");
    }
    const art = await verifyImage(origin, row);
    if (art.kind === "ok") images.set(row.key, art.value.metadataURI);
    else if (!issues.has(row.key)) issues.set(row.key, art.error);
  }
  // A deliberately stale, read-only probe must reach the simulation handler.
  const probe = await simulate({ kind: "deposit", vault: manifest.contracts.factory, sender: wallets[4],
    blockHash: ZeroHash, shares: "1", limit: "1", deadline: String(head.timestamp + 300) });
  const supported = probe.kind === "error" && probe.error.code === "STALE_HASH";
  if (!supported) console.warn("Ordered simulation unavailable. Rebuild the integrated app before expansion.");
  await budget(ctx, wallets, rows, write);
  if (write) {
    assert(supported && images.size === rows.length, "Deployment is missing simulation or curated artwork");
    if (!saved && issues.size) throw new Error("Unjournaled curated identity. Check the original volume.");
    mkdirSync(dir, { recursive: true });
    if (!existsSync(context)) save(context, snapshot);
    ctx.save();
    save(required, { status: "started", identity: digest });
  }
  const routeIssues = await routes(ctx, origin, mode);
  const children = new Map<string, Address>();
  const report = [];
  for (const row of rows) {
    const { name, symbol } = identity(row);
    const uri = images.get(row.key);
    let reason = issues.get(row.key);
    for (const pick of row.picks) {
      if (pick.kind === "clanker") reason ??= routeIssues.get(pick.key);
      if (pick.kind === "child" && !children.has(pick.key)) reason ??= "AWAITING_" + pick.key;
    }
    const picks = resolvePicks(row, children);
    let status = "planned";
    let pending: string | undefined;
    if (!reason && uri && picks.kind === "ok" && (mode !== "plan" || run.operations[row.key + "-create"])) {
      try {
        const address = await processRecipe(ctx, row, picks.value, uri, wallets, write);
        children.set(row.key, address);
        status = "verified";
      } catch (error) {
        pending = Object.entries(run.operations).find(([, op]) => op.state !== "confirmed")?.[0];
        reason = pending ? "PENDING_RECEIPT" : failureCode(error);
        status = pending ? "pending" : "failed";
        console.warn(symbol, reason);
      }
    }
    const summary = { name, symbol, creator: wallets[row.creator],
      address: children.get(row.key) ?? run.operations[row.key + "-create"]?.vault,
      status: reason && status === "planned" ? "blocked" : status, reason, pending, activity: activity(row.id),
      assets: row.picks.map(p => ({ key: p.key, address: asset(p, children), bps: p.bps })) };
    console.log(JSON.stringify(summary));
    report.push(summary);
    if (write) save(join(dir, "report.json"), report);
    if (pending) throw new Error("Reconcile " + pending + " before continuing");
  }
  console.log("Curated", children.size, "verified of", rows.length, "•", roster.addresses.length, "vaults at start");
  if (mode !== "plan") {
    assert(supported && children.size === rows.length && new Set(children.values()).size === rows.length,
      "Collection incomplete. Inspect the reported slots.");
    const tip = await client.block();
    assert.equal((await app.getBlock(tip.number))?.hash, tip.hash);
    if (tip.timestamp < start.timestamp) console.warn("History unavailable. Fork timestamps decreased.");
  }
}

function failureCode(error: unknown) {
  if (error instanceof Error) {
    const code = "simulationCode" in error ? error.simulationCode : "code" in error ? error.code : undefined;
    if (typeof code === "string" && /^[A-Z_]{2,48}$/.test(code)) return code;
    if (error.message === "Missing canonical operation") return "MISSING_OPERATION";
  }
  return "EXECUTION_FAILED";
}

async function main() {
  const mode = actions.parse(process.argv[2]);
  assert(process.env.DEMO_INDEXED_PRESET === "1" && process.env.FUSION_BASE_FORK_FILE === "/demo/fork.json");
  if (mode === "init") {
    writeFileSync(required, JSON.stringify({ status: "planned" }), { flag: "wx", flush: true });
    return;
  }
  if (mode === "optional" && !existsSync(required) && !existsSync(file)) return;
  const origin = localOrigin(process.env.FRONTEND_URL), url = localOrigin(process.env.RPC_URL);
  assert(origin && url, "Expected loopback demo ports");
  const lock = join(root, "population/runner.lock");
  if (mode === "add") writeFileSync(lock, String(process.pid), { flag: "wx", flush: true });
  const batchStallTime = integer(process.env.RPC_BATCH_STALL_MS, "RPC_BATCH_STALL_MS", 0, 120000);
  const rpc = new CollectionProvider(url.href, undefined, { cacheTimeout: -1, pollingInterval: 150, batchStallTime });
  const app = new JsonRpcProvider(new URL("/api/rpc", origin).href, undefined, { cacheTimeout: -1, batchStallTime });
  try { await execute(mode === "optional" ? "verify" : mode, origin, rpc, app); }
  finally {
    rpc.destroy();
    app.destroy();
    if (mode === "add") unlinkSync(lock);
  }
}
main().catch((error: unknown) => {
  const readable = error instanceof Error && (!("code" in error) || error.code === "ERR_ASSERTION")
    && !/https?:|0x[a-f0-9]{80}/i.test(error.message);
  console.error(readable ? error.message.split("\n")[0].slice(0, 200) : failureCode(error));
  process.exitCode = 1;
});
