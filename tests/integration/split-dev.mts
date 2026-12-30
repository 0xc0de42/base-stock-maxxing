import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { z } from "zod";

const web = "fusion-demo-indexed-split-frontend-1";
const api = "fusion-demo-indexed-split-backend-1";
const origin = "http://127.0.0.1:34177";
const wallet = "http://127.0.0.1:8546";
const mounts: unknown = JSON.parse(
  execFileSync("docker", ["inspect", web, "--format", "{{json .Mounts}}"], { encoding: "utf8" }),
);
assert.deepEqual(mounts, []);
function probe(container: string, code: string) {
  const helpers = `
  import { connect } from "node:net";
  import assert from "node:assert/strict";
  async function denied(host, port) {
    const status = await new Promise(resolve=>{
      const socket = connect(port,host,()=>{socket.destroy(); resolve("open")});
      socket.setTimeout(3000,()=>{socket.destroy();resolve("timeout")});
      socket.on("error",error=>resolve(error.code));
    });
    assert.ok(["ECONNREFUSED","ENETUNREACH","ENOTFOUND","EHOSTUNREACH"].includes(status),host+":"+port+" "+status);
  }
`;
  execFileSync("docker", ["exec", container, "node", "--input-type=module", "-e", helpers + code], {
    stdio: "inherit",
    timeout: 15_000,
  });
}

probe(
  web,
  `
  for (const port of [8545,18567,42069]) await denied("anvil", port);
  for (const path of ["runtime","health"])
    assert.equal((await fetch("http://backend:3001/api/v1/" + path)).status,401);
`,
);
probe(
  api,
  `
  import { readFileSync } from "node:fs";
  // The API must have neither a default route nor a listener it can use to
  // reach restricted RPC on its directly connected networks.
  assert.doesNotMatch(readFileSync("/proc/net/route","utf8"), /^\\S+\\s+00000000\\s+/m);
  for (const host of ["127.0.0.1", "anvil", "ponder"]) {
    for (const port of [8545,8546,18567]) await denied(host, port);
  }
  await denied("frontend",3000);
  assert.equal((await fetch("http://ponder:42069/ready")).status,200);
`,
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
  const block = await rpc(endpoint, "eth_getBlockByNumber", ["0x" + app.manifest.deploymentBlock.toString(16), false]);
  const parsed = z
    .object({ result: z.object({ hash: z.string().regex(/^0x[0-9a-f]{64}$/) }) })
    .parse(await block.json());
  hashes.add(parsed.result.hash);
  assert.equal((await rpc(endpoint, "anvil_nodeInfo", [])).status, 400);
}
assert.equal(hashes.size, 1);
console.log("Direct API authorization, isolation, health, deployment block and restricted wallet reads passed.");
