import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeNestedResult, nestedActionSchema, none, type NestedAction } from "@fusion/catalog-contracts";
import { keccak256, toBeHex, toQuantity } from "ethers";
import { Client, Pool } from "pg";
import { z } from "zod";
import type { CatalogContext } from "../../backend/src/indexing/features.js";
import { indexedNested } from "../../backend/src/indexing/nested.js";
import { currentReviewBlock, purgeReviews, requestReview } from "../../backend/src/indexing/review.js";
import { reviewPayload, reviewDigest } from "../../packages/catalog-contracts/src/nested-review.js";
import { publicRuntime } from "../../packages/fusion-read/src/publicRuntime.js";
import { parseReaderConfig } from "../../packages/indexer/reader/manifest.js";
import { runReviews } from "../../packages/indexer/reader/review/worker.js";
import { reviewStore } from "../../packages/indexer/reader/review/store.js";
import { vaultAbi, tokenAbi, usdc } from "../../packages/indexer/reader/review/trace.js";
import { requireOk, until } from "../../scripts/indexer/local.mjs";
import { startPostgres } from "../../scripts/indexer/postgres.mjs";
import { basePin } from "../helpers/backend-settings.mts";
import { createChainTables } from "../helpers/indexer-tables.mjs";
import { vaultFixture } from "../unit/catalog/fixtures/vault.mts";

const scope = { scopeId: "dev:fork", generationId: "g1" };
const ids = [scope.scopeId, scope.generationId];
const hash = (n: number) => toBeHex(n, 32);
const envelope = z.object({ id: z.number(), method: z.string(), params: z.array(z.unknown()).default([]) });

test("the review vocabulary rejects arbitrary RPC, duplicate candidates and a different selection count", () => {
  const child = toBeHex(1, 20);
  const candidate = { child, count: 1, backing: none() };
  const input = { kind: "child", draftDigest: hash(1), selected: [], candidates: [candidate] };
  assert(reviewPayload.safeParse(input).success);
  for (const bad of [
    { ...input, method: "eth_call" },
    { ...input, params: [] },
    { ...input, overrides: {} },
    { ...input, candidates: [{ ...candidate, count: 2 }] },
    { ...input, candidates: [candidate, candidate] },
    { ...input, candidates: [{ ...candidate, target: child }] },
  ])
    assert(!reviewPayload.safeParse(bad).success);
});

