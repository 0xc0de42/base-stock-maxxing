import type { Backend } from "../core";
import type { CombinedPort, LaunchCapability } from "./types";

interface CapabilitySource {
  combined?: CombinedPort;
  indexClient?: unknown;
  backend: Pick<Backend, "mode">;
}

/** The only place a runtime's launch flow is decided. The combined flow requires an explicit port;
 * it is never inferred from the deposit or native clients, and those never stand in for it. */
export function launchCapability(runtime: CapabilitySource): LaunchCapability {
  if (runtime.combined) return { kind: "combined", port: runtime.combined };
  if (runtime.indexClient) return { kind: "legacy-deposit" };
  return runtime.backend.mode === "live" ? { kind: "legacy-native" } : { kind: "legacy-demo" };
}
