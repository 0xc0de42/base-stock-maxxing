import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { none } from "@fusion/catalog-contracts";
import { Pool } from "pg";
import {
  decodeFunctionData,
  encodeFunctionResult,
  isHex,
  keccak256,
  multicall3Abi,
  parseAbi,
  toHex,
  type Hex,
} from "viem";
import { z } from "zod";
import listing from "../../backend/src/catalog/cstockListing.json" with { type: "json" };
import { parseReaderConfig } from "../../packages/indexer/reader/manifest.js";
import type { ObservationQuery } from "../../packages/indexer/reader/observations.js";
import { createChainReader } from "../../packages/indexer/reader/runtime.js";
import { multicall3, type Fetcher } from "../../packages/indexer/reader/verification.js";
import { blockHash } from "../../packages/indexer/src/sources.js";
import { scopeId } from "../../scripts/indexer/anvil.mjs";
import { requireOk, startAnvil, startPonder } from "../../scripts/indexer/local.mjs";
import { startPostgres } from "../../scripts/indexer/postgres.mjs";
import { populate } from "../../scripts/indexer/replay-fixture.mjs";

const readAbi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function totalSupply() view returns (uint256)",
  "function cashBalance() view returns (uint256)",
  "function collateralBalance(address) view returns (uint256)",
  "function constituents() view returns (address[])",
]);

// viem ships the deployless Multicall3 creation code with the pinned client.
// Deploy it on our own empty chain to obtain the actual runtime bytes.
function creationCode(): Hex {
  const require = createRequire(import.meta.url);
  const constants: unknown = require(join(dirname(require.resolve("viem")), "constants/contracts.js"));
  return z.object({ multicall3Bytecode: z.custom<Hex>((value) => isHex(value)) }).parse(constants).multicall3Bytecode;
}

