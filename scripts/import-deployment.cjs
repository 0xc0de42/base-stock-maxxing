#!/usr/bin/env node
"use strict";
// Imports only confirmed infrastructure addresses. Never broadcasts or requests a key.
const fs = require("node:fs");
const path = require("node:path");
const root = path.resolve(__dirname, "..");
const venue = require(path.join(root, "package.json")).fusionVenue;
const file = process.argv[2];
if (!file) throw new Error("Usage: npm run import:deployment -- /absolute/path/to/confirmed-deployment.json");
const input = JSON.parse(fs.readFileSync(path.resolve(file), "utf8"));
if (input.venue !== venue) throw new Error("Deployment venue does not match this independent package.");
if (input.status !== "deployed") throw new Error("Import requires status=deployed. An unsigned deployment plan contains predicted addresses only.");
if (![8453, 31337].includes(input.chainId)) throw new Error("Unsupported chain.");
if (input.executionVersion !== undefined && input.executionVersion !== 2) throw new Error("Unsupported execution version.");
if (!/^\d+$/.test(input.maxSupply) || BigInt(input.maxSupply) === 0n) throw new Error("Invalid fixed share supply.");
const address = value => {
  if (typeof value !== "string" || !/^0x[0-9a-f]{40}$/i.test(value) || /^0x0{40}$/i.test(value)) throw new Error("Deployment contains an invalid or placeholder address.");
  return value;
};
const contracts = Object.fromEntries(["factory", "adapter", "executor", "guard", "implementation", "inventory"].map(key => [key, address(input.contracts?.[key])]));
if (!Array.isArray(input.receipts) || input.receipts.length !== 6) throw new Error("Six confirmed infrastructure deployment receipts are required.");
for (const deployed of Object.values(contracts)) {
  const receipt = input.receipts.find(row => row.address?.toLowerCase() === deployed.toLowerCase());
  if (!receipt || !Number.isSafeInteger(receipt.blockNumber) || receipt.blockNumber < 0 || !/^0x[\da-f]{64}$/i.test(receipt.hash)) throw new Error("A deployment receipt is missing or invalid.");
}
function confirmedRouter(key, contract) {
  if (input[key] === undefined) return undefined;
  const router = address(input[key]);
  const receipt = input[key + "Receipt"];
  if (receipt?.contract !== contract || receipt.address?.toLowerCase() !== router.toLowerCase()
    || !Number.isSafeInteger(receipt.blockNumber) || receipt.blockNumber < 0 || !/^0x[\da-f]{64}$/i.test(receipt.hash)) {
    throw new Error(`A confirmed ${contract} receipt is required.`);
  }
  return router;
}
const usdtRouter = confirmedRouter("usdtRouter", "FusionUsdtRouter");
const quickBuyRouter = confirmedRouter("quickBuyRouter", "FusionQuickBuyRouter");
const native = {};
for (const key of ["factory", "hook", "ledger", "settings", "registry", "poolManager", "manager", "buyAdapter", "feeEscrow", "escrow"]) {
  if (input.native?.[key]) native[key] = address(input.native[key]);
}
const deploymentBlock = Math.min(...input.receipts.map(row => row.blockNumber));
const output = { schemaVersion: 1, venue, chainId: input.chainId, settlementToken: address(input.settlementToken),
  ...(input.executionVersion === 2 ? { executionVersion: 2 } : {}),
  maxSupply: input.maxSupply, deploymentBlock, contracts, usdtRouter, quickBuyRouter, native, allowedHooks: (input.allowedHooks || []).map(address),
  referenceFee: input.referenceFee, launchpadId: input.launchpadId, assets: input.assets || [] };
const destination = path.join(root, "frontend", "config", "deployment.json");
if (fs.existsSync(destination) && !process.argv.includes("--replace")) throw new Error("Deployment is already configured. Review it and pass --replace to change this frontend's deployment.");
fs.mkdirSync(path.dirname(destination), { recursive: true });
fs.writeFileSync(destination, JSON.stringify(output, null, 2) + "\n");
console.log(`Configured Fusion on ${venue}. The frontend will verify factory wiring against the RPC before enabling actions.`);
