import { Interface } from "ethers";

export const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11";
export const multicallAbi = new Interface(["function aggregate3((address,bool,bytes)[]) returns ((bool,bytes)[])"]);
