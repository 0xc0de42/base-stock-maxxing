import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";

const entry = "backend/src/indexing/main.ts";

test("the executable Fusion API has no node transport, signer, gateway or file database", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "fusion-api-build-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const outfile = join(directory, "server.cjs");
  const bundle = await build({
    entryPoints: [entry],
    outfile,
    platform: "node",
    target: "node22",
    format: "cjs",
    bundle: true,
    write: false,
    metafile: true,
  });
  // Inspect emitted modules. Pure address and ABI utilities are used to
  // validate public runtime data and do not give Fusion a provider.
  for (const output of Object.values(bundle.metafile.outputs)) {
    for (const path of Object.keys(output.inputs)) {
      assert.doesNotMatch(
        path,
        /(?:^|\/)(?:packages\/indexer|backend\/src\/(?:gateway|catalog\/indexer)|scripts\/demo)\//,
      );
      assert.doesNotMatch(path, /\/ethers\/lib\.[^/]+\/(?:providers|wallet|contract)\//);
      assert.doesNotMatch(path, /\/viem\/_[^/]+\/(?:clients|accounts|actions)\//);
    }
    for (const imported of output.imports) assert.doesNotMatch(imported.path, /sqlite|ethers|viem|^ponder$/);
  }
  const [api] = bundle.outputFiles;
  assert.doesNotMatch(
    api.text,
    /node:sqlite|eth_sendRawTransaction|eth_call|eth_getLogs|anvil_set|JsonRpcProvider|privateKeyToAccount|gateway:8080|BASE_FORK_UPSTREAM_RPC_URL/,
  );
  await writeFile(outfile, api.contents);
  for (const args of [["--import", "tsx", entry], [outfile]]) {
    // Exercise actual process.env in both module systems. Zod record
    // validation otherwise rejects Node's environment object itself.
    const result = spawnSync(process.execPath, args, {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: directory,
        DATABASE_URL: "postgresql://chain_reader:do-not-log@postgres/fusion",
        PONDER_SQL_URL: "http://ponder:42069/sql",
        CHAIN_SCOPE_ID: "contract-test",
        INDEX_GENERATION_ID: "g1",
      },
      timeout: 10000,
    });
    assert.equal(result.status, 1);
    const diagnostics = result.stdout + result.stderr;
    assert.match(diagnostics, /"code":"INVALID_SETTING","field":"DATABASE_URL"/);
    assert.doesNotMatch(diagnostics, /do-not-log/);
  }
});
