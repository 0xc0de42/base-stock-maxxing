#!/usr/bin/env node
"use strict";
import fs = require("node:fs");
import path = require("node:path");
const root = path.resolve(__dirname, "../..");
const { getAddress, ZeroAddress } = require(
  path.join(root, "frontend/node_modules/ethers"),
);
const file = process.argv[2];
if (!file)
  throw new Error(
    "Usage: node scripts/deploy/import-index-deployment.cts confirmed-index-deployment.json [--replace]",
  );
const input = JSON.parse(fs.readFileSync(path.resolve(file), "utf8"));
if (
  input.status !== "deployed" ||
  input.issuanceModel !== "deposit" ||
  input.executionVersion !== 2 ||
  input.schemaVersion !== 1 ||
  ![31337, 8453].includes(input.chainId)
)
  throw new Error("A confirmed deposit-driven deployment is required.");
const address = (value: unknown) => {
  if (typeof value !== "string") throw new Error("Missing deployment address.");
  const result = getAddress(value);
  if (result === ZeroAddress)
    throw new Error("Placeholder deployment address.");
  return result;
};
const contracts = Object.fromEntries(
  ["factory", "implementation", "executor"].map((k) => [
    k,
    address(input.contracts?.[k]),
  ]),
);
if (!Number.isSafeInteger(input.deploymentBlock) || input.deploymentBlock < 0)
  throw new Error("Invalid deployment block.");
for (const key of ["factory", "executor"]) {
  const receipt = input.receipts?.find(
    (r: { address: string }) =>
      typeof r.address === "string" &&
      r.address.toLowerCase() === contracts[key].toLowerCase(),
  );
  if (
    !receipt ||
    !Number.isSafeInteger(receipt.blockNumber) ||
    receipt.blockNumber < input.deploymentBlock ||
    !/^0x[\da-f]{64}$/i.test(receipt.hash) ||
    !/^0x[\da-f]{64}$/i.test(receipt.blockHash)
  )
    throw new Error(`Missing confirmed ${key} receipt.`);
}
const output = {
  ...input,
  contracts,
  settlementToken: address(input.settlementToken),
};
const destination = path.join(root, "frontend/config/deployment.json");
fs.mkdirSync(path.dirname(destination), { recursive: true });
const lock = destination + ".lock";
const handle = fs.openSync(lock, "wx");
const temporary = `${destination}.${process.pid}.tmp`;
try {
  if (
    (fs.existsSync(destination) ||
      fs.existsSync(path.join(root, "frontend/config/deployments.json"))) &&
    !process.argv.includes("--replace")
  ) {
    throw new Error(
      "Deployment already configured. Pass --replace to select this model.",
    );
  }
  fs.writeFileSync(temporary, JSON.stringify(output, null, 2) + "\n", {
    flag: "wx",
  });
  fs.renameSync(temporary, destination);
} finally {
  fs.rmSync(temporary, { force: true });
  fs.closeSync(handle);
  fs.unlinkSync(lock);
}
console.log(
  "Configured deposit-driven index portfolios. The application verifies on-chain factory and executor wiring.",
);
