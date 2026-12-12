import { baseFork } from "../../packages/fusion-read/src/baseFork";
import { open, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { parseIndexDeployment } from "../../packages/fusion-read/src/indexDeployment";
import { evidenceName, inspectApproval, validIdentity, validRpcReply,
  type ApprovalRemoval, type InspectionFailure } from "../../frontend/src/fusion/live/approvalProof";

type Failure = "INVALID_ARGUMENTS" | "DEPLOYMENT_UNAVAILABLE" | "EVIDENCE_UNWRITABLE"
  | "DROP_UNVERIFIED" | "POSTCHECK_FAILED" | "EVIDENCE_WRITE_FAILED"
  | InspectionFailure;

export async function repair(args: string[], directory: string, rpc: string): Promise<Result<ApprovalRemoval, Failure>> {
  const [action, hash, sender, nonce] = args;
  const identity = { hash, sender, nonce: Number(nonce) };
  if (args.length !== 4 || (action !== "--drop" && action !== "--drop-sole-queued")
    || !/^[1-9]\d*$/.test(nonce) || !validIdentity(identity))
    return err("INVALID_ARGUMENTS");
  let deployment;
  try {
    deployment = parseIndexDeployment(JSON.parse(await readFile(join(directory, "indexed.json"), "utf8")));
  } catch {
    return err("DEPLOYMENT_UNAVAILABLE");
  }
  const pin = baseFork();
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
  repair(process.argv.slice(2), process.env.DEMO_STATE_DIR ?? "/demo", process.env.LOCAL_BASE_RPC_URL ?? "")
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
