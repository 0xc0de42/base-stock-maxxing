import assert from "node:assert/strict";
import { Contract, ContractFactory, type JsonRpcProvider, ZeroAddress } from "ethers";
import { addressSchema } from "@fusion/catalog-contracts";
import { bytecode } from "./anvil.mjs";

// LocalClankerVaultExecution checks the immutable Base bindings at deployment.
// Install only the getters needed for this test on the disposable 31337 node.
export async function deployWalletForkFixture(provider: JsonRpcProvider) {
  assert.equal(await provider.send("eth_chainId", []), "0x7a69");
  const account = await provider.getSigner(0);
  async function deploy(path: string, types = "", ...args: unknown[]) {
    const factory = new ContractFactory(["constructor(" + types + ")"], await bytecode(path), account);
    const contract = await factory.deploy(...args);
    await contract.waitForDeployment();
    return contract;
  }
  async function install(at: string, path: string, types = "", ...args: unknown[]) {
    const created = await deploy("test/" + path, types, ...args);
    await provider.send("anvil_setCode", [at, await provider.getCode(await created.getAddress())]);
  }
  const usdc = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const weth = "0x4200000000000000000000000000000000000006";
  const manager = "0x498581fF718922c3f8e6A244956aF099B2652b2b";
  const hook = "0x5E320eA6278107968C119942E57d876c5F922AcC";
  const reviewed = "0xb429d62f8f3bFFb98CdB9569533eA23bF0Ba28CC";
  const v3 = "0x33128a8fC17869897dcE68Ed026d694621f6FDfD";
  const router = "0x2626664c2603336E57B271c5C0b26F421741e481";
  const native = "0x572e88D3cD7f23E4241EB6ceDD96667271bF09A0";
  await install(usdc, "ExecutionFixtures.sol/ExecutionTestToken", "string,uint8", "USDC", 6);
  await install(weth, "ExecutionFixtures.sol/ExecutionTestToken", "string,uint8", "WETH", 18);
  await install(v3, "TypedExecutionMocks.sol/TypedTestV3Factory");
  await install(router, "TypedExecutionMocks.sol/TypedTestV3Router", "address,address", v3, weth);
  await install(manager, "LocalClankerRouteMocks.sol/RoutePoolState");
  await install(reviewed, "ClankerMocks.sol/ClankerManagerMock");
  await install(native, "LocalClankerRouteMocks.sol/RouteV5Registry", "address,address", manager, hook);
  await install(hook, "ClankerMocks.sol/ClankerHookMock", "address,address", manager, ZeroAddress);
  const mock = new Contract(hook, ["function wire(address,address)"], account);
  await (await mock.wire(native, ZeroAddress)).wait();
  const market = await deploy(
    "execution/FusionExecutor.sol/FusionExecutor",
    "address,address[],address,address,address",
    manager,
    [hook, reviewed],
    v3,
    router,
    weth,
  );
  const routes = await deploy(
    "vault/LocalClankerVaultExecution.sol/LocalClankerVaultExecution",
    "address,address,address,address,address",
    usdc,
    ZeroAddress,
    market.target,
    native,
    (await provider.getSigner(16)).address,
  );
  const factory = await deploy(
    "vault/LocalClankerVaultFactory.sol/LocalClankerVaultFactory",
    "address,address,address",
    usdc,
    routes.target,
    account.address,
  );
  const implementation = addressSchema.parse(
    await new Contract(factory.target, ["function implementation() view returns (address)"], provider).implementation(),
  );
  const preview = await deploy("test/LocalVaultPreview.sol/LocalVaultPreview", "address", factory.target);
  const receipt = await factory.deploymentTransaction()?.wait();
  assert.ok(receipt && receipt.status === 1);
  const executor = await routes.deploymentTransaction()?.wait();
  assert.ok(executor && executor.status === 1);
  return {
    schemaVersion: 1,
    issuanceModel: "clanker-vault",
    executionVersion: 5,
    chainId: 31337,
    deploymentBlock: receipt.blockNumber,
    settlementToken: usdc,
    routePolicyVersion: 2,
    preview: await preview.getAddress(),
    contracts: { factory: await factory.getAddress(), implementation, executor: await routes.getAddress() },
    receipts: [
      {
        address: await factory.getAddress(),
        hash: receipt.hash,
        blockHash: receipt.blockHash,
        blockNumber: receipt.blockNumber,
      },
      {
        address: await routes.getAddress(),
        hash: executor.hash,
        blockHash: executor.blockHash,
        blockNumber: executor.blockNumber,
      },
    ],
  };
}
