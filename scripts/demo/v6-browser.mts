/** Isolated V6 stack. Never reset, adopt, or top up another run's chain. */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { JsonRpcProvider } from "ethers";
import { z } from "zod";
import { parseIndexDeployment } from "../../packages/fusion-read/src/indexDeployment.js";
import { verifyStrategyWiring } from "../../packages/fusion-read/src/strategyWiring.js";
import { strategyPin } from "../contracts/strategy-fork.cts";
import { hash, save } from "../contracts/strategy-journal.mts";
import { prepareBaseAnvil } from "./base-anvil.cts";
import { checkedInstance, checkEnvironment, directory, fundFreshFork, origin, pinFile, restoredBlock, rpc } from "./v6-fixture.mts";

const actions = z.enum(["start", "check", "accept"]);
const env = process.env;
function run(program: string, ...args: string[]) {
  execFileSync(program, args, { env, stdio: "inherit" });
}
const script = (path: string, ...args: string[]) => run(process.execPath, "--import", "./scripts/register.mjs", path, ...args);
const compose = (project: string, ...args: string[]) => run("docker", "compose", "-p", project, "-f", "docker/v6-browser.compose.yaml", ...args);

async function accept(provider: JsonRpcProvider, instance: string) {
  const operator = resolve(directory, instance, "operator");
  const closeout = resolve(operator, "closeout.json");
  const before = await provider.getBlock("latest");
  script("tests/browser/v6-browser.mts");
  if (existsSync(closeout)) {
    const evidence = restoredBlock(JSON.parse(readFileSync(closeout, "utf8")),
      JSON.parse(readFileSync(resolve(operator, "journal.json"), "utf8")), instance);
    if (evidence.kind === "error") throw new Error(evidence.error);
    if ((await provider.getBlock(evidence.value.block))?.hash !== evidence.value.blockHash)
      throw new Error("The restored closeout block is no longer canonical.");
    script("tests/fork/v6-operator.mts", "inspect");
    if (!before?.hash || (await provider.getBlock("latest"))?.hash !== before.hash)
      throw new Error("Fork changed during inspection.");
    console.log("Verified prior acceptance without new transactions.");
    return;
  }
  for (const step of ["review", "execute", "inspect", "closeout"])
    script("tests/fork/v6-operator.mts", step);
}

async function main() {
  const args = parseArgs({ allowPositionals: true, options: { project: { type: "string" } } });
  const mode = actions.safeParse(args.positionals[0] ?? "start");
  const project = args.values.project ?? "fusion-v6-browser";
  if (!mode.success || args.positionals.length > 1 || !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(project))
    throw new Error("Use start, check, or accept with an optional --project name.");
  if (checkEnvironment(env).kind === "error") throw new Error("Use the dedicated V6 browser ports and pin only.");
  const start = mode.data !== "check";
  const funding = resolve(directory, "funding.json");
  const manifest = resolve(directory, "manifest.json");
  if (start) {
    prepareBaseAnvil();
    mkdirSync(directory, { recursive: true });
    if (!existsSync(pinFile)) save(pinFile, strategyPin);
    compose(project, "build", "backend");
    compose(project, "up", "-d", "--wait", "--no-recreate", "rpc");
  }
  await fetch(rpc, { signal: AbortSignal.timeout(3000) });
  const provider = new JsonRpcProvider(rpc, undefined, { batchMaxCount: 1, pollingInterval: 200, cacheTimeout: -1 });
  try {
    const fresh = !existsSync(funding);
    if (fresh && (!start || existsSync(manifest))) throw new Error("Missing V6 funding evidence.");
    const result = fresh ? await fundFreshFork(provider, mode.data) : await checkedInstance(provider);
    if (result.kind === "error") throw new Error(result.error);
    const saved = z.object({ instance: hash }).parse(JSON.parse(readFileSync(funding, "utf8")));
    if (saved.instance !== result.value) throw new Error("Different fork instance. Archive prior evidence before a new run.");
    console.log("Verified Base pin", strategyPin.blockNumber, strategyPin.blockHash, "instance", result.value);
    if (start && !existsSync(manifest)) {
      if (!fresh) throw new Error("Incomplete previous deployment. Inspect the fork before resuming.");
      run("npm", "--prefix", "contracts", "run", "compile");
      script("scripts/contracts/deploy-v6-browser.cts");
    }
    const source: unknown = JSON.parse(readFileSync(manifest, "utf8"));
    const expected = parseIndexDeployment(source);
    if (expected.executionVersion !== 6 || z.object({ instance: hash }).parse(source).instance !== saved.instance)
      throw new Error("Expected the V6 deployment for the funded fork.");
    const block = await provider.getBlock("latest");
    if (!block?.hash) throw new Error("Missing fork head.");
    await verifyStrategyWiring(provider, expected, block.number);
    if ((await provider.getBlock(block.number))?.hash !== block.hash) throw new Error("Fork changed during validation.");
    if (start) {
      compose(project, "up", "-d", "--no-deps", "--no-build", "--wait", "backend", "frontend");
    }
    const config = await fetch(origin + "/api/config", { redirect: "error", signal: AbortSignal.timeout(15000) });
    const app = z.object({
      configured: z.literal(true), localWalletRpc: z.literal(rpc), manifest: z.unknown(),
    }).parse(await config.json());
    if (!config.ok || !isDeepStrictEqual(parseIndexDeployment(app.manifest), expected))
      throw new Error("The browser selected a different deployment.");
    console.log("V6 browser ready", origin, expected.contracts.factory);
    if (mode.data === "accept") await accept(provider, saved.instance);
  } finally {
    provider.destroy();
  }
}
main().catch(error => {
  console.error("V6 fixture stopped.", error instanceof Error ? error.message : "Unexpected setup failure");
  process.exitCode = 1;
});
