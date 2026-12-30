import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { Interface, keccak256, toBeHex, type JsonRpcProvider, type TransactionRequest } from "ethers";
import { z } from "zod";
import artifact from "../../../../contracts/dist/LocalClankerVaultFactory.json" with { type: "json" };
import { basePin } from "../../../helpers/backend-settings.mts";
import { BASE_CLANKER_DEPLOYMENTS } from "../../../../packages/catalog-domain/src/clanker-deployments.ts";
import { FEE_VAULT_ABI, FEE_VAULT_FACTORY_ABI, INDEX_ERC20_ABI } from "../../../../packages/fusion-read/src/indexAbi.ts";
import { parseIndexDeployment } from "../../../../packages/fusion-read/src/indexDeployment.ts";
import { testDouble } from "../../../helpers/test-double.cts";

let compiled: string | undefined;
// The test-only previews are not in contracts/dist. Compile in memory on clean checkouts.
export function previewCode(): string {
  if (compiled) return compiled;
  const root = new URL("../../../../contracts/", import.meta.url);
  const name = "LocalVaultPreview", file = `contracts/test/${name}.sol`;
  const read = (path: string) => readFileSync(new URL(path, root), "utf8");
  const solc = createRequire(new URL("package.json", root))("solc");
  const input = { language: "Solidity", sources: { [file]: { content: read(file) } },
    settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: "cancun",
      outputSelection: { [file]: { [name]: ["evm.deployedBytecode.object"] } } } };
  const output: unknown = JSON.parse(solc.compile(JSON.stringify(input), {
    import: (path: string) => ({ contents: read(path.startsWith("@") ? "node_modules/" + path : path) }),
  }));
  const contract = z.object({ evm: z.object({ deployedBytecode: z.object({ object: z.string().regex(/^[a-f0-9]+$/) }) }) });
  const runtime = "0x" + z.object({ contracts: z.object({ [file]: z.object({ [name]: contract }) }) })
    .parse(output).contracts[file][name].evm.deployedBytecode.object;
  compiled = runtime;
  return runtime;
}

const factoryAbi = new Interface(artifact.abi);
const shareAbi = new Interface(FEE_VAULT_ABI);
const launchAbi = new Interface(FEE_VAULT_FACTORY_ABI);
const executionAbi = new Interface([
  "function settlementToken() view returns(address)", "function verifier() view returns(address)",
  "function routePolicyVersion() view returns(uint256)", "function assetKind(address) view returns(uint8)",
  "function stockPool(address) view returns(address)", "function nativeFactory() view returns(address)",
]);
const previewAbi = new Interface([
  "function simulate(bytes creation) returns(address,bytes32,uint256,uint256,uint256,uint256)",
  "function executionVersion() view returns(uint256)", "function factory() view returns(address)",
  "function funder() view returns(address)",
]);
const tokenAbi = new Interface([...INDEX_ERC20_ABI, "function isLaunchToken(address) view returns(bool)"]);
const poolAbi = new Interface(["function slot0() view returns(uint160)", "function liquidity() view returns(uint128)"]);

