"use strict";
import fs = require("node:fs");
import path = require("node:path");
import { spawn } from "node:child_process";
import { mnemonic as publicMnemonic } from "./accounts.cts";
const fork = require("../../contracts/config/base-fork.json");
import { integer, scenario } from "./settings.cts";
const root = process.env.DEMO_STATE_DIR || "/demo";
const rpcPort = () =>
  integer(process.env.DEMO_RPC_PORT ?? "8545", "DEMO_RPC_PORT", 1024, 65535);
const rpcUrl = () =>
  process.env.LOCAL_BASE_RPC_URL ?? `http://127.0.0.1:${rpcPort()}`;

async function rpc(
  url: string | URL | Request,
  method: string,
  params: unknown[] = [],
) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(25000),
  });
  if (!response.ok) throw new Error(`${method}: HTTP ${response.status}`);
  const body = await response.json();
  if (body.error || body.result === undefined)
    throw new Error(
      `${method} failed (RPC code ${body.error?.code ?? "missing result"}).`,
    );
  return body.result;
}
function child(command: string, args: readonly string[]) {
  const processChild = spawn(command, args, { stdio: "inherit" });
  const stop = (signal: NodeJS.Signals | number | undefined) =>
    processChild.kill(signal);
  const term = () => stop("SIGTERM"),
    interrupt = () => stop("SIGINT");
  process.once("SIGTERM", term);
  process.once("SIGINT", interrupt);
  processChild.once("error", () => {
    console.error(`Could not start ${command}.`);
    process.exitCode = 1;
  });
  processChild.once("exit", (code, signal) => {
    process.off("SIGTERM", term);
    process.off("SIGINT", interrupt);
    process.exitCode = code ?? (signal ? 1 : 0);
  });
}
async function main() {
  switch (process.argv[2]) {
    case "anvil": {
      const upstream = process.env.BASE_FORK_UPSTREAM_RPC_URL;
      if (
        !upstream ||
        !["https:", "http:"].includes(new URL(upstream).protocol)
      )
        throw new Error(
          "Set BASE_FORK_UPSTREAM_RPC_URL to an archive-capable Base RPC.",
        );
      try {
        if (Number(await rpc(upstream, "eth_chainId")) !== fork.upstreamChainId)
          throw new Error("Wrong chain.");
        const block = await rpc(upstream, "eth_getBlockByNumber", [
          "0x" + fork.blockNumber.toString(16),
          false,
        ]);
        if (block?.hash !== fork.blockHash) throw new Error("Wrong block.");
        const code = await rpc(upstream, "eth_getCode", [
          fork.settlementToken,
          "0x" + fork.blockNumber.toString(16),
        ]);
        if (code === "0x") throw new Error("Missing historical token.");
      } catch {
        throw new Error(
          "Base archive preflight failed. Check provider access, chain 8453 and state at the pinned block.",
        );
      }
      const directory = path.join(root, "chain");
      fs.mkdirSync(directory, { recursive: true });
      const state = path.join(directory, "state.json"),
        mnemonic = path.join(directory, "mnemonic");
      if (
        (!fs.existsSync(state) || !fs.existsSync(mnemonic)) &&
        ["deployment.json", "indexed.json", "bootstrap.json"].some(name => fs.existsSync(path.join(root, name)))
      )
        throw new Error(
          "Chain state/accounts are missing but a deployment exists. Restore the matching volume or reset the demo.",
        );
      if (!fs.existsSync(mnemonic))
        fs.writeFileSync(mnemonic, publicMnemonic, {
          flag: "wx",
          mode: 0o600,
          flush: true,
        });
      if (fs.readFileSync(mnemonic, "utf8").trim() !== publicMnemonic)
        throw new Error(
          "Existing random-account demo: use a new project/directory for the public-account preset.",
        );
      console.log(
        `Starting local chain ${fork.chainId} from Base block ${fork.blockNumber}; RPC port ${rpcPort()}.`,
      );
      // Base Anvil may block new transactions while periodically dumping a
      // cold fork. The preset performs a graceful checkpoint after seeding.
      const firstSeed = process.env.DEMO_INDEXED_PRESET === "1" &&
        !fs.existsSync(path.join(root, "bootstrap.json"));
      child("anvil", [
        ...(process.env.DEMO_BASE_PRECOMPILES === "1" ? ["--base"] : []),
        "--silent",
        "--host",
        process.env.DEMO_ANVIL_HOST || "0.0.0.0",
        "--accounts",
        "20",
        "--port",
        String(rpcPort()),
        "--chain-id",
        String(fork.chainId),
        "--fork-url",
        upstream,
        "--fork-block-number",
        String(fork.blockNumber),
        "--mnemonic",
        fs.readFileSync(mnemonic, "utf8").trim(),
        "--state",
        state,
        ...(firstSeed ? [] : ["--state-interval", "30"]),
        "--preserve-historical-states",
        "--max-persisted-states",
        "20000",
        "--no-storage-caching",
      ]);
      break;
    }
    case "health-anvil": {
      const url = rpcUrl();
      if (Number(await rpc(url, "eth_chainId")) !== fork.chainId)
        throw new Error("Wrong local chain.");
      const node = await rpc(url, "anvil_nodeInfo");
      if (Number(node.forkConfig?.forkBlockNumber) !== fork.blockNumber)
        throw new Error("Wrong fork.");
      const block = await rpc(url, "eth_getBlockByNumber", [
        "0x" + fork.blockNumber.toString(16),
        false,
      ]);
      if (block?.hash !== fork.blockHash) throw new Error("Wrong pinned hash.");
      break;
    }
    case "health-backend": {
      const response = await fetch(`http://127.0.0.1:${process.env.CATALOG_PORT || "3001"}/api/v1/health`, {
        signal: AbortSignal.timeout(5000),
      });
      const body: unknown = await response.json();
      if (!response.ok || typeof body !== "object" || body === null || !("status" in body) || body.status !== "ok")
        throw new Error("Catalog backend is not ready.");
      break;
    }
    case "health-frontend": {
      const origin = process.env.FRONTEND_URL;
      const response = await fetch(new URL("/api/config", origin), {
        signal: AbortSignal.timeout(10000),
      });
      const config = await response.json();
      const supportedIndex = config.manifest?.issuanceModel === "deposit" || (
        config.manifest?.issuanceModel === "clanker-vault" && config.manifest.executionVersion === 5
      );
      if (
        !response.ok ||
        !config.configured ||
        !supportedIndex ||
        config.localWalletRpc !== rpcUrl()
      )
        throw new Error("Frontend has not loaded the local index deployment.");
      const latest = await rpc(rpcUrl(), "eth_getBlockByNumber", [
        "latest",
        false,
      ]);
      const app = await rpc(
        new URL("/api/rpc", origin),
        "eth_getBlockByNumber",
        [latest.number, false],
      );
      if (!latest.hash || latest.hash !== app?.hash)
        throw new Error("Frontend and wallet RPC disagree.");
      break;
    }
    case "populate": {
      if (process.env.DEMO_INDEXED_PRESET === "1") {
        const checkpoint = JSON.parse(fs.readFileSync(path.join(root, "bootstrap.json"), "utf8"));
        const manifest = JSON.parse(fs.readFileSync(path.join(root, "indexed.json"), "utf8"));
        if (checkpoint.factory === manifest.previousIndexDeployment?.contracts.factory) {
          console.log("Keeping the existing deposit portfolio journal on this upgraded fork.");
          return;
        }
      }
      const settings = scenario();
      console.log(
        `Population: ${settings.history} historical + ${settings.live} live launches${settings.continuous ? " (continuous-mode funding ceiling)" : ""}.`,
      );
      child(process.execPath, [
        "node_modules/.cache/fusion-demo/bot.cjs",
        "--run",
        "--state",
        path.join(root, "population"),
        "--history",
        String(settings.history),
        "--live-count",
        String(settings.live),
        ...(process.env.DEMO_IMAGES === "none"
          ? []
          : [
              "--images",
              path.resolve(__dirname, "../../frontend/config/demo-images.json"),
            ]),
      ]);
      break;
    }
    default:
      throw new Error("Use anvil, health-anvil, health-backend, health-frontend, or populate.");
  }
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
