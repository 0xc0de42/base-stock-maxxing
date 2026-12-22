import { readFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { parseIndexDeployment } from "./indexDeployment";

export type DeploymentFileError = {
  code: "DEPLOYMENT_INVALID" | "DEPLOYMENT_UNAVAILABLE" | "DEPLOYMENT_CONFLICT";
  message: string;
};

/** Node-only file selection for both services. A standalone index is complete.
 * For native files, compare the runtime fields of both indexes after validation
 * and checksum normalization. Keep the original input for each service's decoder. */
export async function readDeploymentFiles(
  explicit: string | undefined,
  companion: string | undefined,
): Promise<Result<object, DeploymentFileError>> {
  if (!explicit || !path.isAbsolute(explicit) || (companion !== undefined && !path.isAbsolute(companion))) {
    return err({code:"DEPLOYMENT_INVALID",message:"Deployment file paths must be absolute."});
  }
  let raw: string;
  try {
    raw = await readFile(explicit,"utf8");
  } catch {
    return err({code:"DEPLOYMENT_UNAVAILABLE",message:"Configured deployment file is unavailable."});
  }
  let active: unknown;
  try {
    active = JSON.parse(raw);
  } catch {
    return err({ code: "DEPLOYMENT_INVALID", message: "Invalid deployment JSON." });
  }
  if (!active || typeof active !== "object" || Array.isArray(active)) {
    return err({ code: "DEPLOYMENT_INVALID", message: "Invalid deployment configuration." });
  }
  if ("issuanceModel" in active) return ok(active);

  let sibling: unknown;
  if (companion !== undefined) {
    try {
      sibling = JSON.parse(await readFile(companion,"utf8"));
    } catch {
      return err({code:"DEPLOYMENT_INVALID",message:"Cannot read a valid index-deployment.json."});
    }
  }
  try {
    const embedded = "indexDeployment" in active ? parseIndexDeployment(active.indexDeployment) : undefined;
    if (sibling === undefined) return ok(active);
    const index = parseIndexDeployment(sibling);
    if (embedded && !isDeepStrictEqual(embedded, index)) {
      return err({ code: "DEPLOYMENT_CONFLICT", message: "Embedded indexDeployment conflicts with index-deployment.json. Remove one or make them match." });
    }
    return ok(embedded ? active : { ...active, indexDeployment: sibling });
  } catch {
    return err({ code: "DEPLOYMENT_INVALID", message: "Invalid index deployment configuration." });
  }
}