test("the private reader samples a verified local V5 head before Ponder and with wallet access closed", async (t) => {
  const anvil = await startAnvil();
  t.after(() => anvil.stop());
  const pg = requireOk(await startPostgres());
  const pool = new Pool({ connectionString: pg.urls.chain_reader });
  const fusion = new Pool({ connectionString: pg.urls.fusion });
  t.after(async () => {
    await Promise.all([pool.end(), fusion.end()]);
    requireOk(await pg.stop());
  });
  const { client, sources, vaults, account, investor } = await populate(anvil.rpc);
  const created = await client.waitForTransactionReceipt({
    hash: await client.deployContract({ account, abi: [], bytecode: creationCode() }),
    pollingInterval: 20,
  });
  assert.ok(created.contractAddress);
  const code = await client.getCode({ address: created.contractAddress });
  assert.ok(code);
  const quote = sources[0].settlementToken;
  const settlement = await client.getCode({ address: quote });
  assert.ok(settlement);
  const raw = await fetch(anvil.rpc, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "anvil_metadata", params: [] }),
  });
  const {
    result: { instanceId },
  } = z.object({ result: z.object({ instanceId: blockHash }) }).parse(await raw.json());
  const generationId = "greader";
  const manifest = {
    profile: "fixture",
    instanceId,
    sources,
    runtimeGeneration: "a".repeat(64),
    multicallCodeHash: keccak256(code),
    settlementCodeHash: keccak256(settlement),
  };
  function config(approved: unknown = manifest) {
    return requireOk(
      parseReaderConfig({
        CHAIN_SCOPE_ID: scopeId,
        INDEX_GENERATION_ID: generationId,
        DATABASE_URL: pg.urls.chain_reader,
        CHAIN_READER_RPC_URL: "http://127.0.0.1:8545",
        FUSION_VALUATION_INTERVAL_MS: "60000",
        EXPECTED_CHAIN_ID: "31337",
        CHAIN_READER_MANIFEST: JSON.stringify(approved),
      }),
    );
  }
  let head = await client.getBlock();
  let aggregates = 0;
  let replaceAfterRead = false;
  let replaced = false;
  let violation = false;
  const methods = new Set<string>();
  // Redirect only the literal private-queue URL to this test process's
  // ephemeral port. No public listener, archive URL or inherited secret.
  const forward: Fetcher = async (input, init) => {
    const body = z
      .object({ method: z.string(), params: z.array(z.unknown()).default([]) })
      .parse(JSON.parse(String(init?.body)));
    const { method, params } = body;
    methods.add(method);
    if (
      String(input) !== "http://127.0.0.1:8545/" ||
      ![
        "eth_getBlockByNumber",
        "anvil_metadata",
        "eth_chainId",
        "eth_getCode",
        "eth_getTransactionReceipt",
        "eth_call",
      ].includes(method)
    ) {
      violation = true;
      return new Response(null, { status: 403 });
    }
    if (method === "eth_getCode" || method === "eth_call") {
      if (
        !z.strictObject({ blockHash: z.literal(head.hash), requireCanonical: z.literal(true) }).safeParse(params[1])
          .success
      ) {
        violation = true;
        return new Response(null, { status: 403 });
      }
      if (method === "eth_call" && z.object({ to: z.literal(multicall3) }).safeParse(params[0]).success) {
        aggregates++;
        replaced = replaceAfterRead;
      }
    }
    const response = await fetch(anvil.rpc, init);
    if (replaced && method === "eth_getBlockByNumber" && params[0] === toHex(head.number)) {
      const envelope = z
        .object({ result: z.looseObject({ hash: blockHash }) })
        .passthrough()
        .parse(await response.json());
      envelope.result.hash = sources[0].anchorHash;
      return Response.json(envelope);
    }
    return response;
  };
  const reader = createChainReader(config(), pool, forward);
  await t.test("unknown instance, mismatched runtime code and missing Multicall3 withhold proof", async () => {
    const wrong = { ...manifest, instanceId: head.hash };
    assert.deepEqual(await createChainReader(config(wrong), pool, forward).verify(), {
      kind: "error",
      error: { code: "FORK_IDENTITY_MISMATCH" },
    });
    assert.deepEqual(await reader.verify(), { kind: "error", error: { code: "MULTICALL_CODE_MISMATCH" } });
    await client.setCode({ address: multicall3, bytecode: code });
    await client.mine({ blocks: 1 });
    head = await client.getBlock();
    const changed = structuredClone(manifest);
    changed.sources[0].codeHashes.executor = head.hash;
    assert.deepEqual(await createChainReader(config(changed), pool, forward).verify(), {
      kind: "error",
      error: { code: "UNSUPPORTED_FACTORY" },
    });
    const wrongAnchor = structuredClone(manifest);
    wrongAnchor.sources[0].anchorHash = head.hash;
    assert.deepEqual(await createChainReader(config(wrongAnchor), pool, forward).verify(), {
      kind: "error",
      error: { code: "FACTORY_ANCHOR_MISMATCH" },
    });
    assert.equal((await pool.query("SELECT 1 FROM chain_ops.verified_head")).rowCount, 0);
  });
  const { vault } = vaults[1];
  const at = { blockHash: head.hash, requireCanonical: true, address: vault, abi: readAbi } as const;
  const [asset] = await client.readContract({ ...at, functionName: "constituents" });
  const reads: ObservationQuery[] = [
    { method: "totalSupply", asset: quote },
    { method: "totalSupply", asset: vault },
    { method: "balanceOf", asset: vault, argument: account },
    { method: "balanceOf", asset: vault, argument: investor },
    { method: "collateralBalance", asset: vault, argument: asset },
    { method: "cashBalance", asset: vault },
    { method: "totalSupply", asset: quote },
  ];
  await t.test("direct parity, one in-flight batch, bounded work and reuse only at the verified hash", async () => {
    const first = reader.sample(reads);
    const coalesced = reader.sample(reads);
    assert.equal(first, coalesced);
    assert.deepEqual(await reader.verify(), { kind: "error", error: { code: "READER_BUSY" } });
    const sample = requireOk(await first);
    assert.equal(sample.head.hash, head.hash);
    const supply = await client.readContract({ ...at, address: quote, functionName: "totalSupply" });
    assert.deepEqual(
      sample.observations.map((row) => requireOk(row.value)),
      [
        supply,
        await client.readContract({ ...at, functionName: "totalSupply" }),
        await client.readContract({ ...at, functionName: "balanceOf", args: [account] }),
        await client.readContract({ ...at, functionName: "balanceOf", args: [investor] }),
        await client.readContract({ ...at, functionName: "collateralBalance", args: [asset] }),
        await client.readContract({ ...at, functionName: "cashBalance" }),
        supply,
      ],
    );
    assert.equal(aggregates, 1);
    assert.deepEqual(requireOk(await reader.sample(reads)), sample);
    assert.equal(aggregates, 1);
    assert.equal((await pool.query("SELECT 1 FROM chain_ops.asset_observation")).rowCount, 6);
    t.diagnostic("6 distinct contract reads, 1 cold aggregate, 0 warm aggregates at the same hash");
  });
  await t.test(
    "optional revert and an address without code preserve complete evidence before publication",
    async () => {
      const extra: ObservationQuery[] = [
        { asset: quote, method: "assetKind" }, // Mock executor has no assetKind function.
        { asset: investor, method: "totalSupply" },
      ];
      const { observations } = requireOk(await reader.sample([...reads, ...extra]));
      assert.deepEqual(
        observations.slice(-2).map((row) => row.value),
        [
          { kind: "error", error: { code: "REVERTED" } },
          { kind: "error", error: { code: "EMPTY_RESULT" } },
        ],
      );
      assert.equal((await pool.query("SELECT 1 FROM chain_ops.asset_observation WHERE raw_value IS NULL")).rowCount, 2);
      assert.equal(
        (await pool.query("SELECT 1 FROM chain_ops.asset_observation WHERE raw_value IS NOT NULL")).rowCount,
        6,
      );
      assert.equal((await pool.query("SELECT 1 FROM chain_ops.verified_head WHERE NOT invalidated")).rowCount, 1);
      await assert.rejects(fusion.query("SELECT * FROM chain_ops.asset_observation"), { code: "42501" });
      await assert.rejects(pool.query("SELECT * FROM fusion_app.valuation_mark"), { code: "42501" });
      await assert.rejects(pool.query("DELETE FROM chain_ops.asset_observation"), { code: "42501" });
    },
  );

  const ponder = await startPonder(sources, anvil.rpc, pg.urls.ponder, generationId);
  try {
    requireOk(await pg.publish(await ponder.ready(head.hash)));
  } finally {
    await ponder.stop();
  }
  const visible = async () => (await fusion.query("SELECT * FROM chain_ops.canonical_observation")).rowCount;
  await t.test("the selected checkpoint exposes delayed raw evidence through read-only views", async () => {
    assert.equal(await visible(), 8);
    const proof = await fusion.query(
      "SELECT instance_id,block_hash,generation_id,runtime_generation FROM chain_ops.active_head",
    );
    assert.deepEqual(proof.rows, [
      {
        instance_id: instanceId,
        block_hash: head.hash,
        generation_id: generationId,
        runtime_generation: manifest.runtimeGeneration,
      },
    ]);
    const grants = await fusion.query(`SELECT
      has_table_privilege('chain_ops.canonical_observation','SELECT') AS visible,
      has_table_privilege('chain_ops.canonical_observation','INSERT,UPDATE,DELETE') AS writable,
      has_table_privilege('chain_ops.asset_observation','SELECT,INSERT,UPDATE,DELETE') AS raw,
      has_table_privilege('chain_reader','chain_ops.asset_observation','DELETE') AS removable`);
    assert.deepEqual(grants.rows, [{ visible: true, writable: false, raw: false, removable: false }]);
    await assert.rejects(fusion.query("DELETE FROM chain_ops.canonical_observation"), { code: "55000" });
    await assert.rejects(pool.query("UPDATE chain_v1.portfolio SET name='x'"), { code: "42501" });
    const polled = requireOk(await reader.poll({ kind: "valuation", after: none() }));
    assert.ok(polled.observations.some((row) => row.query.method === "cashBalance" && row.value.kind === "ok"));
    assert.ok(polled.observations.filter((row) => row.query.method === "assetKind").length > 100);
    await pool.query(
      "UPDATE chain_ops.verified_head SET verified_at=now()-interval '2 minutes',expires_at=now()-interval '1 minute'",
    );
    assert.equal(await visible(), 0);
    requireOk(await reader.verify());
    assert.ok(Number(await visible()) > 8);
  });
  await t.test(
    "replacement during a pinned sample withdraws proof and stores no observations from that sample",
    async () => {
      await client.mine({ blocks: 1 });
      head = await client.getBlock();
      replaceAfterRead = true;
      assert.deepEqual(await reader.sample(reads), { kind: "error", error: { code: "HEAD_CHANGED" } });
      assert.equal(await visible(), 0);
      const count = () => pool.query("SELECT 1 FROM chain_ops.asset_observation WHERE block_hash=$1", [head.hash]);
      assert.equal((await count()).rowCount, 0);
      replaceAfterRead = false;
      replaced = false;
      requireOk(await reader.sample(reads));
      assert.equal((await count()).rowCount, 6);
      assert.equal(
        (await fusion.query("SELECT * FROM chain_ops.canonical_observation WHERE block_hash=$1", [head.hash])).rowCount,
        0,
      );
    },
  );
  await t.test(
    "head checks refresh stock evidence between valuations and retry only gaps at a quiet head",
    async () => {
      // This fixture has no deployed stock contracts. Supply only their aggregate
      // responses while verifying the actual local blocks and persisting to Postgres.
      const counts: number[] = [];
      let failure: "batch" | "entry" | "none" | "chain" = "batch";
      const refresh = createChainReader(config(), pool, async (input, init) => {
        const { method, id, params } = z
          .object({ method: z.string(), id: z.number(), params: z.array(z.unknown()).default([]) })
          .parse(JSON.parse(String(init?.body)));
        const tx = z.object({ to: z.literal(multicall3), data: z.custom<Hex>(isHex) }).safeParse(params[0]);
        if (method !== "eth_call" || !tx.success) return forward(input, init);
        assert.deepEqual(params[1], { blockHash: head.hash, requireCanonical: true });
        const call = decodeFunctionData({ abi: multicall3Abi, data: tx.data.data });
        assert.equal(call.functionName, "aggregate3");
        const [chain, ...reads] = call.args[0];
        assert.equal(chain.callData, "0x3408e470");
        if (failure === "batch" && counts.length) return forward(input, init);
        counts.push(reads.length);
        if (failure === "batch") return Response.json({ jsonrpc: "2.0", id, result: "0x" });
        const success = (value: bigint) => ({ success: true, returnData: toHex(value, { size: 32 }) });
        const rows = reads.map(() => success(1n));
        if (failure === "entry") {
          rows[0] = { success: false, returnData: "0x" };
          failure = "none";
        }
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: encodeFunctionResult({
            abi: multicall3Abi,
            functionName: "aggregate3",
            result: [success(failure === "chain" ? 8453n : 31337n), ...rows],
          }),
        });
      });
      const tick = () => refresh.poll({ kind: "stocks" });
      const stored = async () =>
        (
          await pool.query(
            `SELECT method, count(*)::int AS count FROM chain_ops.asset_observation
             WHERE block_number=$1 AND block_hash=$2 AND failure IS NULL AND asset = ANY($3::text[])
             GROUP BY method ORDER BY method`,
            [head.number, head.hash, listing.stocks.map(({ address }) => address.toLowerCase())],
          )
        ).rows;
      const expected = ["assetKind", "totalSupply"].map((method) => ({ method, count: listing.stocks.length }));
      await client.mine({ blocks: 1 });
      head = await client.getBlock();
      const valuation = requireOk(await refresh.poll({ kind: "valuation", after: none() }));
      assert.deepEqual(valuation.stockFailure, { kind: "some", value: { code: "INVALID_MULTICALL" } });
      assert.ok(valuation.observations.some((row) => row.query.method === "cashBalance" && row.value.kind === "ok"));
      assert.deepEqual(await stored(), []);
      failure = "entry";
      const partial = requireOk(await tick());
      assert.equal(partial.observations.length, 2 * listing.stocks.length);
      assert.equal(partial.observations.filter((row) => row.value.kind === "error").length, 1);
      assert.equal(requireOk(await tick()).observations.length, 1);
      assert.equal(counts.at(-1), 1);
      assert.deepEqual(await stored(), expected);
      const settled = counts.length;
      requireOk(await tick());
      assert.equal(counts.length, settled);

      await client.mine({ blocks: 1 });
      head = await client.getBlock();
      assert.equal(requireOk(await tick()).head.hash, head.hash);
      assert.deepEqual(await stored(), expected);
      assert.equal(
        counts.slice(settled).reduce((sum, size) => sum + size, 0),
        2 * listing.stocks.length,
      );

      await client.mine({ blocks: 1 });
      head = await client.getBlock();
      failure = "chain";
      assert.deepEqual(await tick(), { kind: "error", error: { code: "CHAIN_MISMATCH" } });
      assert.deepEqual(await stored(), []);
      assert.equal((await pool.query("SELECT 1 FROM chain_ops.verified_head WHERE NOT invalidated")).rowCount, 0);
    },
  );
  assert.equal(violation, false);
  t.diagnostic("Reader methods: " + [...methods].sort().join(", "));
});
