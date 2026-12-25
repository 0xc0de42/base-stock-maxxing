import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { none, some } from "@fusion/catalog-contracts";
import { keccak256, toUtf8Bytes, Wallet } from "ethers";
import { createMetadataUpload } from "../../../frontend/src/fusion/live/server/metadataUpload.ts";
import { localEnvironment, settingsFrom } from "../../helpers/frontend-settings.mts";

const address = (n: number) => "0x" + n.toString(16).padStart(40, "0");
const native = {
  schemaVersion: 1, venue: "clanker", chainId: 31337, settlementToken: address(1), deploymentBlock: 12, maxSupply: "100",
  contracts: { factory: address(2), implementation: address(3), executor: address(4), adapter: address(5), guard: address(6),
    inventory: address(7) },
};
const metadata = { name: "Test basket", symbol: "TEST" };
const digest = keccak256(toUtf8Bytes(JSON.stringify(metadata)));
const origin = String(localEnvironment.PUBLIC_APP_ORIGIN);
const contentId = "Q".repeat(46);
const wallet = new Wallet("0x" + "11".repeat(32));

async function publishingSettings(t: TestContext) {
  const directory = await mkdtemp(path.join(tmpdir(), "metadata-upload-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "deployment.json");
  await writeFile(file, JSON.stringify(native));
  return settingsFrom({
    ...localEnvironment, FUSION_DEPLOYMENT_FILE: file, METADATA_PUBLISHING: "1", PINATA_JWT: "private",
  });
}

async function upload(signer = wallet, from = origin) {
  const timestamp = Date.now();
  const nonce = "0x" + "ab".repeat(32);
  const message = `Fusion metadata upload\nOrigin: ${origin}\nAccount: ${wallet.address}\nTimestamp: ${timestamp}\nNonce: ${nonce}\nHash: ${digest}`;
  const signature = await signer.signMessage(message);
  return new Request(origin + "/api/metadata", {
    method: "POST",
    headers: { "content-type": "application/json", origin: from },
    body: JSON.stringify({ account: wallet.address, timestamp, nonce, signature, metadata }),
  });
}

test("a signed metadata upload is published once with the server's token", async t => {
  const post = createMetadataUpload(await publishingSettings(t), () => some("private"));
  const provider = t.mock.method(globalThis, "fetch", async () => Response.json({ IpfsHash: contentId }));
  const request = await upload();
  const again = request.clone();
  const response = await post(request);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { uri: "ipfs://" + contentId, contentHash: digest });
  const [url, options]: unknown[] = provider.mock.calls[0].arguments;
  assert.equal(url, "https://api.pinata.cloud/pinning/pinJSONToIPFS");
  assert(options && typeof options === "object" && "headers" in options);
  assert.deepEqual(options.headers, { "content-type": "application/json", Authorization: "Bearer private" });

  const repeated = await post(again);
  assert.equal(repeated.status, 400);
  assert.deepEqual(await repeated.json(), { error: "Upload authorization already used." });
  assert.equal(provider.mock.callCount(), 1);
});

test("a metadata upload sends nothing without a token, valid settings, the app's origin and the account's signature", async t => {
  const settings = await publishingSettings(t);
  t.mock.method(globalThis, "fetch", async () => assert.fail("must not send"));
  const token = () => some("private");
  const refusal = async (post: ReturnType<typeof createMetadataUpload>, request: Request) => {
    const response = await post(request);
    return [response.status, await response.json()];
  };
  assert.deepEqual(await refusal(createMetadataUpload(settings, none), await upload()),
    [503, { error: "Metadata publishing is not configured. Supply an existing IPFS metadata URI." }]);
  const refused = settingsFrom({ ...localEnvironment, RPC_MAX_IN_FLIGHT: "private" });
  assert.deepEqual(await refusal(createMetadataUpload(refused, token), await upload()), [400, { error: "Runtime unavailable" }]);
  const post = createMetadataUpload(settings, token);
  assert.deepEqual(await refusal(post, await upload(wallet, "https://another.example")),
    [400, { error: "Cross-origin requests are not accepted." }]);
  assert.deepEqual(await refusal(post, await upload(new Wallet("0x" + "22".repeat(32)))),
    [400, { error: "Invalid upload signature." }]);
});
