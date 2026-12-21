import { createHash } from "node:crypto";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { parseBasePin, type BasePin } from "./baseFork";
import { parseIndexDeployment, type IndexDeployment } from "./indexDeployment";

export interface PublicRuntime {
  version: 1;
  generation: string;
  pin: BasePin;
  manifest: IndexDeployment;
}

/** Project the already verified indexed file onto the public contract, dropping fixture data. */
export function publicRuntime(pin: BasePin, raw: unknown): Result<PublicRuntime, "INVALID_DEPLOYMENT"> {
  let manifest: IndexDeployment;
  try {
    manifest = parseIndexDeployment(raw);
  } catch {
    return err("INVALID_DEPLOYMENT");
  }
  if (manifest.chainId !== 31337 || manifest.deploymentBlock <= pin.blockNumber)
    return err("INVALID_DEPLOYMENT");
  const generation = createHash("sha256")
    .update(JSON.stringify([pin, manifest]))
    .digest("hex");
  return ok({ version: 1, generation, pin, manifest });
}

export function decodeRuntime(input: unknown): Result<PublicRuntime, "INVALID_RUNTIME"> {
  if (
    !input ||
    typeof input !== "object" ||
    !("version" in input) ||
    input.version !== 1 ||
    !("pin" in input) ||
    !("manifest" in input) ||
    !("generation" in input)
  )
    return err("INVALID_RUNTIME");
  const pin = parseBasePin(input.pin);
  if (pin.kind === "error") return err("INVALID_RUNTIME");
  const parsed = publicRuntime(pin.value, input.manifest);
  return parsed.kind === "ok" && parsed.value.generation === input.generation
    ? parsed
    : err("INVALID_RUNTIME");
}
