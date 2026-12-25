import {
  Interface,
  JsonRpcProvider,
  keccak256,
  Network,
  toQuantity,
  ZeroAddress,
  type JsonRpcPayload,
  type JsonRpcResult,
} from "ethers";
import { STRATEGY_FACTORY_ABI, INDEX_ERC20_ABI } from "../index/abi";
import { vaultGross } from "../index/feePolicy";
import { hashValue, sameAddress } from "../live/units";
import type { IndexDeployment } from "../index/types";
import { WAD, type PreviewMarket } from "./market";

const erc20 = new Interface(INDEX_ERC20_ABI);
const factory = new Interface(STRATEGY_FACTORY_ABI);
const simulation = new Interface([
  "function simulate(bytes creation) returns(address target,bytes32 creationHash,uint256 spent,uint256 shares,uint256 deposited,uint256 received)",
]);
const BLOOM = "0x" + "0".repeat(512);

/** Answers the few chain reads the app makes outside its trading client. It never opens a connection:
 * a method without an answer here is an error. */
export class PreviewProvider extends JsonRpcProvider {
  constructor(
    private readonly market: PreviewMarket,
    private readonly manifest: IndexDeployment,
  ) {
    super("https://preview.invalid", new Network("preview", manifest.chainId), {
      staticNetwork: true,
      batchMaxCount: 1,
      cacheTimeout: -1,
    });
  }

  override async _send(payload: JsonRpcPayload | JsonRpcPayload[]): Promise<JsonRpcResult[]> {
    return [payload]
      .flat()
      .map(({ id, method, params }) => ({ id, result: this.answer(method, Array.isArray(params) ? params : []) }));
  }

  private answer(method: string, params: unknown[]): unknown {
    switch (method) {
      case "eth_chainId":
        return toQuantity(this.manifest.chainId);
      case "eth_blockNumber":
        return toQuantity(this.market.block.number);
      case "eth_getBalance":
        return toQuantity(this.market.eth);
      case "eth_getTransactionReceipt":
        return null;
      case "eth_getBlockByNumber":
        return this.blockResult(params[0]);
      case "eth_call":
        return this.read(params[0]);
      default:
        throw new Error(`The preview does not answer ${method}.`);
    }
  }
  private blockResult(tag: unknown): unknown {
    const latest = this.market.block,
      number = typeof tag === "string" && tag.startsWith("0x") ? Number(tag) : latest.number;
    if (number > latest.number) return null;
    const { hash, timestamp } = this.market.blockAt(number);
    return {
      number: toQuantity(number),
      hash,
      parentHash: this.market.blockAt(number - 1).hash,
      timestamp: toQuantity(timestamp),
      nonce: "0x0000000000000000",
      difficulty: "0x0",
      gasLimit: "0x1c9c380",
      gasUsed: "0x0",
      miner: ZeroAddress,
      extraData: "0x",
      baseFeePerGas: "0x1",
      logsBloom: BLOOM,
      transactions: [],
    };
  }
  private read(request: unknown): string {
    if (
      !request ||
      typeof request !== "object" ||
      !("to" in request) ||
      !("data" in request) ||
      typeof request.to !== "string" ||
      typeof request.data !== "string"
    )
      throw new Error("Invalid preview call.");
    const { to, data } = request,
      { market, manifest } = this;
    if (manifest.executionVersion === 6 && sameAddress(to, manifest.preview)) return this.simulate(data);
    const [holder] = erc20.decodeFunctionData("balanceOf", data);
    const own = typeof holder === "string" && sameAddress(holder, market.account);
    return erc20.encodeFunctionResult("balanceOf", [
      !own ? 0n : sameAddress(to, manifest.settlementToken) ? market.usdc : market.shares(to),
    ]);
  }
  /** The basket check buys, deposits and sells once without keeping anything. */
  private simulate(data: string): string {
    const creation: string = simulation.decodeFunctionData("simulate", data)[0];
    const [config] = factory.decodeFunctionData("createPortfolio", creation);
    const assets: string[] = [...config.assets],
      amounts: bigint[] = [...config.amounts];
    const principal = assets.reduce((sum, asset, i) => sum + this.market.cost(asset, amounts[i] ?? 0n), 0n);
    const received = assets.reduce((sum, asset, i) => sum + this.market.proceeds(asset, amounts[i] ?? 0n), 0n);
    const spent = vaultGross(principal, config.fees.depositRate);
    return simulation.encodeFunctionResult("simulate", [
      this.manifest.contracts.factory,
      keccak256(creation),
      spent,
      (principal * WAD) / 1_000_000n,
      spent,
      received,
    ]);
  }
}
/** Only the shape matters: these addresses belong to no real contract. */
export const previewRouteHash = hashValue("fusion-preview-routes");
