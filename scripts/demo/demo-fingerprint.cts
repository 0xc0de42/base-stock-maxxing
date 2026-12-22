"use strict";
import fs = require("node:fs");
import path = require("node:path");
import { createHash } from "node:crypto";
import { JsonRpcProvider } from "ethers";
import { balances } from "./funding.cts";
(async () => {
  const root =
    process.env.DEMO_STATE_DIR || path.resolve(__dirname, "../../.demo-local");
  if (!process.env.RPC_URL) throw new Error("RPC_URL_MISSING");
  const rpc = new JsonRpcProvider(process.env.RPC_URL);
  try {
    const hash = createHash("sha256");
    for (const file of [
      "funding.json",
      "bootstrap.json",
      ...fs
        .readdirSync(path.join(root, "population"))
        .filter((n) => /^D.*\.json$/.test(n))
        .sort()
        .map((n) => "population/" + n),
    ])
      hash.update(fs.readFileSync(path.join(root, file)));
    const current = await balances(rpc);
    hash.update(JSON.stringify(current));
    for (const wallet of current)
      hash.update(String(await rpc.getTransactionCount(wallet.address)));
    console.log(hash.digest("hex"));
  } finally {
    rpc.destroy();
  }
})().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
