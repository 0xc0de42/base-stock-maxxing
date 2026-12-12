import { err, ok, type Result } from "@fusion/catalog-contracts";
import { Contract, id, keccak256, zeroPadValue, type JsonRpcProvider } from "ethers";
import { readFile } from "node:fs/promises";
import { parseBasePin } from "../../packages/fusion-read/src/baseFork";
import defaults from "../../contracts/config/base-fork.json";

export const strategyRpc = "http://127.0.0.1:18545";
export const strategyPin = {
  chainId: 8453, blockNumber: 68_001_374,
  blockHash: "0xe59d9b04b4044d250b012a37c1dced71be412a66dd88cffae37cea3e5636d9a4",
} as const;

// Circle CCTP V2 deployments https://developers.circle.com/cctp/references/contract-addresses
export const strategyAddresses = {
  usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  avUSDC: "0x944766f715b51967E56aFdE5f0Aa76cEaCc9E7f9",
  messenger: "0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d",
  transmitter: "0x81D40F21F12A8F0E3252Bccb954D722d4c464B64",
  minter: "0xfd78EE919681417d192449715b2594ab58f5D002",
} as const;

// Runtime hashes and implementation pointers at the reviewed Base pin.
// USDC uses the older ZeppelinOS slot. TokenMinterV2 is a direct deployment.
const { usdc, avUSDC, messenger, transmitter, minter } = strategyAddresses;
const erc1967 = BigInt(id("eip1967.proxy.implementation")) - 1n;
const circleProxy = "0xd2c8d48075d832fb7d07f6db5545a1bee37fdf886325c441a8dd1cef4c9dae99";
const proxies = [
  [usdc, "0xa6705a10bb756b5dea144591118be77d7af0c3eee3bf2dfe2583dcb0364fefab",
    "0x2Ce6311ddAE708829bc0784C967b7d77D19FD779", "0x11b75a237997ab8328f65b2d5a55c10f0346d0a175741ed42ddf4f2c66b9e873"],
  [avUSDC, "0x538b36052829fd08b1a4f9c72cd79c9931671ffbd3d186d452846a3ac4054d8c",
    "0xe79184763b27FA8bB0eB2d6AF1F0123D43AF0e89", "0x40a114078274d314fcb1afc64403f44bfb1a3d185c4a20ecff3bbdf21495b171"],
  [messenger, circleProxy, "0x555E272506C06e7E559d57418563742AFE363ec8",
    "0x6c864e374854e06fd5d42b3e9de53ef9ad4d863b83a8c5dd1cf6e2a67fd2b535"],
  [transmitter, circleProxy, "0x7Db629f6Acc20Be49a0A7565c21CC178E9Ac21e3",
    "0x1c103738027742a17d3758356fc53deff294f9ac593189e104542e781c6f04a5"],
] as const;

type ForkIssue = "DISPOSABLE_FORK_REQUIRED" | "WRONG_PIN" | "WRONG_FORK"
  | "WRONG_USDC" | "AVANTIS_BLOCKED" | "CCTP_BLOCKED" | "SIGNERS_UNAVAILABLE";

export async function validateStrategyEnvironment(env: NodeJS.ProcessEnv): Promise<Result<true, ForkIssue>> {
  if (env.DISPOSABLE_VAULT_FORK !== "1" || env.LOCAL_BASE_RPC_URL !== strategyRpc ||
      !env.FUSION_BASE_FORK_FILE) return err("DISPOSABLE_FORK_REQUIRED");
  try {
    const pin = parseBasePin(JSON.parse(await readFile(env.FUSION_BASE_FORK_FILE, "utf8")));
    if (pin.kind === "error" || pin.value.blockNumber !== strategyPin.blockNumber ||
        pin.value.blockHash !== strategyPin.blockHash) return err("WRONG_PIN");
  } catch {
    return err("WRONG_PIN");
  }
  if (defaults.settlementToken !== usdc) return err("WRONG_USDC");
  return ok(true);
}

export async function verifyStrategyFork(provider: JsonRpcProvider): Promise<Result<true, ForkIssue>> {
  let issue: ForkIssue = "WRONG_FORK";
  try {
    const block = await provider.getBlock(strategyPin.blockNumber);
    if ((await provider.getNetwork()).chainId !== 31337n || block?.hash !== strategyPin.blockHash)
      return err(issue);
    for (const [proxy, runtime, logic, implementationHash] of proxies) {
      issue = proxy === usdc ? "WRONG_USDC" : proxy === avUSDC ? "AVANTIS_BLOCKED" : "CCTP_BLOCKED";
      const slot = proxy === usdc ? id("org.zeppelinos.proxy.implementation") : erc1967;
      if (keccak256(await provider.getCode(proxy)) !== runtime ||
          await provider.getStorage(proxy, slot) !== zeroPadValue(logic, 32) ||
          keccak256(await provider.getCode(logic)) !== implementationHash) return err(issue);
    }
    const abi = ["function symbol() view returns(string)", "function decimals() view returns(uint8)"];
    issue = "WRONG_USDC";
    const settlement = new Contract(usdc, abi, provider);
    if (await settlement.symbol() !== "USDC" || await settlement.decimals() !== 6n) return err(issue);
    issue = "AVANTIS_BLOCKED";
    const vault = new Contract(avUSDC, [...abi, "function asset() view returns(address)"], provider);
    if (await vault.asset() !== usdc || await vault.decimals() !== 6n || await vault.symbol() !== "avUSDC")
      return err(issue);
    issue = "CCTP_BLOCKED";
    const bridge = new Contract(messenger, [
      "function localMessageTransmitter() view returns(address)",
      "function localMinter() view returns(address)",
      "function remoteTokenMessengers(uint32) view returns(bytes32)",
    ], provider);
    const source = new Contract(transmitter, ["function localDomain() view returns(uint32)"], provider);
    const burn = new Contract(minter, ["function burnLimitsPerMessage(address) view returns(uint256)"], provider);
    if (keccak256(await provider.getCode(minter)) !== "0xfc330d52b7656b971ef47bbb8cd44877181fbc9ac0fe76cb4cb5bb364a992eff" ||
        await source.localDomain() !== 6n || await bridge.localMessageTransmitter() !== transmitter ||
        await bridge.localMinter() !== minter || await burn.burnLimitsPerMessage(usdc) <= 0n) return err(issue);
    for (const domain of [0, 19]) {
      if (await bridge.remoteTokenMessengers(domain) !== zeroPadValue(messenger, 32)) return err(issue);
    }
    issue = "SIGNERS_UNAVAILABLE";
    const creator = await provider.getSigner(0);
    const buyer = await provider.getSigner(1);
    if (creator.address === buyer.address || await provider.getBalance(creator.address) === 0n ||
        await provider.getBalance(buyer.address) === 0n) return err(issue);
    return ok(true);
  } catch {
    return err(issue);
  }
}

export async function connectStrategyFork(): Promise<Result<JsonRpcProvider, ForkIssue>> {
  const valid = await validateStrategyEnvironment(process.env);
  if (valid.kind === "error") return valid;
  try {
    // Avoid starting an ethers network-detection retry loop if the private process stopped.
    await fetch(strategyRpc, { signal: AbortSignal.timeout(1500) });
    // base-fork reads the runtime pin on module initialization.
    const { connectFork } = await import("./base-fork.cts");
    const provider = await connectFork();
    const check = await verifyStrategyFork(provider);
    if (check.kind === "ok") return ok(provider);
    provider.destroy();
    return check;
  } catch {
    return err("WRONG_FORK");
  }
}
