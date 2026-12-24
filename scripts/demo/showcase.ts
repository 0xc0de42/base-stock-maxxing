import { Contract, type JsonRpcProvider } from "ethers";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import stocks from "../../backend/src/catalog/cstockPools.json";
import { ROUTE_TUPLE } from "../../packages/fusion-read/src/indexAbi";
import { demoPortfolio } from "../../frontend/src/fusion/live/demoPopulation";
import { asAddress } from "../../frontend/src/fusion/live/units";
import type { Address } from "../../frontend/src/fusion/live/types";
import { originalStocks } from "./original-stocks";

// Task 2's AX1 direct USDC route. The executor rechecks provenance and both
// directions against the actual pinned fork before accepting the registration.
export const ax1 = {
  token: "0x0947FB7076BFa307796F8fd533055f6016C6cccC",
  issuer: "0x572e88D3cD7f23E4241EB6ceDD96667271bF09A0",
  hook: "0x5E320eA6278107968C119942E57d876c5F922AcC",
  digest: "0x54ca88486e9b413a0d4749a6aa3856ccda7a2cea8768b15e6a042504df670f5f",
} as const;

export async function ensureAx1(provider: JsonRpcProvider, executor: string, fresh: boolean):
  Promise<Result<string, "AX1_UNAVAILABLE" | "AX1_ROUTE_MISMATCH">> {
  try {
    const signer = await provider.getSigner(16);
    const registry = new Contract(executor, [
      "function verifier() view returns(address)",
      "function routeDigest(address) view returns(bytes32)",
      `function registerRoute(address,address,${ROUTE_TUPLE},uint256,uint256)`,
    ], signer);
    if (fresh) {
      const pending = await provider.getBlock("pending");
      if (!pending || await registry.verifier() !== signer.address)
        return err("AX1_UNAVAILABLE");
      const route = [0, [[ax1.token, stocks.usdc, 0, 200, ax1.hook]], [], []];
      const tx = await registry.registerRoute(ax1.token, ax1.issuer, route, 0, pending.timestamp + 300);
      if ((await tx.wait())?.status !== 1) return err("AX1_UNAVAILABLE");
      console.log("AX1 registration", tx.hash);
    }
    return await registry.routeDigest(ax1.token) === ax1.digest ? ok(ax1.digest) : err("AX1_ROUTE_MISMATCH");
  } catch (cause) {
    console.error("AX1 registration check failed", cause instanceof Error ? cause.name : "RPC failure");
    return err("AX1_UNAVAILABLE");
  }
}

export const showcase = {
  version: "indexed-showcase-v2",
  ax1,
  baskets: [
    { name: "Chipmakers", picks: [["NVDAc", "60"], ["AMDc", "40"]] },
    { name: "Base and Big Tech", picks: [["AAPLc", "70"], ["AX1", "30"]] },
    { name: "Tech Basket of Baskets", picks: [["D0001", "50"], ["D0002", "50"]] },
  ],
} as const;
export const recovery = "Journal does not match this fork/scenario. Keep the checkpoint and use its matching revision or run FORK_MODE=fresh npm run demo:preset to archive it and seed a new fork.";

export function indexedSlot(index: number, history: number, children?: ReadonlyMap<string, Address>) {
  const slot = demoPortfolio(index, history, "");
  const basket = showcase.baskets[index];
  if (children && basket) {
    slot.form.name = basket.name;
    slot.form.picks = basket.picks.map(([symbol, weight]) => {
      const address = symbol === "AX1" ? ax1.token : children.get(symbol) ??
        originalStocks.find(pool => pool.symbol === symbol)?.address;
      if (!address) throw new Error(`${basket.name} blocked: missing confirmed ${symbol}.`);
      return { asset: asAddress(address), weight };
    });
  } else {
    slot.form.picks = slot.form.picks.map((pick, offset) => ({
      ...pick, asset: asAddress(originalStocks[(index + offset) % originalStocks.length].address),
    }));
  }
  return slot;
}