test("private read-only reviews bind recorded traces and child admissions to current PostgreSQL evidence", async (t) => {
  const { manifest, state, head, child, provider } = vaultFixture();
  const { factory, executor, implementation } = manifest.contracts;
  const deployment = manifest.deploymentBlock;
  const runtime = requireOk(publicRuntime(basePin, manifest));
  const pg = requireOk(await startPostgres());
  const ponder = new Client({ connectionString: pg.urls.ponder });
  const fusion = new Pool({ connectionString: pg.urls.fusion });
  const pool = new Pool({ connectionString: pg.urls.chain_reader });
  const stop = new AbortController();
  let loop: Promise<void> | undefined;
  t.after(async () => {
    stop.abort();
    await loop;
    await Promise.all([ponder.end(), pool.end(), fusion.end()]);
    requireOk(await pg.stop());
  });
  await ponder.connect();
  const config = requireOk(
    parseReaderConfig({
      DATABASE_URL: pg.urls.chain_reader,
      CHAIN_SCOPE_ID: scope.scopeId,
      INDEX_GENERATION_ID: scope.generationId,
      EXPECTED_CHAIN_ID: "31337",
      CHAIN_READER_RPC_URL: "http://127.0.0.1:8545",
      FUSION_VALUATION_INTERVAL_MS: "30000",
      CHAIN_READER_MANIFEST: JSON.stringify({
        profile: "dev",
        runtimeGeneration: runtime.generation,
        pin: { instance: state.instance, blockNumber: basePin.blockNumber, blockHash: basePin.blockHash },
        sources: [
          {
            chainId: 31337,
            deploymentBlock: deployment,
            contracts: manifest.contracts,
            settlementToken: usdc,
            anchorHash: hash(deployment),
            codeHashes: { factory: hash(1), implementation: hash(2), executor: hash(3) },
            issuanceModel: "clanker-vault",
            executionVersion: 5,
            routePolicyVersion: 1,
          },
        ],
        preview: { address: manifest.preview, codeHash: keccak256(state.code) },
        multicallCodeHash: hash(4),
        settlementCodeHash: hash(5),
      }),
    }),
  );
  const store = { ...scope, pool: fusion, signal: stop.signal };
  const ctx: CatalogContext = {
    runtime,
    store,
    catalog: store,
    manifestHash: config.manifestHash,
    blockNumber: head,
    blockHash: state.headHash,
    blockTimestamp: 1800000000,
    fork: {
      ...scope,
      profile: "dev",
      chainId: 31337,
      factory,
      executor,
      instanceId: state.instance,
      deploymentHash: hash(deployment),
      runtimeGeneration: runtime.generation,
      pinNumber: basePin.blockNumber,
      pinHash: basePin.blockHash,
      headHash: state.headHash,
    },
  };
  await createChainTables(ponder, "ponder_g1");
  await ponder.query(
    `INSERT INTO ponder_g1.source
    VALUES($1,$2,'local',$3,'clanker-vault',5,$3,31337,31337,$5,$5,NULL,$6,'clanker-vault-v5'),
          ($1,$2,'local',$4,'local-executor',1,$4,31337,31337,$5,$5,NULL,$6,'local-executor-v1')`,
    [...ids, factory, executor, deployment, hash(deployment)],
  );
  await ponder.query(
    `INSERT INTO ponder_g1.factory_binding
    (scope_id,generation_id,stream_id,source_id,version,settlement_token,binding_block,binding_hash,executor,
      implementation,factory_code_hash,executor_code_hash,implementation_code_hash,
      route_policy_version,fork_instance,pin_block,pin_hash)
    VALUES ($1,$2,'local',$3,5,$4,$5,$6,$7,$8,$6,$6,$6,1,$9,$10,$11)`,
    [
      ...ids,
      factory,
      usdc,
      deployment,
      hash(deployment),
      executor,
      implementation,
      state.instance,
      basePin.blockNumber,
      basePin.blockHash,
    ],
  );
  await ponder.query("INSERT INTO ponder_g1.stream_head VALUES ($1,$2,'local',$3,$4,$5,1)", [
    ...ids,
    deployment,
    head,
    state.headHash,
  ]);
  for (const block of [deployment, head])
    await ponder.query("INSERT INTO ponder_g1.checkpoint VALUES ($1,$2,'local',$3,$3,$4,$5,NULL,1,'{}')", [
      ...ids,
      block,
      hash(block),
      ctx.blockTimestamp,
    ]);
  await ponder.query(
    `INSERT INTO ponder_g1.portfolio VALUES
    ($1,$2,'local',$3,$4,$4,$5,$3,$6,$7,100,100,'Leaf','LEAF',$8,true)`,
    [...ids, child, factory, state.funder, hash(8), hash(9), head],
  );
  await ponder.query(
    `INSERT INTO ponder_g1.vault_binding
    (scope_id,generation_id,stream_id,vault,source_id,version,settlement_token,binding_block,binding_hash,
     creation_event_id,implementation,assets)
    VALUES($1,$2,'local',$3,$4,5,$5,$6,$7,$8,$9,ARRAY[$5])`,
    [...ids, child, factory, usdc, head, state.headHash, hash(8), implementation],
  );
  await ponder.query("INSERT INTO ponder_g1.vault_asset VALUES($1,$2,'local',$3,0,$4,NULL,100,$5)", [
    ...ids,
    child,
    usdc,
    hash(9),
  ]);
  await ponder.query("INSERT INTO ponder_g1.vault_state VALUES($1,$2,'local',$3,100,false,10,$4)", [
    ...ids,
    child,
    hash(9),
  ]);
  requireOk(
    await pg.publish({ ...scope, schema: "ponder_g1", throughBlock: BigInt(head), throughHash: state.headHash }),
  );
  await pool.query(
    `INSERT INTO chain_ops.verified_head
    (scope_id,generation_id,profile,chain_id,runtime_generation,manifest_hash,instance_id,pin_number,pin_hash,
     deployment_hash,factory,executor,block_number,block_hash,block_timestamp,verified_at,expires_at)
    VALUES($1,$2,'dev',31337,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,now(),now()+interval '30 seconds')`,
    [
      ...ids,
      runtime.generation,
      config.manifestHash,
      state.instance,
      basePin.blockNumber,
      basePin.blockHash,
      hash(deployment),
      factory,
      executor,
      head,
      state.headHash,
      ctx.blockTimestamp,
    ],
  );
  assert(!requireOk(await currentReviewBlock(ctx)));
  await fusion.query(
    `INSERT INTO fusion_app.consumer_cursor
    (scope_id,generation_id,stream_id,consumer,through_block,through_hash,reconciled_at)
    VALUES ($1,$2,'local','fusion',$3,$4,now())`,
    [...ids, head, state.headHash],
  );
  assert(requireOk(await currentReviewBlock(ctx)));
  await assert.rejects(pool.query("SELECT * FROM fusion_app.review_request"), { code: "42501" });
  await assert.rejects(fusion.query("SELECT * FROM chain_ops.review_result"), { code: "42501" });
  await assert.rejects(fusion.query("UPDATE fusion_app.review_request SET deadline=now()"), { code: "42501" });

  const action: NestedAction = {
    kind: "redeem",
    sender: state.funder,
    vault: child,
    blockHash: state.headHash,
    shares: "100",
    limit: "1",
    deadline: String(ctx.blockTimestamp + 300),
  };
  const payload = reviewPayload.parse({ kind: "basket", action });
  const digest = await reviewDigest(payload);
  const reader = reviewStore(config, pool);
  for (const key of ["method", "target", "calldata", "stateOverrides"]) {
    assert.equal((await indexedNested(ctx, "simulate", { ...action, [key]: "0x" })).status, 400);
  }
  assert.deepEqual(await reader.pending(), { kind: "ok", value: [] });
  // Even a malformed direct database insert cannot expand the worker vocabulary.
  await fusion.query(
    `INSERT INTO fusion_app.review_request
    (scope_id,generation_id,request_id,runtime_generation,manifest_hash,deployment_hash,block_number,
     block_hash,policy_version,action_digest,sender,payload,deadline)
    SELECT scope_id,generation_id,gen_random_uuid(),runtime_generation,manifest_hash,deployment_hash,
      block_number,block_hash,policy_version,$1,$2,$3,now()+interval '1 second'
    FROM fusion_app.review_checkpoint`,
    [digest, action.sender, { ...payload, method: "eth_call" }],
  );
  assert.deepEqual(requireOk(await reader.pending()), []);
  await fusion.query("DELETE FROM fusion_app.review_request");
  const cancel = new AbortController();
  const waiting = requestReview({ ...ctx, store: { ...ctx.store, signal: cancel.signal } }, payload);
  await until("pending read", async () => requireOk(await reader.pending()).length === 1, 2500);
  const [pending] = requireOk(await reader.pending());
  assert.equal(pending.action_digest, digest);

  const queued = requestReview({ ...ctx, store: { ...ctx.store, signal: cancel.signal } }, payload);
  await until("two concurrent reads", async () => requireOk(await reader.pending()).length === 2, 2500);
  assert.deepEqual((await indexedNested(ctx, "simulate", action)).body, { kind: "error", error: { code: "BUSY" } });
  assert(requireOk(await currentReviewBlock(ctx)));
  cancel.abort();
  assert.deepEqual(await queued, { kind: "error", error: { code: "STOPPED" } });
  assert.deepEqual(await waiting, { kind: "error", error: { code: "STOPPED" } });
  assert.equal(requireOk(await reader.complete(pending, { error: { code: "TIMEOUT" }, kind: "error" })), false);

  // A response committed without a wake-up must be found by the waiter's
  // last-chance SELECT. A conflicting digest must not satisfy the waiter.
  const lostWake = requestReview(ctx, payload);
  await until("pending review before publication", async () => requireOk(await reader.pending()).length === 1, 2500);
  async function publish(digest: string) {
    await pool.query(
      `INSERT INTO chain_ops.review_result
      (scope_id,generation_id,request_id,runtime_generation,manifest_hash,deployment_hash,
       block_number,block_hash,policy_version,action_digest,sender,result,expires_at)
      SELECT scope_id,generation_id,request_id,runtime_generation,manifest_hash,deployment_hash,
       block_number,block_hash,policy_version,$1,sender,$2,now()+interval '5 seconds'
      FROM chain_ops.pending_review`,
      [digest, { kind: "error", error: { code: "REVERTED" } }],
    );
  }
  await publish(hash(22));
  assert.deepEqual((await fusion.query("SELECT result FROM fusion_app.current_review")).rows, [{ result: null }]);
  await pool.query("DELETE FROM chain_ops.review_result");
  await publish(digest);
  assert.deepEqual(requireOk(await lostWake).result, { kind: "error", error: { code: "REVERTED" } });
  await fusion.query(
    `INSERT INTO fusion_app.review_request
    (scope_id,generation_id,request_id,runtime_generation,manifest_hash,deployment_hash,block_number,
     block_hash,policy_version,action_digest,sender,payload,requested_at,deadline)
    SELECT scope_id,generation_id,gen_random_uuid(),runtime_generation,manifest_hash,deployment_hash,
      block_number,block_hash,policy_version,$1,$2,$3,now()-interval '2 seconds',now()-interval '1 second'
    FROM fusion_app.review_checkpoint`,
    [digest, action.sender, payload],
  );
  assert.deepEqual(requireOk(await reader.pending()), []);
  requireOk(await purgeReviews(ctx.store));
  assert.equal((await fusion.query("SELECT * FROM fusion_app.review_request")).rowCount, 0);

  let traces = 0;
  let replace = false;
  let tip = state.headHash;
  const calls = new Set<string>();
  const data = vaultAbi.encodeFunctionData("redeemQuote", [100, 1, action.deadline]);
  function log(name: string, values: unknown[]) {
    const event = vaultAbi.getEvent(name);
    assert(event);
    return { address: child, ...vaultAbi.encodeEventLog(event, values) };
  }
  async function answer({ method, params }: z.output<typeof envelope>) {
    calls.add(method);
    switch (method) {
      case "eth_chainId":
        return "0x7a69";
      case "anvil_metadata":
        return { chainId: 31337, instanceId: state.instance, forkedNetwork: { forkBlockNumber: basePin.blockNumber } };
      case "eth_getBlockByNumber": {
        const latest = params[0] === "latest";
        return {
          number: toQuantity(latest ? head : basePin.blockNumber),
          timestamp: toQuantity(ctx.blockTimestamp),
          hash: latest ? tip : basePin.blockHash,
        };
      }
      case "eth_getCode":
        return provider.getCode(String(params[0]), Number(params[1]));
      case "eth_call": {
        const call = z.object({ to: z.string(), data: z.string() }).parse(params[0]);
        assert.equal(params[1], toQuantity(head));
        if (call.to === child && call.data === vaultAbi.encodeFunctionData("previewRedeem", [100]))
          return vaultAbi.encodeFunctionResult("previewRedeem", [[90]]);
        if (call.to === child && call.data === vaultAbi.encodeFunctionData("previewCash", [100, false]))
          return vaultAbi.encodeFunctionResult("previewCash", [10]);
        if (call.to === usdc && call.data === tokenAbi.encodeFunctionData("allowance", [action.sender, child]))
          return tokenAbi.encodeFunctionResult("allowance", [0]);
        return provider.call({ ...call, blockTag: head });
      }
      case "debug_traceCall": {
        traces++;
        assert.deepEqual(params[0], { from: action.sender, to: child, data, gas: "0x1000000" });
        assert.equal(params[1], toQuantity(head));
        if (replace) tip = hash(head + 1);
        const logs = [
          log("FeeCharged", [action.sender, false, 100, 2, 0, 1, 1]),
          log("Redeemed", [action.sender, 100, 98, [90]]),
        ];
        return {
          type: "CALL",
          from: action.sender,
          to: child,
          input: data,
          gasUsed: "0x2",
          output: hash(98),
          calls: [{ type: "DELEGATECALL", from: child, to: implementation, gasUsed: "0x1", input: data, logs }],
        };
      }
      default:
        assert.fail("Unexpected method " + method);
    }
  }
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw: unknown = await new Request(input, init).json();
    const requests = z.array(envelope).parse([raw].flat());
    const responses = await Promise.all(
      requests.map(async (req) => ({ jsonrpc: "2.0", id: req.id, result: await answer(req) })),
    );
    return Response.json(Array.isArray(raw) ? responses : responses[0]);
  });
  loop = runReviews(config, pool, stop.signal);
  assert.deepEqual((await indexedNested(ctx, "simulate", { ...action, deadline: "1" })).body, {
    kind: "error",
    error: { code: "INVALID_ACTION" },
  });
  const response = await indexedNested(ctx, "simulate", action);
  assert.equal(response.status, 200);
  const proof = requireOk(decodeNestedResult(nestedActionSchema.parse(action), response.body));
  assert.equal(proof.target, child);
  assert.equal(proof.calldataHash, keccak256(data));
  assert.equal(proof.parent.net, "98");
  assert.equal(traces, 1);
  const childRequest = reviewPayload.parse({
    kind: "child",
    draftDigest: hash(10),
    selected: [child],
    candidates: [
      { child, count: 1, backing: none() },
      { child: toBeHex(333, 20), count: 2, backing: none() },
    ],
  });
  const check = async () => requireOk(await requestReview(ctx, childRequest)).result;
  const expected = (admission: string) => ({
    draftDigest: hash(10),
    answers: [
      { child, count: 1, admission },
      { child: toBeHex(333, 20), count: 2, admission: "unknown" },
    ],
  });
  assert.deepEqual(await check(), expected("eligible"));
  state.funded = false;
  assert.deepEqual(await check(), expected("unavailable"));
  state.funded = true;
  state.allowance = 0n;
  assert.deepEqual(await check(), expected("unknown"));
  assert.equal(state.probes, 1);
  replace = true;
  assert.deepEqual((await indexedNested(ctx, "simulate", action)).body, {
    kind: "error",
    error: { code: "STALE_HASH" },
  });
  assert.equal(traces, 2);
  assert.deepEqual(
    [...calls].sort(),
    ["anvil_metadata", "debug_traceCall", "eth_call", "eth_chainId", "eth_getBlockByNumber", "eth_getCode"].sort(),
  );
  await ponder.query("UPDATE ponder_g1.stream_head SET through_hash=$1", [tip]);
  assert(!requireOk(await currentReviewBlock(ctx)));
  assert.deepEqual(await requestReview(ctx, payload), { kind: "error", error: { code: "STALE_BATCH" } });
  requireOk(await purgeReviews(ctx.store));
  assert.equal((await fusion.query("SELECT * FROM fusion_app.review_request")).rowCount, 0);
});
