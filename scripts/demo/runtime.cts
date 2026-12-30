"use strict";
import fs = require("node:fs");
import path = require("node:path");
import { spawn } from "node:child_process";
import { mnemonic as publicMnemonic } from "./accounts.cts";
import { createLocalRpcQueue } from "./local-rpc.cts";
import { openForkOperations } from "./fork-ops.cts";
import { startWalletListener } from "./wallet-listener.cts";
import { checkBackendHealth, statusSocket } from "./wallet-transport.cts";
import { baseFork, parseBasePin } from "../../packages/fusion-read/src/baseFork";
import { finalizedPin, prepareFork, replayPin } from "./fork-lifecycle.cts";
import { integer, scenario } from "./settings.cts";
import {anvilSettings,cacheHome} from "./anvil-settings.cts";
import { trimTraces } from "./chain-state.cts";
import {localRpc} from "../../packages/fusion-read/src/runtimeConfig";
function rpcUrl() {
  if (!localRpc(process.env.RPC_URL)) throw new Error("RPC_URL_INVALID");
  return process.env.RPC_URL;
}

async function rpc(
  url: string | URL | Request,
  method: string,
  params: unknown[] = [],
) {
  const response = await fetch(url, {
    method: "POST", redirect: "error",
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
function child(command: string, args: readonly string[], env = process.env) {
  const processChild = spawn(command, args, { stdio: "inherit", env });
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
  return processChild;
}
async function main() {
  if (!["anvil","select-fork","prepare-fork","health-anvil","health-backend","health-frontend","populate","seed"].includes(process.argv[2]))
    throw new Error("Use anvil, select-fork, prepare-fork, health-anvil, health-backend, health-frontend, populate or seed.");
  const indexed = process.argv[3] === "--indexed-fork";
  if (["anvil", "health-backend"].includes(process.argv[2]) && process.argv.length !== (indexed ? 4 : 3))
    throw new Error("INVALID_RUNTIME_ARGUMENT");
  const profile = process.env.APP_ENV;
  if (indexed && process.argv[2] === "health-backend") {
    if (profile !== "demo" && profile !== "dev" && profile !== "stage") throw new Error("INVALID_SETTING APP_ENV");
    const health = await checkBackendHealth(statusSocket(profile, "health"));
    if (health.kind === "error") throw new Error(health.error);
    return;
  }
  const root = process.env.DEMO_STATE_DIR;
  if (!root || !path.isAbsolute(root)) throw new Error("INVALID_SETTING DEMO_STATE_DIR");
  switch (process.argv[2]) {
    case "select-fork": {
      const upstream = process.env.BASE_FORK_UPSTREAM_RPC_URL;
      if (!upstream) throw new Error("Missing Base upstream.");
      const replay = replayPin(process.argv[3]);
      if (replay.kind === "error") throw new Error(replay.error);
      const result = await finalizedPin((method, params) => rpc(upstream, method, params), replay.value);
      if (result.kind === "error") throw new Error("Cannot select a finalized Base fork: " + result.error);
      console.log(JSON.stringify(result.value));
      return;
    }
    case "prepare-fork": {
      const [mode, profile, argument] = process.argv.slice(3);
      if (mode !== "resume" && mode !== "restore" && mode !== "check-restore" && mode !== "snapshot" && mode !== "fresh") throw new Error("Invalid fork mode.");
      const parsed = mode === "fresh" ? parseBasePin(JSON.parse(argument)) : undefined;
      if (parsed?.kind === "error") throw new Error("Invalid fork pin.");
      const result = prepareFork(root, parsed ? { kind: "fresh", pin: parsed.value }
        : mode === "restore" || mode === "check-restore" ? { kind: mode, id: argument }
          : mode === "snapshot" ? { kind: "snapshot" } : { kind: "resume" }, profile);
      if (result.kind === "error") throw new Error("Cannot prepare preset: " + result.error);
      console.log("Base snapshot", result.value.blockNumber, result.value.blockHash);
      return;
    }
    case "anvil": {
      const parsed = anvilSettings(process.env, indexed ? "indexed-fork" : "legacy");
      if (parsed.kind === "error") throw new Error(parsed.error);
      const settings = parsed.value;
      const fork = baseFork();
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
        const code: unknown = await rpc(upstream, "eth_getCode", [
          fork.settlementToken,
          "0x" + fork.blockNumber.toString(16),
        ]);
        if (typeof code !== "string" || !/^0x(?:[\da-f]{2})+$/i.test(code))
          throw new Error("Missing historical token.");
        const decimals: unknown = await rpc(upstream, "eth_call", [
          { to: fork.settlementToken, data: "0x313ce567" },
          "0x" + fork.blockNumber.toString(16),
        ]);
        if (typeof decimals !== "string" || !/^0x0{63}6$/i.test(decimals))
          throw new Error("Historical USDC state unavailable.");
      } catch {
        throw new Error(
          "Base archive preflight failed. Check provider access, chain 8453 and state at the pinned block.",
        );
      }
      const home = cacheHome(settings,fork);
      if (home.kind==="error") throw new Error(home.error);
      fs.mkdirSync(home.value,{recursive:true});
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
      if (fs.existsSync(state)) {
        const trimmed = trimTraces(state);
        if (trimmed.kind === "error") throw new Error(trimmed.error.code);
        console.log(JSON.stringify({ check: "chain-state", status: "trimmed", ...trimmed.value }));
      }
      console.log(
        `Starting local chain ${fork.chainId} from Base block ${fork.blockNumber}; RPC port ${settings.DEMO_RPC_PORT}.`,
      );
      const serialized = settings.DEMO_SERIAL_RPC === "1";
      const port = settings.DEMO_RPC_PORT;
      const internalPort = serialized ? settings.ANVIL_INTERNAL_PORT : port;
      const node = child("anvil", [
        ...(process.env.DEMO_BASE_PRECOMPILES === "1" ? ["--base"] : []),
        "--silent",
        "--host",
        serialized ? "127.0.0.1" : settings.DEMO_ANVIL_HOST,
        "--accounts",
        String(settings.ANVIL_ACCOUNTS),
        "--port",
        String(internalPort),
        "--chain-id",
        String(fork.chainId),
        "--fork-url",
        upstream,
        "--fork-block-number",
        String(fork.blockNumber),
        // A cold storage read can hold up local mining and receipt queries.
        // Allow burst limits during snapshot restoration to clear between retries.
        "--timeout", String(settings.ANVIL_TIMEOUT_MS),
        "--retries", String(settings.ANVIL_RETRIES),
        "--fork-retry-backoff", String(settings.ANVIL_RETRY_BACKOFF_MS),
        "--compute-units-per-second", String(settings.ANVIL_COMPUTE_UNITS_PER_SECOND),
        "--mnemonic",
        fs.readFileSync(mnemonic, "utf8").trim(),
        "--state",
        state,
        "--state-interval", String(settings.ANVIL_STATE_INTERVAL_SECONDS),
        // Every kept state is a full copy of the fork's accounts and storage, so an
        // unbounded history runs the host out of memory. Older states are dropped, not
        // written to disk; blocks, receipts and logs stay available.
        "--prune-history", String(settings.ANVIL_PRUNE_HISTORY),
      ], {...process.env, HOME:home.value});
      if (serialized) {
        const queue = createLocalRpcQueue(internalPort, {
          postWriteDelayMs: settings.DEMO_RPC_POST_WRITE_DELAY_MS,
          readConcurrency: settings.DEMO_RPC_READ_CONCURRENCY,
        });
        const { server } = queue;
        server.once("error", () => {
          console.error("Cannot start the indexed demo RPC listener.");
          node.kill("SIGTERM");
        });
        node.once("close", () => server.close());
        if (indexed && (profile === "demo" || profile === "dev" || profile === "stage")) {
          server.once("listening", () => {
            const deployment = {
              pin: { chainId: 8453 as const, blockNumber: fork.blockNumber, blockHash: fork.blockHash },
              pinFile: settings.FUSION_BASE_FORK_FILE,
              deploymentFile: path.join(root, "indexed.json"),
              runtimeSocket: statusSocket(profile, "runtime"),
            };
            if (profile !== "demo") {
              void openForkOperations(deployment, queue, process.env).then((opened) => {
                if (opened.kind === "error") {
                  console.error("Private fork operations disabled.", opened.error);
                  return;
                }
                if (!server.listening) opened.value.close();
                else node.once("close", () => opened.value.close());
              }).catch(() => console.error("Cannot start private fork operations."));
            }
            const wallet = startWalletListener(deployment, queue, { host: profile === "dev" ? "0.0.0.0" : "127.0.0.1", port: 8546 });
            wallet.once("error", () => console.error("Cannot start the restricted wallet listener."));
            node.once("close", () => wallet.close());
          });
        }
        server.listen(port, settings.DEMO_ANVIL_HOST);
      }
      break;
    }
    case "health-anvil": {
      const fork = baseFork();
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
      const response = await fetch(`http://127.0.0.1:${integer(process.env.CATALOG_PORT,"CATALOG_PORT",1,65535)}/api/v1/health`, {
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
      const manifest = config.manifest;
      const supportedIndex = manifest?.issuanceModel === "deposit" || (
        manifest?.issuanceModel === "clanker-vault" && manifest.executionVersion === 5 && manifest.chainId === 31337 &&
          manifest.routePolicyVersion === 1 && manifest.preview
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
    case "seed":
    case "populate": {
      const seed = process.argv[2] === "seed";
      if (seed && process.env.DEMO_INDEXED_PRESET !== "1") throw new Error("Seed requires the indexed preset.");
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
        ...(seed ? ["--seed"] : []),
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
