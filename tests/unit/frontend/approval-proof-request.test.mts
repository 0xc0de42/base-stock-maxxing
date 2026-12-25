import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { id, type AbstractProvider } from "ethers";
import type { Entry, Reader } from "../../../frontend/src/fusion/live/journal.ts";
import { repairApproval } from "../../../frontend/src/fusion/live/localApprovalRepair.ts";

const stageOrigin = "https://stage.example.test";
const account = "0x1111111111111111111111111111111111111111";
const factory = "0x2222222222222222222222222222222222222222";
const token = "0x3333333333333333333333333333333333333333";
const hash = id("queued approval");
const block = { number: 10, timestamp: 10, hash: id("anchor") };
const snapshot = {
  status: "removed", chainId: 31337, hash, sender: account, target: token, nonce: 24, nextNonce: 1, dataHash: id("approve"),
  deploymentBlock: block.number, deploymentHash: block.hash, blockNumber: block.number, blockHash: block.hash,
};
const localProof = { ...snapshot, droppedHash: hash };
const stageProof = { ...snapshot, mode: "operator", poolBefore: 1, poolAfter: 0 };

const sites = [
  { name: "local fork", origin: "http://localhost:3000", timeoutMs: 5_000, proof: localProof, otherProof: stageProof },
  { name: "hosted demo", origin: stageOrigin, timeoutMs: 15_000, proof: stageProof, otherProof: localProof },
];

function pendingApproval(): Entry {
  return {
    id: id("old"), scope: id("scope"), account, review: id("review"), step: "approval", block, expiresAt: 100, started: 1,
    target: token, dataHash: snapshot.dataHash, value: 0n, nonce: 24, hashes: [hash], status: "pending", active: id("active"),
  };
}

/** A page at this origin whose server gives this reply. Like the real fetch, it refuses a request whose signal has ended. */
function page(t: TestContext, origin: string, reply: () => Response) {
  const window = Object.getOwnPropertyDescriptor(globalThis, "window");
  const setting = process.env.NEXT_PUBLIC_STAGE_RECOVERY_ORIGIN;
  t.after(() => {
    if (window) Object.defineProperty(globalThis, "window", window);
    else Reflect.deleteProperty(globalThis, "window");
    if (setting === undefined) delete process.env.NEXT_PUBLIC_STAGE_RECOVERY_ORIGIN;
    else process.env.NEXT_PUBLIC_STAGE_RECOVERY_ORIGIN = setting;
  });
  Object.defineProperty(globalThis, "window", { configurable: true, value: { location: new URL(origin) } });
  process.env.NEXT_PUBLIC_STAGE_RECOVERY_ORIGIN = stageOrigin;
  const fetched = t.mock.method(globalThis, "fetch", async (_url: string | URL | Request, init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    return reply();
  });

  // The page asks the chain only after it accepted the proof, so these calls tell whether it did.
  const chain = t.mock.fn(async () => ({ chainId: 31337n }));
  const provider = {
    getNetwork: chain, getBlock: async () => block, getTransactionReceipt: async () => null, getTransaction: async () => null,
    getTransactionCount: async () => 1,
  } as unknown as AbstractProvider;
  const reader: Reader = {
    provider,
    manifest: {
      schemaVersion: 1, executionVersion: 2, issuanceModel: "deposit", chainId: 31337, deploymentBlock: block.number,
      contracts: { factory, executor: factory, implementation: token }, settlementToken: token,
    },
  };
  return { reader, fetched, chain };
}

for (const { name, origin, timeoutMs, proof, otherProof } of sites) {
  test(`${name}: the page asks its own server once for the proof, uncached and with its own time limit`, async (t) => {
    const { reader, fetched, chain } = page(t, origin, () => Response.json(proof));
    const timeout = t.mock.method(AbortSignal, "timeout");
    await repairApproval(reader, pendingApproval());
    assert.equal(fetched.mock.callCount(), 1);
    const [url, init] = fetched.mock.calls[0].arguments;
    assert.equal(url, "/api/local-approval-repair?hash=" + hash);
    assert.equal(init?.method ?? "GET", "GET");
    assert.equal(init?.mode, "same-origin");
    assert.equal(init?.cache, "no-store");
    assert.equal(init?.redirect, "error");
    assert.equal(init?.credentials, undefined);
    assert.deepEqual(timeout.mock.calls.map((call) => call.arguments), [[timeoutMs]]);
    assert.equal(chain.mock.callCount(), 1, "a valid proof is checked against the chain");
  });

  test(`${name}: without a usable proof the approval stays pending and the chain is not asked`, async (t) => {
    const replies: Record<string, () => Response> = {
      offline: () => { throw new TypeError("offline"); },
      "no evidence": () => Response.json(proof, { status: 404 }),
      "a refusal": () => Response.json(proof, { status: 409 }),
      "not JSON": () => new Response("<html>"),
      "larger than any real proof": () => new Response(JSON.stringify(proof) + " ".repeat(64_000)),
      "the proof of the other kind of deployment": () => Response.json(otherProof),
      "another transaction": () => Response.json({ ...proof, hash: id("other"), ...("droppedHash" in proof && { droppedHash: id("other") }) }),
    };
    let reply = replies.offline;
    const { reader, fetched, chain } = page(t, origin, () => reply());
    const refused = async (reason: string) => {
      const entry = pendingApproval();
      assert.equal(await repairApproval(reader, entry), false, reason);
      assert.deepEqual(entry, pendingApproval(), reason);
      assert.equal(chain.mock.callCount(), 0, reason);
    };
    for (const [reason, next] of Object.entries(replies)) {
      reply = next;
      await refused(reason);
    }
    assert.equal(fetched.mock.callCount(), Object.keys(replies).length, "each failure is asked about once");

    reply = () => Response.json(proof);
    t.mock.method(AbortSignal, "timeout", () => AbortSignal.abort(new DOMException("Too late", "TimeoutError")));
    await refused("timed out");
  });
}
