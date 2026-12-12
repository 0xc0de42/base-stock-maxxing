import { readFileSync } from "node:fs";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import defaults from "../../../contracts/config/base-fork.json";

export type BasePin = { chainId: 8453; blockNumber: number; blockHash: string };

export function parseBasePin(input: unknown): Result<BasePin, "INVALID_BASE_PIN"> {
  if (!input || typeof input !== "object" || !("chainId" in input) || input.chainId !== 8453 ||
      !("blockNumber" in input) || typeof input.blockNumber !== "number" ||
      !Number.isSafeInteger(input.blockNumber) || input.blockNumber <= 0 ||
      !("blockHash" in input) || typeof input.blockHash !== "string" ||
      !/^0x[0-9a-f]{64}$/.test(input.blockHash) || BigInt(input.blockHash) === 0n) return err("INVALID_BASE_PIN");
  return ok({ chainId: 8453, blockNumber: input.blockNumber, blockHash: input.blockHash });
}

/** Server processes share the pin in the chain volume. Never override contract
 * addresses or the execution chain ID with values from a runtime file. */
export function baseFork(file = process.env.FUSION_BASE_FORK_FILE): typeof defaults {
  if (file === undefined) return defaults;
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(file, "utf8")); }
  catch { throw new Error("Base fork pin unavailable. Start the indexed preset before opening the deployment."); }
  const pin = parseBasePin(raw);
  if (pin.kind === "error") throw new Error("Invalid Base fork pin.");
  const { blockNumber, blockHash } = pin.value;
  return { ...defaults, blockNumber, blockHash };
}
