import { lstat } from "node:fs/promises";
import { request, type IncomingMessage } from "node:http";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { err, ok, type Result, type RouteStatus } from "@fusion/catalog-contracts";
import {
  approvalReply,
  localVerifier,
  operation,
  readiness,
  registrationReply,
  verifierLeaseMs,
  type ForkOperation,
  type ForkProfile,
  type RegistrationEvidence,
  type StageRemoval,
  type VerifierReadiness,
} from "../../../packages/catalog-contracts/src/fork-operations.js";
import { allowsApprovalEvidence, simulationVerifier } from "./fork-policy.js";

export interface ForkClient {
  readiness(expected: ForkProfile, signal?: AbortSignal): Promise<Result<VerifierReadiness, "VERIFIER_UNAVAILABLE">>;
  approval(
    expected: ForkProfile,
    hash: string,
    signal?: AbortSignal,
  ): Promise<Result<StageRemoval, "NO_EVIDENCE" | "UNVERIFIED">>;
  register(evidence: RegistrationEvidence, signal?: AbortSignal): Promise<RouteStatus>;
}

type Exchange = Result<unknown, "UNAVAILABLE" | "UNCERTAIN">;

async function readReply(response: IncomingMessage): Promise<Exchange> {
  if (response.statusCode !== 200 || response.headers["content-type"] !== "application/json") {
    response.destroy();
    return err("UNCERTAIN");
  }
  const parts: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of response) {
      if (!Buffer.isBuffer(chunk) || (size += chunk.length) > 8192) {
        return err("UNCERTAIN");
      }
      parts.push(chunk);
    }
    const reply: unknown = JSON.parse(Buffer.concat(parts).toString("utf8"));
    return ok(reply);
  } catch {
    return err("UNCERTAIN");
  }
}

// A fresh connection per operation. Never resend a timed out or lost write,
// even if the HTTP response was malformed or the peer disconnected.
async function exchange(socketPath: string, input: ForkOperation, signal?: AbortSignal): Promise<Exchange> {
  const parsed = operation.safeParse(input);
  if (!parsed.success || signal?.aborted) return err("UNAVAILABLE");
  try {
    const [directory, socket] = await Promise.all([lstat(dirname(socketPath)), lstat(socketPath)]);
    if (
      !directory.isDirectory() ||
      !socket.isSocket() ||
      !socket.uid ||
      !socket.gid ||
      socket.uid !== directory.uid ||
      socket.gid !== directory.gid ||
      (directory.mode & 0o7777) !== 0o750 ||
      (socket.mode & 0o7777) !== 0o660
    )
      return err("UNAVAILABLE");
  } catch {
    return err("UNAVAILABLE");
  }
  const body = JSON.stringify(parsed.data);
  const deadline = AbortSignal.timeout(input.kind === "register" ? 40_000 : 10_000);
  return new Promise((resolve) => {
    const req = request(
      {
        socketPath,
        method: "POST",
        path: "/fork/operation",
        agent: false,
        signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
      },
      (response) => {
        void readReply(response).then(resolve, () => resolve(err("UNCERTAIN")));
      },
    );
    req.once("error", () => resolve(err("UNCERTAIN")));
    req.end(body);
  });
}

export function forkClient(profile: ForkProfile["profile"], root = "/run/fusion/" + profile): ForkClient {
  const socket = join(root, "operations", "fork.sock");
  return {
    async readiness(expected, signal) {
      if (expected.profile !== profile || profile === "demo") return err("VERIFIER_UNAVAILABLE");
      const reply = await exchange(socket, { kind: "readiness", fork: expected }, signal);
      if (reply.kind === "error") return err("VERIFIER_UNAVAILABLE");
      const row = readiness.safeParse(reply.value);
      const binding = {
        fork: expected,
        implementation: "LocalClankerVaultExecution",
        policy: expected.policy ?? 1,
        verifier: localVerifier,
      };
      if (
        !row.success ||
        row.data.expiresAtMs - row.data.observedAtMs > verifierLeaseMs ||
        simulationVerifier(binding, row.data, Date.now()).kind === "error"
      )
        return err("VERIFIER_UNAVAILABLE");
      return ok(row.data);
    },
    async approval(expected, hash, signal) {
      if (profile !== "stage" || expected.profile !== profile) return err("NO_EVIDENCE");
      const reply = await exchange(socket, { kind: "approval", fork: expected, hash }, signal);
      if (reply.kind === "error") return err("UNVERIFIED");
      if (reply.value === "NO_EVIDENCE") return err("NO_EVIDENCE");
      const parsed = approvalReply.safeParse(reply.value);
      if (
        !parsed.success ||
        !allowsApprovalEvidence(expected, parsed.data.fork) ||
        parsed.data.proof.hash !== hash.toLowerCase() ||
        parsed.data.proof.deploymentHash !== expected.deploymentHash ||
        parsed.data.proof.deploymentBlock <= expected.pinNumber ||
        parsed.data.proof.target.toLowerCase() !== "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"
      )
        return err("UNVERIFIED");
      return ok(parsed.data.proof);
    },
    async register(evidence, signal) {
      const disabled = { status: "unavailable", reason: "REGISTRATION_DISABLED" } as const;
      if (profile === "demo" || evidence.fork.profile !== profile) return disabled;
      const reply = await exchange(socket, { kind: "register", evidence }, signal);
      if (reply.kind === "error" && reply.error === "UNAVAILABLE") return disabled;
      const parsed = registrationReply.safeParse(reply.kind === "ok" ? reply.value : undefined);
      if (
        !parsed.success ||
        !isDeepStrictEqual(parsed.data.fork, evidence.fork) ||
        parsed.data.token !== evidence.token.toLowerCase() ||
        parsed.data.digest !== evidence.digest.toLowerCase()
      )
        return { status: "retry", reason: "RPC_FAILURE" };
      return parsed.data.status;
    },
  };
}
