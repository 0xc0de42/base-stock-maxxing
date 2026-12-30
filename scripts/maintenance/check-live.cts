"use strict";
/** Go-live check. It only reads: Base through BASE_RPC_URL, the deployment record and the built page.
 * It fails while anything of the test setup is left, so a release can run it as its last step. */
import fs = require("node:fs");
import path = require("node:path");
import { Contract, HDNodeWallet, JsonRpcProvider, ZeroAddress } from "ethers";
import { mnemonic } from "../demo/accounts.cts";
import { parseIndexDeployment } from "../../packages/fusion-read/src/indexDeployment";

const BASE = 8453;
const TEST_CHAINS = new Set([31337, 1337, 84532, 84531, 11155111]);
const root = path.resolve(__dirname, "../..");

export interface Finding { check: string; ok: boolean; detail: string }
/** The chain reads the check needs. A test passes its own. A read that the contract doesn't have gives undefined. */
export interface LiveReads {
  chainId(): Promise<number>;
  hasCode(address: string): Promise<boolean>;
  view(address: string, signature: string): Promise<unknown>;
}

/** The accounts of Anvil's public mnemonic. Anyone can sign for them. */
export function publicAccounts(count = 20): Set<string> {
  const base = HDNodeWallet.fromPhrase(mnemonic, undefined, "m/44'/60'/0'/0");
  return new Set(Array.from({ length: count }, (_, i) => base.deriveChild(i).address.toLowerCase()));
}

export function checkSettings(env: Record<string, string | undefined>): Finding[] {
  const mode = env.NEXT_PUBLIC_FUSION_ENV;
  const chain = env.EXPECTED_CHAIN_ID;
  return [
    { check: "build mode", ok: mode === "production",
      detail: mode === "production" ? "NEXT_PUBLIC_FUSION_ENV=production" : "Build with NEXT_PUBLIC_FUSION_ENV=production, which refuses every chain but Base." },
    { check: "expected chain", ok: chain === undefined || chain === String(BASE), detail: `EXPECTED_CHAIN_ID is ${chain ?? "not set"}.` },
  ];
}

export async function checkDeployment(manifest: unknown, reads: LiveReads): Promise<Finding[]> {
  const findings: Finding[] = [];
  const add = (check: string, ok: boolean, detail: string) => findings.push({ check, ok, detail });
  const record = typeof manifest === "object" && manifest !== null ? (manifest as Record<string, unknown>) : {};
  const chainId = Number(record.chainId);
  add("deployment chain", chainId === BASE,
    TEST_CHAINS.has(chainId) ? `The deployment is on test chain ${chainId}.` : `The deployment is on chain ${chainId}.`);
  try {
    parseIndexDeployment(manifest);
    add("app support", true, "The app can open this deployment.");
  } catch (error) {
    add("app support", false, `The app refuses this deployment: ${error instanceof Error ? error.message : "unknown reason"}`);
  }
  const node = await reads.chainId();
  add("node chain", node === BASE, `BASE_RPC_URL answers for chain ${node}.`);
  const contracts = typeof record.contracts === "object" && record.contracts !== null ? (record.contracts as Record<string, unknown>) : {};
  if (chainId !== BASE || node !== BASE) return findings;
  for (const name of ["factory", "implementation", "executor"]) {
    const address = contracts[name];
    const ok = typeof address === "string" && (await reads.hasCode(address));
    add(`${name} code`, ok, ok ? `${name} has code on Base.` : `${name} has no code on Base.`);
  }
  const factory = String(contracts.factory), executor = String(contracts.executor);
  const cap = await reads.view(factory, "MAX_LAUNCH_USDC() view returns(uint256)");
  add("factory build", cap === undefined, cap === undefined ? "Not the local factory." : `This is the local factory, capped at ${String(cap)} USDC units.`);
  const verifier = await reads.view(executor, "verifier() view returns(address)");
  add("route verifier", verifier === undefined || !publicAccounts().has(String(verifier).toLowerCase()),
    verifier === undefined ? "Routes are fixed at deployment." : `Routes are registered by ${String(verifier)}.`);
  const recipient = await reads.view(factory, "protocolRecipient() view returns(address)");
  const owned = typeof recipient === "string" && recipient !== ZeroAddress && !publicAccounts().has(recipient.toLowerCase());
  add("fee recipient", owned, owned ? `Protocol fees go to ${recipient}. Confirm that you control it.` : `Protocol fees go to ${String(recipient)}, which is not yours alone.`);
  return findings;
}

/** Test material that must not reach a visitor. */
const LEFTOVERS: ReadonlyArray<readonly [string, RegExp]> = [
  ["sample asset names", /\(demo\)/],
  ["simulated portfolio text", /simulated prices/i],
  ["public Anvil mnemonic", /test test test test test/],
  ["public Anvil account", /f39fd6e51aad88f6f4ce6ab8827279cfffb92266/i],
];
export function checkBundle(files: ReadonlyArray<{ name: string; text: string }>): Finding[] {
  if (!files.length) return [{ check: "built page", ok: false, detail: "No build found. Run npm --prefix frontend run build first." }];
  return LEFTOVERS.map(([what, pattern]) => {
    const found = files.find((file) => pattern.test(file.text));
    return { check: `no ${what}`, ok: !found, detail: found ? `Found in ${found.name}.` : `${files.length} files are clean.` };
  });
}

function scripts(directory: string): string[] {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    return entry.isDirectory() ? scripts(file) : /\.(js|css|html)$/.test(entry.name) ? [file] : [];
  });
}

async function main() {
  const file = process.argv[2];
  if (!file || !process.env.BASE_RPC_URL) {
    console.error("Usage: BASE_RPC_URL=… NEXT_PUBLIC_FUSION_ENV=production npm run check:live -- /absolute/deployment.json");
    process.exitCode = 2;
    return;
  }
  const provider = new JsonRpcProvider(process.env.BASE_RPC_URL);
  const reads: LiveReads = {
    chainId: async () => Number((await provider.getNetwork()).chainId),
    hasCode: async (address) => (await provider.getCode(address)) !== "0x",
    view: async (address, signature) => {
      const name = signature.slice(0, signature.indexOf("("));
      try {
        return await new Contract(address, ["function " + signature], provider).getFunction(name)();
      } catch (error) {
        // expected: a contract without this function reverts or answers with nothing. Any other failure stops the check.
        if (error instanceof Error && "code" in error && (error.code === "CALL_EXCEPTION" || error.code === "BAD_DATA")) return undefined;
        throw error;
      }
    },
  };
  const built = scripts(path.join(root, "frontend/.next/static"));
  try {
    const findings = [
      ...checkSettings(process.env),
      ...(await checkDeployment(JSON.parse(fs.readFileSync(file, "utf8")), reads)),
      ...checkBundle(built.map((name) => ({ name: path.relative(root, name), text: fs.readFileSync(name, "utf8") }))),
    ];
    for (const { check, ok, detail } of findings) console.log(`${ok ? "ok  " : "FAIL"} ${check}: ${detail}`);
    const failed = findings.filter((finding) => !finding.ok).length;
    console.log(failed ? `${failed} of ${findings.length} checks failed. Do not go live.` : `All ${findings.length} checks passed.`);
    process.exitCode = failed ? 1 : 0;
  } finally {
    provider.destroy();
  }
}
if (require.main === module)
  void main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "The check failed.");
    process.exitCode = 1;
  });
