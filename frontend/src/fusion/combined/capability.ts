import type { CombinedPort, LaunchCapability } from "./types";

interface CapabilitySource {
  combined?: CombinedPort;
}

/** The only place a runtime's launch flow is decided. The combined flow requires an explicit port;
 * it is never inferred from the deposit or native clients, and those never stand in for it. */
export function launchCapability(runtime: CapabilitySource): LaunchCapability {
  if (runtime.combined) return { kind: "combined", port: runtime.combined };
  return { kind: "deposit" };
}
