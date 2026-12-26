import { baseFork } from "../../packages/fusion-read/src/baseFork";
import { open, readFile, unlink } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { parseIndexDeployment } from "../../packages/fusion-read/src/indexDeployment";
import { strategyPin } from "../contracts/strategy-fork.cts";
import { evidenceName, inspectApproval, validIdentity, validRpcReply,
  type ApprovalRemoval, type InspectionFailure } from "../../frontend/src/fusion/live/approvalProof";

type Failure = "INVALID_ARGUMENTS" | "DEPLOYMENT_UNAVAILABLE" | "EVIDENCE_UNWRITABLE"
  | "DROP_UNVERIFIED" | "POSTCHECK_FAILED" | "EVIDENCE_WRITE_FAILED"
  | "WRONG_BROWSER_FIXTURE" | "WRONG_PIN" | InspectionFailure;

const browserRpc = "http://127.0.0.1:18546";

// Only the host can write the fixture. The browser service mounts it read-only.
export async function repairCli(args: string[], env: NodeJS.ProcessEnv, root = process.cwd()): Promise<Result<ApprovalRemoval, Failure>> {
  if (args[0] !== "--v6") {
    if (env.DISPOSABLE_VAULT_FORK === "1" || env.DEMO_STATE_DIR === "/fixture"
      || basename(env.FUSION_DEPLOYMENT_FILE ?? "") === "manifest.json")
      return err("WRONG_BROWSER_FIXTURE");
    const preset = env.DEMO_INDEXED_PRESET === "1" && env.FUSION_BASE_FORK_FILE === "/demo/fork.json";
    if (!env.DEMO_STATE_DIR || !env.RPC_URL) return err("INVALID_ARGUMENTS");
    return repair(args, env.DEMO_STATE_DIR, env.RPC_URL, preset ? "preset" : "demo");
  }
  const directory = resolve(root, "test-results/v6-browser");
  if (env.DISPOSABLE_VAULT_FORK !== "1" ||
      env.RPC_URL !== browserRpc ||
      (env.DEMO_STATE_DIR !== undefined && resolve(env.DEMO_STATE_DIR) !== directory) ||
      (env.FUSION_DEPLOYMENT_FILE !== undefined && resolve(env.FUSION_DEPLOYMENT_FILE) !== join(directory, "manifest.json")) ||
      (env.FUSION_BASE_FORK_FILE !== undefined && resolve(env.FUSION_BASE_FORK_FILE) !== join(directory, "base-pin.json")))
    return err("WRONG_BROWSER_FIXTURE");
  return repair(args.slice(1), directory, browserRpc, "browser");
}

/** `demo` serves only the plain vault. `preset` and `browser` serve each vault with the indexed route policy. */
export async function repair(args: string[], directory: string, rpc: string,
  source: "demo" | "preset" | "browser" = "demo"): Promise<Result<ApprovalRemoval, Failure>> {
  const [action, hash, sender, nonce] = args;
  const identity = { hash, sender, nonce: Number(nonce) };
  if (args.length !== 4 || (action !== "--drop" && action !== "--drop-sole-queued")
    || !/^[1-9]\d*$/.test(nonce) || !validIdentity(identity))
    return err("INVALID_ARGUMENTS");
  const browser = source === "browser";
  if (browser && rpc !== browserRpc) return err("WRONG_BROWSER_FIXTURE");
  let deployment;
  try {
    const manifest = join(directory, browser ? "manifest.json" : "indexed.json");
    deployment = parseIndexDeployment(JSON.parse(await readFile(manifest, "utf8")));
  } catch {
    return err("DEPLOYMENT_UNAVAILABLE");
  }
  const indexed = deployment.executionVersion !== 2 && deployment.routePolicyVersion === 1;
  if (source === "demo" ? deployment.executionVersion !== 5 : !indexed) return err("WRONG_BROWSER_FIXTURE");
  let pin;
  try {
    pin = baseFork(browser ? join(directory, "base-pin.json") : undefined);
  } catch {
    return err("WRONG_PIN");
  }
  if (browser && (pin.blockNumber !== strategyPin.blockNumber || pin.blockHash !== strategyPin.blockHash))
    return err("WRONG_PIN");
  const mode = action === "--drop" ? "hash" : "sole-queued";
  const before = await inspectApproval(rpc, deployment, identity, { kind: "queued", mode }, pin);
  if (before.kind === "error") return before;

  // Reserve a new file before the only mutation. An incomplete file never authorizes repair.
  const path = join(directory, evidenceName(hash));
  let file;
  try {
    file = await open(path, "wx", 0o600);
  } catch {
    return err("EVIDENCE_UNWRITABLE");
  }
  let saved = false;
  try {
    // This RPC removes *all* transactions for the sender. The operator must
    // pause submissions. Never select it based on a failed hash removal.
    if (mode === "sole-queued") {
      const repeated = await inspectApproval(rpc, deployment, identity, { kind: "queued", mode }, pin);
      if (repeated.kind === "error") return repeated;
      if (repeated.value.nextNonce !== before.value.nextNonce) return err("NONCE_CONFLICT");
      if (repeated.value.blockNumber !== before.value.blockNumber || repeated.value.blockHash !== before.value.blockHash
        || repeated.value.deploymentHash !== before.value.deploymentHash) return err("WRONG_FORK");
    }
    const operation = mode === "hash"
      ? { method: "anvil_dropTransaction", params: [hash] }
      : { method: "anvil_removePoolTransactions", params: [sender] };
    let reply: unknown;
    try {
      const response = await fetch(rpc, { method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...operation }) });
      if (!response.ok) return err("DROP_UNVERIFIED");
      reply = await response.json();
    } catch {
      return err("DROP_UNVERIFIED");
    }
    if (!validRpcReply(reply)) return err("DROP_UNVERIFIED");
    let proof: ApprovalRemoval;
    if (mode === "hash") {
      if (reply.result !== hash) return err("DROP_UNVERIFIED");
      proof = { ...before.value, status: "removed", mode, droppedHash: reply.result };
    } else {
      if (reply.result !== null) return err("DROP_UNVERIFIED");
      proof = { ...before.value, status: "removed", mode, rpcResult: reply.result, poolBefore: 1, poolAfter: 0 };
    }
    const after = await inspectApproval(rpc, deployment, identity, { kind: "postcheck", proof }, pin);
    if (after.kind === "error") return err("POSTCHECK_FAILED");
    await file.writeFile(JSON.stringify(proof) + "\n");
    await file.sync();
    saved = true;
    return ok(proof);
  } catch {
    return err("EVIDENCE_WRITE_FAILED");
  } finally {
    try {
      await file.close();
    } finally {
      if (!saved) await unlink(path);
    }
  }
}

if (require.main === module) {
  repairCli(process.argv.slice(2), process.env)
    .then(result => {
      if (result.kind === "ok") console.log(JSON.stringify(result.value));
      else {
        console.error("Approval repair stopped.", result.error);
        process.exitCode = 1;
      }
    }).catch(error => {
      console.error("Unexpected approval repair failure.", error instanceof Error ? error.name : "unknown");
      process.exitCode = 1;
    });
}
