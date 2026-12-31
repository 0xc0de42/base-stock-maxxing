/** /api/config supports both standalone index and combined native/index applications. */
export function demoIndexDeployment(config: Record<string, unknown>): unknown {
  const manifest = config.manifest;
  return (
    config.indexDeployment ??
    (manifest &&
    typeof manifest === "object" &&
    "issuanceModel" in manifest &&
    (manifest.issuanceModel === "deposit" ||
      (manifest.issuanceModel === "clanker-vault" &&
        "routePolicyVersion" in manifest &&
        (manifest.routePolicyVersion === 1 || manifest.routePolicyVersion === 2)))
      ? manifest
      : undefined)
  );
}
