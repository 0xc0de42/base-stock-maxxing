/** Attaches only to signed V6 browser launches. No deployments or funding. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { FetchRequest, JsonRpcProvider, id, keccak256 } from "ethers";
import { z } from "zod";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { instanceId, json, save } from "../../scripts/contracts/strategy-journal.mts";
import { attach, checkEnvironment, endpoint, loadInputs, root, type Context } from "../../scripts/contracts/v6-operator-config.mts";
import { drive, readOperations, type Journal, type Mode } from "../../scripts/contracts/v6-operator-journal.mts";
import { recoverSnapshot, withSnapshot } from "../../scripts/contracts/v6-operator-snapshot.mts";
import { browser } from "./v6-operator-ledger.mts";
import { closeout, execute, state } from "./v6-operator-venues.mts";

const disclosure = "Disposable fork only. Remote settlement, LP positions and returns are unknown. No beneficiary is configured.";
function provenance() {
  const paths = ["scripts/contracts", "tests/fork"].flatMap(dir => readdirSync(dir)
    .filter(name => /^(v6-operator|strategy-(burn|journal|manifest|fork[.-]))/.test(name)).map(name => dir + "/" + name));
  const sourceHashes = Object.fromEntries(paths.map(path => [path, keccak256(readFileSync(path))]));
  return { revision: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(), sourceHashes };
}

async function run(ctx: Context, mode: Mode, directory: string): Promise<Result<string, string>> {
  const { provider, settings } = ctx;
  const { instance, launches, manifest } = settings;
  const configuration = id(json(settings));
  const path = directory + "/journal.json";
  const snapshot = directory + "/open-snapshot.json";
  if (existsSync(snapshot)) {
    if (mode !== "closeout") return err("CLOSEOUT_INTERRUPTED");
    const recovered = await recoverSnapshot(provider, snapshot, instance, configuration);
    if (recovered.kind === "error") return recovered;
    console.log("Restored interrupted closeout snapshot.");
  }
  const start = await provider.getBlock("latest");
  if (!start?.hash) return err("MISSING_HEAD");
  const stored = readOperations(path, instance, configuration);
  if (stored.kind === "error") return stored;
  if (stored.value.kind === "none" && mode !== "review") return err("REVIEW_REQUIRED");
  const journal: Journal = stored.value.kind === "some" ? stored.value.value : {
    version: 6, instance, configuration, firstBlock: start.number, firstHash: start.hash, entries: [], review: null,
  };
  if (journal.firstBlock <= manifest.deploymentBlock || (await provider.getBlock(journal.firstBlock))?.hash !== journal.firstHash)
    return err("FORK_CHANGED");
  ctx.blockTag = journal.firstBlock;
  const report = { ...provenance(), disclosure, configuration, settings, checks: ctx.checks };
  const reportPath = directory + "/" + (mode === "execute" ? "report" : mode) + ".json";
  const done = (status: string) => {
    if (mode !== "inspect") save(reportPath, { ...report, status, stage: ctx.stage });
  };
  try {
    if (mode === "review") {
      console.log(json({ settings, disclosure, actions: [
        "Buyer partial sale if missing, then bounded round trips until all thresholds are met",
        "Avantis investment, half redemption and full unwind",
        "One source burn per fixture receiver, pause LLP and trade with both burns outstanding",
        "Separate closeout command temporarily invests, redeems both holders, unwinds and restores the snapshot",
      ] }));
      const compiler = readFileSync("contracts/dist/manifest.json", "utf8");
      assert.equal(id(compiler), settings.compilerHash);
      writeFileSync(directory + "/compiler-manifest.json", compiler, { mode: 0o600 });
    }
    ctx.stage = "browser";
    const scenario = await browser(ctx);
    const replay = await drive(ctx, journal, path, mode === "closeout" ? "inspect" : mode, execute(ctx, scenario));
    if (replay.kind === "error") {
      done(replay.error);
      return replay;
    }
    if (mode === "closeout") {
      ctx.stage = "funded-snapshot";
      const funded = await state(ctx, scenario, start.number);
      assert.deepEqual(funded, ctx.checks.funded);
      const forked: Journal = { version: 6, configuration, instance, firstBlock: start.number, firstHash: start.hash,
        review: null, entries: [] };
      const baseline = { block: start.number, blockHash: start.hash, funded };
      ctx.checks.snapshot = baseline;
      save(directory + "/funded.json", { instance, configuration, launches, ...baseline });
      const result = await withSnapshot(provider, snapshot, instance, configuration, start.hash, async () => {
        const proof = await drive(ctx, forked, directory + "/closeout-journal.json", mode, closeout(ctx, scenario));
        return proof.kind === "error" ? proof : ok(true);
      });
      if (result.kind === "error") {
        done(result.error);
        return result;
      }
      assert.deepEqual(await state(ctx, scenario, start.number), funded);
      ctx.checks.restored = { block: start.number, blockHash: start.hash, balancesVerified: true };
    }
    if (mode !== "execute" && (await provider.getBlock("latest"))?.hash !== start.hash) return err("HEAD_CHANGED");
    assert.deepEqual(await instanceId(provider), { kind: "some", value: instance });
    done(replay.value);
    return ok(mode + " " + replay.value + " in " + directory);
  } catch (cause) {
    const code = cause instanceof assert.AssertionError ? "ACCOUNTING_OR_BINDING_MISMATCH" : "RPC_OR_EVIDENCE_FAILURE";
    done(code);
    return err(code);
  }
}

// Each process owns only its own file. An exited CLI cannot leave the
// operator permanently locked after a crash or lost submission response.
function otherWriter(directory: string) {
  return readdirSync(directory).some(name => {
    const match = /^writer-([1-9]\d*)\.lock$/.exec(name);
    if (!match || Number(match[1]) === process.pid) return false;
    try {
      process.kill(Number(match[1]), 0);
      return true;
    } catch (cause) {
      return !(cause instanceof Error && "code" in cause && cause.code === "ESRCH");
    }
  });
}

async function main(): Promise<Result<string, string>> {
  const mode = z.enum(["review", "execute", "inspect", "closeout"]).safeParse(process.argv[2] ?? "review");
  if (!mode.success || process.argv.length > 3) return err("INVALID_MODE");
  const env = checkEnvironment(process.env);
  if (env.kind === "error") return env;
  const inputs = loadInputs();
  if (inputs.kind === "error") return inputs;
  const request = new FetchRequest(endpoint);
  const send = request.getUrlFunc;
  request.getUrlFunc = async (req, signal) => {
    const response = await send(req, signal);
    if (response.statusCode >= 300 && response.statusCode < 400) return { ...response, statusCode: 400 };
    return response;
  };
  request.setThrottleParams({ maxAttempts: 1 });
  request.timeout = 60_000;
  const provider = new JsonRpcProvider(request, undefined, { cacheTimeout: -1, batchMaxCount: 75, batchStallTime: 1 });
  try {
    const settings = await attach(provider, inputs.value);
    if (settings.kind === "error") return settings;
    const { instance, upstream, launches } = settings.value;
    console.log("Base pin", upstream.blockNumber, upstream.blockHash, "instance", instance, "parent", launches.parent);
    const directory = root + "/" + instance + "/operator";
    const ctx: Context = { provider, settings: settings.value, checks: {}, time: 0, blockTag: 0, stage: "preflight" };
    const lock = directory + "/writer-" + process.pid + ".lock";
    if (mode.data !== "inspect") {
      mkdirSync(directory, { recursive: true });
      writeFileSync(lock, String(process.pid), { mode: 0o600 });
    }
    try {
      if (mode.data !== "inspect" && otherWriter(directory)) return err("WRITER_LOCKED");
      const result = await run(ctx, mode.data, directory);
      return result.kind === "error" ? err(ctx.stage + " " + result.error) : result;
    } finally {
      if (mode.data !== "inspect") unlinkSync(lock);
    }
  } finally {
    provider.destroy();
  }
}

main().then(result => {
  if (result.kind === "ok") console.log(result.value);
  else { console.error(result.error); process.exitCode = 1; }
}).catch(() => {
  console.error("OPERATOR_PREFLIGHT_OR_STORAGE_FAILURE");
  process.exitCode = 1;
});
