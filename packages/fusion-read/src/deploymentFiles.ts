import { readFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { parseIndexDeployment } from "./indexDeployment";

export type DeploymentFileError = {
  code: "DEPLOYMENT_INVALID" | "DEPLOYMENT_UNAVAILABLE" | "DEPLOYMENT_CONFLICT";
  message: string;
};

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** Node-only file selection for both services. A standalone index is complete.
 * For native files, compare the runtime fields of both indexes after validation
 * and checksum normalization. Keep the original input for each service's decoder. */
export async function readDeploymentFiles(
  explicit: string | undefined,
  defaultDirectory: string,
): Promise<Result<object, DeploymentFileError>> {
  if (explicit !== undefined && !path.isAbsolute(explicit)) {
    return err({ code: "DEPLOYMENT_INVALID", message: "FUSION_DEPLOYMENT_FILE must be absolute." });
  }
  const file = explicit ?? path.join(defaultDirectory, "deployment.json");
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if (explicit) return err({ code: "DEPLOYMENT_UNAVAILABLE", message: "Configured deployment file is unavailable." });
    if (!missing(error)) return err({ code: "DEPLOYMENT_UNAVAILABLE", message: "Deployment configuration is unreadable." });
    try {
      raw = await readFile(path.join(defaultDirectory, "deployments.json"), "utf8");
    } catch {
      return err({ code: "DEPLOYMENT_UNAVAILABLE", message: "Deployment is not configured. Import a confirmed deployment." });
    }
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
  try {
    sibling = JSON.parse(await readFile(path.join(path.dirname(file), "index-deployment.json"), "utf8"));
  } catch (error) {
    if (!missing(error)) return err({ code: "DEPLOYMENT_INVALID", message: "Cannot read a valid index-deployment.json." });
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