/** An indexed deployment with an earlier version 5 factory, a leaf basket and a nested one, all read at one head. */
export function vaultFixture() {
  const account = (i: number) => toBeHex(i, 20);
  const [factory, implementation, executor, preview, funder, verifier, child, parent, stock, pool, clanker, oldFactory, oldShare] =
    Array.from({ length: 13 }, (_, i) => account(100 + i));
  const settlementToken = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const deploymentBlock = basePin.blockNumber + 1, head = deploymentBlock + 3;
  const base = { schemaVersion: 1, issuanceModel: "clanker-vault", chainId: 31337, deploymentBlock, settlementToken };
  const manifest = parseIndexDeployment({ ...base, executionVersion: 5, routePolicyVersion: 1, preview,
    contracts: { factory, implementation, executor }, assets: [{ address: clanker }],
    previousVaultDeployment: { ...base, executionVersion: 5, contracts: { factory: oldFactory, implementation, executor } },
  });
  assert(manifest.executionVersion !== 2 && manifest.routePolicyVersion === 1);
  const nativeFactory = BASE_CLANKER_DEPLOYMENTS.find(entry => entry.version === "v5")?.factory;
  const state = {
    code: previewCode(), factoryVersion: 5n, priorVersion: 5n, policy: 1n,
    implementation, executor, launchCap: 5_000_000n, verifier, funder, previewFactory: factory, balance: 10_000_000n, allowance: 10_000_000n,
    funded: true, received: 1n, probes: 0, liquidity: 10n, pin: basePin.blockHash, instance: toBeHex(600, 32), chainId: 31337n,
    headHash: toBeHex(head, 32), clankerKind: 2n,
  };
  const hash = (n: number) => n === basePin.blockNumber ? state.pin : n === head ? state.headHash : toBeHex(n, 32);
  const provider = testDouble<JsonRpcProvider>({
    async getSigner(index: number) { assert.equal(index, 16); return { address: verifier }; },
    async send(method: string) {
      if (method === "anvil_nodeInfo") return { forkConfig: { forkBlockNumber: basePin.blockNumber } };
      if (method === "anvil_metadata") return { chainId: 31337, instanceId: state.instance };
      assert.fail("Unexpected RPC method " + method);
    },
    destroy() {},
    async getNetwork() { return { chainId: state.chainId }; },
    async getBlock(tag: string | number) {
      const number = tag === "latest" ? head : Number(tag);
      return { number, hash: hash(number), timestamp: 1_800_000_000 };
    },
    async getCode(target: string, block: number) {
      assert.equal(block, head);
      assert.equal(target.toLowerCase(), preview);
      return state.code;
    },
    // Each launch is one transaction: the vault's first deposit, then the factory's record of it.
    async getLogs({ address }: { address?: string }) {
      const deposited = shareAbi.getEvent("Deposited"), created = factoryAbi.getEvent("PortfolioCreated");
      assert(deposited && created);
      const logs = [[factory, child], [factory, parent], [oldFactory, oldShare]].flatMap(([owner, share], i) => [
        { ...shareAbi.encodeEventLog(deposited, [funder, 10n ** 18n, 1_000_000n, [1n]]), address: share },
        { ...factoryAbi.encodeEventLog(created, [funder, share, share, 10n ** 18n, 1_000_000n]), address: owner },
      ].map((log, j) => ({ ...log, index: 2 * i + j, blockNumber: head, blockHash: hash(head), removed: false,
        transactionHash: hash(head + i), transactionIndex: i })));
      return logs.filter(log => address === undefined || log.address === address.toLowerCase());
    },
    async call(tx: TransactionRequest) {
      assert.equal(tx.blockTag, head);
      const target = String(tx.to).toLowerCase();
      const abi = target === factory || target === oldFactory ? factoryAbi : target === preview ? previewAbi :
        target === executor ? executionAbi : target === pool ? poolAbi :
        target === child || target === parent || target === oldShare ? shareAbi : tokenAbi;
      const parsed = abi.parseTransaction({ data: String(tx.data) });
      assert.ok(parsed);
      const arg = parsed.args.length ? String(parsed.args[0]).toLowerCase() : "";
      if (parsed.name === "allowance" || parsed.name === "balanceOf") assert.equal(arg, funder);
      if (parsed.name === "allowance") assert.equal(String(parsed.args[1]).toLowerCase(), preview);
      if (parsed.name === "simulate") {
        assert.equal(launchAbi.parseTransaction({ data: parsed.args[0] })?.name, "createPortfolio");
        state.probes++;
        return previewAbi.encodeFunctionResult("simulate", [factory, keccak256(parsed.args[0]), 100000n, 98000n * 10n ** 12n, 50000n, state.received]);
      }
      const values: Record<string, unknown> = {
        funded: state.funded, closed: false, vault: child, settlement: settlementToken,
        issuanceModel: "clanker-vault", settlementToken, implementation: state.implementation, executor: state.executor, MAX_LAUNCH_USDC: state.launchCap,
        executionVersion: target === factory ? state.factoryVersion : state.priorVersion,
        routePolicyVersion: state.policy, verifier: state.verifier,
        factory: target === preview ? state.previewFactory : target === oldShare ? oldFactory : factory,
        funder: state.funder, balanceOf: state.balance, allowance: state.allowance, nativeFactory, isLaunchToken: arg === clanker,
        assetKind: arg === clanker ? state.clankerKind : arg === stock ? 1n : 0n, stockPool: pool, liquidity: state.liquidity, slot0: 1n << 96n,
        isVault: target === oldFactory ? arg === oldShare : arg === child || arg === parent, vaultOf: arg,
        creator: funder, name: "Portfolio", symbol: target === child ? "LEAF" : target === oldShare ? "FIVE" : "MIX",
        nestingDepth: target === parent ? 1n : 0n, executionLegCount: target === parent ? 2n : 1n,
        metadataURI: "", totalSupply: 2n * 10n ** 18n, constituents: target === parent ? [stock, child] : [settlementToken],
        collateralBalance: arg === stock ? 3_000_000n : arg === child ? 10n ** 18n : 7_000_000n,
        cashBalance: target === parent ? 500_000n : 1_000_000n,
      };
      return abi.encodeFunctionResult(parsed.name, [values[parsed.name]]);
    },
  });
  return { manifest, provider, state, head, child, parent, oldFactory, oldShare, clanker, verifier, stock };
}
