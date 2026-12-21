import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { z } from "zod";

const web = "fusion-demo-indexed-split-frontend-1";
const origin = "http://127.0.0.1:34177";
const wallet = "http://127.0.0.1:8546";
const mounts: unknown = JSON.parse(
  execFileSync("docker", ["inspect", web, "--format", "{{json .Mounts}}"], { encoding: "utf8" }),
);
assert.deepEqual(mounts, []);
execFileSync(
  "docker",
  [
    "exec",
    web,
    "node",
    "--input-type=module",
    "-e",
    `
  import { connect } from "node:net";
  import assert from "node:assert/strict";
  for (const port of [3001,8545,18567]) {
    const status = await new Promise(resolve=>{
      const socket = connect(port,"gateway",()=>{socket.destroy(); resolve("open")});
      socket.setTimeout(3000,()=>{socket.destroy();resolve("timeout")});
      socket.on("error",error=>resolve(error.code));
    });
    assert.equal(status,"ECONNREFUSED");
  }
  assert.equal((await fetch("http://gateway:8080/api/v1/runtime")).status,401);
`,
  ],
  { stdio: "inherit", timeout: 15000 },
);

const config = await fetch(origin + "/api/config");
assert.equal(config.status, 200);
const app = z
  .object({
    configured: z.literal(true),
    localWalletRpc: z.literal(wallet),
    manifest: z.object({ chainId: z.literal(31337), deploymentBlock: z.int() }),
  })
  .parse(await config.json());
const health = await fetch(origin + "/api/v1/health");
assert(health.ok);
assert.equal(z.object({ status: z.string() }).parse(await health.json()).status, "ok");
async function rpc(url: string, method: string, params: unknown[]) {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(30000),
  });
}
const hashes = new Set<string>();
for (const endpoint of [wallet, origin + "/api/rpc"]) {
  const block = await rpc(endpoint, "eth_getBlockByNumber", [
    "0x" + app.manifest.deploymentBlock.toString(16),
    false,
  ]);
  const parsed = z
    .object({ result: z.object({ hash: z.string().regex(/^0x[0-9a-f]{64}$/) }) })
    .parse(await block.json());
  hashes.add(parsed.result.hash);
  assert.equal((await rpc(endpoint, "anvil_nodeInfo", [])).status, 400);
}
assert.equal(hashes.size, 1);
console.log(
  "Isolated frontend, gateway authorization, health, deployment block and RPC restrictions passed.",
);
