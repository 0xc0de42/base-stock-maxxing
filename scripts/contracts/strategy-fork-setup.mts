/** Start a fresh private fork in one terminal. Use the same environment for the runner. */
import { spawn } from "node:child_process";
import { prepareBaseAnvil } from "../demo/base-anvil.cts";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { Contract, JsonRpcProvider, JsonRpcSigner, parseEther, toQuantity } from "ethers";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { connectStrategyFork, strategyAddresses, strategyPin, strategyRpc } from "./strategy-fork.cts";

const archive = process.env.BASE_FORK_UPSTREAM_RPC_URL;
const output = resolve("test-results/vault-strategies");
const pinFile = resolve(output, "base-pin.json");

async function confirmUpstream(publicBase:string) {
  const provider = new JsonRpcProvider(publicBase, undefined, { batchMaxCount: 1 });
  try {
    return await provider.send("eth_chainId", []) === "0x2105" &&
      (await provider.getBlock(strategyPin.blockNumber))?.hash === strategyPin.blockHash;
  } catch {
    return false;
  } finally {
    provider.destroy();
  }
}

async function reachable() {
  try {
    await fetch(strategyRpc, { signal: AbortSignal.timeout(500) });
    return true;
  } catch {
    return false;
  }
}

async function fund(provider: JsonRpcProvider): Promise<Result<true, "FUNDING_FAILED" | "FRESH_FORK_REQUIRED">> {
  // Local transfers only. No minter role or token storage changes.
  const donor = "0x4e65fE4DbA92790696d040ac24Aa414708F5c0AB";
  const token = new Contract(strategyAddresses.usdc, [
    "function balanceOf(address) view returns(uint256)",
    "function transfer(address,uint256) returns(bool)",
  ], provider);
  const amount = 10_000_000_000n;
  try {
    if ((await provider.getBlockNumber()) !== strategyPin.blockNumber) return err("FRESH_FORK_REQUIRED");
    const gas = await provider.getBalance(donor);
    if (await token.balanceOf(donor) < 2n * amount) return err("FUNDING_FAILED");
    await provider.send("anvil_impersonateAccount", [donor]);
    const floor = parseEther("0.1");
    try {
      if (gas < floor) await provider.send("anvil_setBalance", [donor, toQuantity(floor)]);
      const transfer = token.connect(new JsonRpcSigner(provider, donor)).getFunction("transfer");
      for (const index of [0, 1]) {
        const signer = await provider.getSigner(index);
        const before = await token.balanceOf(signer.address);
        if (await transfer.staticCall(signer.address, amount) !== true) return err("FUNDING_FAILED");
        const receipt = await (await transfer(signer.address, amount)).wait(1, 30_000);
        if (receipt?.status !== 1 || await token.balanceOf(signer.address) !== before + amount)
          return err("FUNDING_FAILED");
        console.log("Local fork funding", signer.address, amount.toString(), receipt.hash);
      }
    } finally {
      await provider.send("anvil_stopImpersonatingAccount", [donor]);
      if (gas < floor) await provider.send("anvil_setBalance", [donor, toQuantity(gas)]);
    }
    return ok(true);
  } catch {
    return err("FUNDING_FAILED");
  }
}

async function prepare() {
  const connection = await connectStrategyFork();
  if (connection.kind === "error") return connection;
  try {
    return await fund(connection.value);
  } finally {
    connection.value.destroy();
  }
}

async function start(): Promise<Result<true, string>> {
  if (process.env.DISPOSABLE_VAULT_FORK !== "1" || process.env.RPC_URL !== strategyRpc ||
      resolve(process.env.FUSION_BASE_FORK_FILE ?? "") !== pinFile) return err("DISPOSABLE_FORK_REQUIRED");
  if (await reachable()) return err("PRIVATE_PORT_IN_USE");
  prepareBaseAnvil();
  if (!archive || !await confirmUpstream(archive)) return err("BASE_PIN_UNAVAILABLE");
  const home = resolve(".demo-local/vault-strategies");
  await mkdir(home, { recursive: true });
  await mkdir(output, { recursive: true });
  await writeFile(pinFile, JSON.stringify(strategyPin, null, 2) + "\n");
  const anvil = spawn(resolve(".demo-local/base-foundry/anvil"), [
    "--base", "--host", "127.0.0.1", "--port", "18545", "--chain-id", "31337",
    "--fork-url", archive, "--fork-block-number", String(strategyPin.blockNumber),
    "--cache-path", resolve(home, "cache"), "--quiet",
  ], { cwd: home, env: { HOME: home }, stdio: "ignore" });
  let stopped = false;
  anvil.once("error", () => { stopped = true; });
  anvil.once("exit", () => { stopped = true; });
  process.once("SIGINT", () => anvil.kill());
  process.once("SIGTERM", () => anvil.kill());
  for (let i = 0; i < 120 && !stopped; i++) {
    await pause(250);
    if (await reachable() && !stopped) {
      const ready = await prepare();
      if (ready.kind === "error") anvil.kill();
      return ready;
    }
  }
  anvil.kill();
  return err("ANVIL_START_FAILED");
}

start().then(result => {
  if (result.kind === "ok") console.log("Private strategy fork ready on 18545. Stop with Ctrl+C.");
  else {
    console.error(result.error);
    process.exitCode = 1;
  }
}).catch(() => {
  console.error("FIXTURE_SETUP_FAILED");
  process.exitCode = 1;
});
