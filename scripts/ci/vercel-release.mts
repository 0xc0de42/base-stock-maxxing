import { appendFile, readFile } from "node:fs/promises";
import { err, ok, type Result } from "../../packages/catalog-contracts/src/result.js";
import { isRecord, readBindings, STAGING_ALIAS, validateCandidate, validateProject, VercelReader, vercelOrigin,
  type CheckError, type ReleaseEnvironment } from "./vercel-api.mjs";

async function requireGitDeploymentsDisabled(): Promise<Result<void, CheckError>> {
  try {
    // Vercel's effective config is in its Root Directory, not the monorepo root.
    const value: unknown = JSON.parse(await readFile("frontend/vercel.json", "utf8"));
    if (!isRecord(value) || !isRecord(value.git) || value.git.deploymentEnabled !== false)
      return err({ code: "VERCEL_GIT_DEPLOYMENTS_MUST_BE_DISABLED" });
    return ok(undefined);
  } catch {
    return err({ code: "VERCEL_GIT_DEPLOYMENT_CONFIG_UNREADABLE" });
  }
}

async function main(): Promise<Result<void, CheckError>> {
  const [command, input, sha, rawEnvironment] = process.argv.slice(2);
  if (command !== "preflight" && command !== "candidate" && command !== "alias-verify")
    return err({ code: "VERCEL_RELEASE_COMMAND_INVALID" });
  const bindings = readBindings(process.env);
  if (bindings.kind === "error") return bindings;
  const reader = new VercelReader(bindings.value);
  const project = await reader.project();
  if (project.kind === "error") return project;
  const safeProject = validateProject(project.value, bindings.value);
  if (safeProject.kind === "error") return safeProject;
  const gitDisabled = await requireGitDeploymentsDisabled();
  if (gitDisabled.kind === "error") return gitDisabled;
  const idle = await reader.assertNoPendingDeployments();
  if (idle.kind === "error") return idle;
  const current = await reader.stagingAlias();
  if (current.kind === "error") return current;
  if (command === "preflight") {
    // Only this explicit allowlist is safe to print; never print `project.value`.
    console.log(JSON.stringify({ project: safeProject.value, alias: current.value, gitDeploymentsDisabled: true, pendingDeployments: 0 }));
    if (process.env.GITHUB_OUTPUT) {
      try {
        await appendFile(process.env.GITHUB_OUTPUT, `previous_deployment_id=${current.value.deploymentId}\n`);
      } catch {
        return err({ code: "GITHUB_OUTPUT_WRITE_FAILED" });
      }
    }
    return ok(undefined);
  }
  if (command === "alias-verify") {
    if (!input || !/^dpl_[A-Za-z0-9]+$/.test(input) || current.value.deploymentId !== input)
      return err({ code: "STAGING_ALIAS_CHANGED" });
    console.log(JSON.stringify({ check: "staging-alias", ...current.value, status: "passed" }));
    return ok(undefined);
  }
  if (!input || !sha || (rawEnvironment !== "STAGING" && rawEnvironment !== "PREVIEW"))
    return err({ code: "VERCEL_CANDIDATE_ARGUMENTS_INVALID" });
  const environment: ReleaseEnvironment = rawEnvironment;
  if (environment === "STAGING") {
    const previous = process.env.FUSION_PREVIOUS_DEPLOYMENT_ID;
    if (!previous || !/^dpl_[A-Za-z0-9]+$/.test(previous)) return err({ code: "PREVIOUS_STAGING_DEPLOYMENT_REQUIRED" });
    if (current.value.deploymentId !== previous) return err({ code: "STAGING_ALIAS_CHANGED" });
  }
  const deployment = await reader.deployment(input);
  if (deployment.kind === "error") return deployment;
  const candidate = validateCandidate(deployment.value, bindings.value, sha, environment);
  if (candidate.kind === "error") return candidate;
  if (!input.startsWith("dpl_")) {
    const requested = vercelOrigin(input);
    if (requested.kind === "error") return requested;
    if (requested.value !== candidate.value.url) return err({ code: "CANDIDATE_URL_IS_MOVING_ALIAS" });
  }
  if (isRecord(deployment.value) && (deployment.value.readySubstate === "PROMOTED"
    || (Array.isArray(deployment.value.alias) && deployment.value.alias.includes(STAGING_ALIAS))))
    return err({ code: "CANDIDATE_ALREADY_PROMOTED" });
  console.log(JSON.stringify(candidate.value));
  if (process.env.GITHUB_OUTPUT) {
    try {
      await appendFile(process.env.GITHUB_OUTPUT,
        `deployment_id=${candidate.value.id}\ndeployment_url=${candidate.value.url}\ncommit_sha=${candidate.value.sha}\n`);
    } catch {
      return err({ code: "GITHUB_OUTPUT_WRITE_FAILED" });
    }
  }
  return ok(undefined);
}

void main().then(result => {
  if (result.kind === "error") {
    console.error(JSON.stringify({ check: "vercel-release", ...result.error }));
    process.exitCode = 1;
  }
}).catch(() => {
  console.error(JSON.stringify({ check: "vercel-release", code: "UNEXPECTED_FAILURE" }));
  process.exitCode = 1;
});
