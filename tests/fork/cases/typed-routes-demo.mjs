import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { JsonRpcProvider } from "ethers";
import { loadLiveLibrary } from "./fixture.mjs";
import { launchFixture } from "./launch.mjs";
import pin from "../../../contracts/config/base-fork.json" with { type: "json" };

// Explicit local-only companion to the reverting acceptance test: leave one portfolio visible.
const origin = new URL(process.env.FRONTEND_URL);
const rpcUrl = new URL(process.env.LOCAL_BASE_RPC_URL);
for (const url of [origin, rpcUrl]) assert(url.protocol === "http:" && url.hostname === "127.0.0.1" && url.href === url.origin + "/");
const rpc = new JsonRpcProvider(rpcUrl.href, undefined, { cacheTimeout: -1, pollingInterval: 150 });
try {
  const config = await (await fetch(new URL("/api/config", origin))).json();
  assert(config.configured && config.manifest.executionVersion === 2 && new URL(config.localWalletRpc).href === rpcUrl.href);
  assert.equal((await rpc.getNetwork()).chainId, 31337n);
  assert.equal((await rpc.send("anvil_nodeInfo", [])).forkConfig?.forkBlockNumber, pin.blockNumber);
  assert.equal((await rpc.getBlock(pin.blockNumber)).hash, pin.blockHash);
  const lib = await loadLiveLibrary();
  const venue = { ...lib.clankerVenue, prepareLaunch(context, draft) {
    return lib.clankerVenue.prepareLaunch(context, draft, new URL("/api/clanker/prepare", origin).href);
  } };
  const result = { transactions: [] };
  const qa = { lib, rpc, manifest: config.manifest, result, signer: i => rpc.getSigner(i),
    backend: i => new lib.LiveBackend(config.manifest, rpc, () => rpc.getSigner(i), venue) };
  const created = await launchFixture(qa, { form: {
    name: "Mixed NOICE Portfolio", symbol: "MXNOICE", seed: "999000000", nav: "0.00000001",
    picks: [{ asset: "0x9Cb41FD9dC6891BAe8187029461bfAADF6CC0C69", weight: "50" },
      { asset: "0xc6113b61cCf7184C44C12016E6739ac40f48CcCC", weight: "50" }],
  } });
  Object.assign(result, { ...created.launch, app: origin.origin, rpc: rpcUrl.origin, factory: config.manifest.contracts.factory,
    creator: created.creator, routes: created.review.draft.basket.executionRoutes });
  const dir = path.resolve(process.env.EVIDENCE_DIR || "test-results/typed-routing");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "live-demo.json"), JSON.stringify(result, (_, v) => typeof v === "bigint" ? String(v) : v, 2) + "\n");
  console.log(`Mixed portfolio ${created.launch.createdToken} visible at ${origin.origin}`);
} finally { rpc.destroy(); }
