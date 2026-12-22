import { spawn } from "node:child_process";
import { appendFile, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { err, ok, type Result } from "../../packages/catalog-contracts/src/result.js";
import { FUSION_PROJECT_ID, FUSION_TEAM_ID, isRecord, readBindings, STAGING_ALIAS, validateCandidate,
  validateCurrentStaging, validateProject, VercelReader, vercelOrigin,
  type Candidate, type CheckError, type VercelBindings } from "./vercel-api.mjs";
import { deploymentReference, githubReleaseContext, rollbackAction, stagingEnvironment,
  validateFunctionRuntime, validatePreviewDomains, validatePreviewEnvironment } from "./vercel-deployment-policy.mjs";

type DeployError = { code: string; stage?: string; exitCode?: number; rollbackCode?: string };
type Output = { stdout: string; stderr: string };
let cancellationRequested = false;
let stopActive: (() => void) | undefined;
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => {
  cancellationRequested = true;
  stopActive?.();
});

/** Only these non-secret host settings are inherited by provider/build subprocesses. */
function cliEnvironment(bindings: VercelBindings, runtime: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { CI: "1", VERCEL_TELEMETRY_DISABLED: "1", NEXT_TELEMETRY_DISABLED: "1",
    VERCEL_TOKEN: bindings.token, VERCEL_ORG_ID: bindings.orgId, VERCEL_PROJECT_ID: bindings.projectId, ...runtime };
  for (const name of ["PATH", "HOME", "TMPDIR", "TMP", "TEMP", "RUNNER_TEMP", "GITHUB_ACTIONS", "GITHUB_REPOSITORY", "GITHUB_SHA", "GITHUB_REF"])
    if (process.env[name] !== undefined) env[name] = process.env[name];
  return env;
}

async function command(
  program: string, args: string[], env: NodeJS.ProcessEnv, stage: string,
  options: { cleanup?: boolean; passthrough?: boolean; timeout?: number } = {},
): Promise<Result<Output, DeployError>> {
  if (cancellationRequested && !options.cleanup) return err({ code: "VERCEL_DEPLOY_CANCELLED", stage });
  console.log(JSON.stringify({ check: "vercel-deploy", stage, status: "running" }));
  return new Promise(resolve => {
    const child = spawn(program, args, { env, detached: true,
      stdio: options.passthrough ? ["ignore", "inherit", "inherit"] : ["ignore", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let size = 0;
    let failure: string | undefined;
    let settled = false;
    let forceStop: ReturnType<typeof setTimeout> | undefined;
    const terminateGroup = (signal: "SIGTERM" | "SIGKILL") => {
      if (child.pid === undefined) return;
      try { process.kill(-child.pid, signal); }
      catch (cause: unknown) {
        if (!isRecord(cause) || cause.code !== "ESRCH") failure = "VERCEL_PROCESS_GROUP_STOP_FAILED";
      }
    };
    const stop = (code: string) => {
      if (settled || failure !== undefined) return;
      failure = code;
      terminateGroup("SIGTERM");
      forceStop = setTimeout(() => terminateGroup("SIGKILL"), 1_000);
    };
    const cancel = () => stop("VERCEL_DEPLOY_CANCELLED");
    // Cleanup may start after the initial cancellation, but any later signal must
    // still stop its process group (not leave a detached alias command running).
    stopActive = cancel;
    const deadline = setTimeout(() => stop("VERCEL_COMMAND_TIMEOUT"), options.timeout ?? 25 * 60_000);
    const finish = (result: Result<Output, DeployError>) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (forceStop !== undefined) clearTimeout(forceStop);
      if (stopActive === cancel) stopActive = undefined;
      resolve(result);
    };
    const capture = (destination: Buffer[], chunk: Buffer) => {
      size += chunk.length;
      if (size > 16 * 1024 * 1024) stop("VERCEL_COMMAND_OUTPUT_LIMIT");
      else destination.push(chunk);
    };
    child.stdout?.on("data", (chunk: Buffer) => capture(stdout, chunk));
    child.stderr?.on("data", (chunk: Buffer) => capture(stderr, chunk));
    child.once("error", () => finish(err({ code: "VERCEL_COMMAND_START_FAILED", stage })));
    child.once("close", code => {
      // Ensure descendants cannot complete a delayed alias assignment after rollback begins.
      terminateGroup("SIGKILL");
      finish(code === 0 && failure === undefined
        ? ok({ stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") })
        : err({ code: failure ?? "VERCEL_COMMAND_FAILED", stage, ...(code !== null ? { exitCode: code } : {}) }));
    });
  });
}

async function smoke(mode: "candidate-http" | "release-alias", candidate: Candidate, bindings: VercelBindings): Promise<Result<void, DeployError>> {
  const env = cliEnvironment(bindings);
  if (process.env.VERCEL_AUTOMATION_BYPASS_SECRET !== undefined)
    env.VERCEL_AUTOMATION_BYPASS_SECRET = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
  // This helper emits only sanitized diagnostics; provider CLI output is never inherited.
  const result = await command(process.execPath,
    ["--import", "./scripts/register.mjs", "scripts/ci/vercel-staging-smoke.mts", mode, candidate.id, candidate.sha],
    env, mode, { passthrough: true, timeout: 10 * 60_000 });
  return result.kind === "error" ? result : ok(undefined);
}

async function readJson(path: string): Promise<Result<unknown, DeployError>> {
  try { const value: unknown = JSON.parse(await readFile(path, "utf8")); return ok(value); }
  catch { return err({ code: "VERCEL_LOCAL_CONFIG_UNREADABLE" }); }
}

async function checkArtifact(): Promise<Result<void, DeployError>> {
  let functions = 0;
  const inspect = async (directory: string): Promise<Result<void, DeployError>> => {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const result = await inspect(join(directory, entry.name));
        if (result.kind === "error") return result;
      } else if (entry.name === ".vc-config.json") {
        if (!entry.isFile()) return err({ code: "VERCEL_FUNCTION_CONFIG_NOT_REGULAR" });
        const config = await readJson(join(directory, entry.name));
        if (config.kind === "error") return config;
        const runtime = validateFunctionRuntime(config.value);
        if (runtime.kind === "error") return runtime;
        functions += 1;
      }
    }
    return ok(undefined);
  };
  try {
    const result = await inspect(".vercel/output/functions");
    if (result.kind === "error") return result;
    if (functions === 0) return err({ code: "VERCEL_FUNCTIONS_MISSING" });
    console.log(JSON.stringify({ check: "vercel-functions", runtime: "nodejs22.x", functions, status: "passed" }));
    return ok(undefined);
  } catch { return err({ code: "VERCEL_BUILD_OUTPUT_UNREADABLE" }); }
}

async function previousOrigin(reader: VercelReader, bindings: VercelBindings, id: string): Promise<Result<string, CheckError>> {
  const response = await reader.deployment(id);
  if (response.kind === "error") return response;
  const owned = validateCurrentStaging(response.value, bindings, id);
  if (owned.kind === "error") return owned;
  return isRecord(response.value) ? vercelOrigin(response.value.url) : err({ code: "VERCEL_DEPLOYMENT_RESPONSE_INVALID" });
}

async function rollback(
  reader: VercelReader, bindings: VercelBindings, candidate: Candidate, previous: string,
): Promise<Result<void, DeployError>> {
  const alias = await reader.stagingAlias();
  if (alias.kind === "error") return alias;
  const action = rollbackAction(alias.value.deploymentId, candidate.id, previous);
  if (action.kind === "error") return action;
  if (action.value === "already-previous") {
    console.log(JSON.stringify({ check: "vercel-rollback", status: "already-previous" }));
    return ok(undefined);
  }
  const origin = await previousOrigin(reader, bindings, previous);
  if (origin.kind === "error") return origin;
  const restored = await command("vercel", ["alias", "set", origin.value, STAGING_ALIAS, "--scope", bindings.orgId],
    cliEnvironment(bindings), "alias-rollback", { cleanup: true, timeout: 60_000 });
  if (restored.kind === "error") return restored;
  const after = await reader.stagingAlias();
  if (after.kind === "error") return after;
  if (after.value.deploymentId !== previous) return err({ code: "VERCEL_ALIAS_ROLLBACK_NOT_CONFIRMED" });
  console.log(JSON.stringify({ check: "vercel-rollback", status: "restored", deploymentId: previous }));
  return ok(undefined);
}

async function activate(
  reader: VercelReader, bindings: VercelBindings, candidate: Candidate, previous: string,
): Promise<Result<void, DeployError>> {
  const prior = await previousOrigin(reader, bindings, previous);
  if (prior.kind === "error") return prior;
  const before = await reader.stagingAlias();
  if (before.kind === "error") return before;
  if (before.value.deploymentId !== previous || previous === candidate.id) return err({ code: "STAGING_ALIAS_CHANGED" });
  const ready = await smoke("candidate-http", candidate, bindings);
  if (ready.kind === "error") return ready;
  const immediatelyBefore = await reader.stagingAlias();
  if (immediatelyBefore.kind === "error") return immediatelyBefore;
  if (immediatelyBefore.value.deploymentId !== previous) return err({ code: "STAGING_ALIAS_CHANGED" });
  let verified: Result<void, DeployError>;
  try {
    const assigned = await command("vercel", ["alias", "set", candidate.url, STAGING_ALIAS, "--scope", bindings.orgId],
      cliEnvironment(bindings), "alias-activate", { timeout: 60_000 });
    verified = assigned.kind === "error" ? assigned : await smoke("release-alias", candidate, bindings);
    if (cancellationRequested) verified = err({ code: "VERCEL_DEPLOY_CANCELLED", stage: "alias-activate" });
  } catch {
    verified = err({ code: "VERCEL_ACTIVATION_FAILED", stage: "alias-activate" });
  }
  if (verified.kind === "error") {
    if (cancellationRequested && process.env.FUSION_COORDINATED_RECOVERY === "1") {
      // The outer AWS transaction journal and always-run recovery own cancellation.
      // Starting a detached rollback here would race the coordinator's kill grace.
      console.log(JSON.stringify({ check: "vercel-rollback", status: "delegated-to-coordinator" }));
      return verified;
    }
    const restored = await rollback(reader, bindings, candidate, previous);
    return restored.kind === "error" ? err({ ...verified.error, rollbackCode: restored.error.code }) : verified;
  }
  console.log(JSON.stringify({ check: "vercel-activate", deploymentId: candidate.id, sourceSha: candidate.sha, status: "passed" }));
  return ok(undefined);
}

async function buildCandidate(reader: VercelReader, bindings: VercelBindings, sha: string): Promise<Result<void, DeployError>> {
  const runtime = stagingEnvironment(process.env.FUSION_BACKEND_ORIGIN, process.env.FUSION_WALLET_RPC_ORIGIN);
  if (runtime.kind === "error") return runtime;
  const idle = await reader.assertNoPendingDeployments();
  if (idle.kind === "error") return idle;
  const before = await reader.stagingAlias();
  if (before.kind === "error") return before;
  const prior = await previousOrigin(reader, bindings, before.value.deploymentId);
  if (prior.kind === "error") return prior;
  const sourceConfig = await readJson("frontend/vercel.json");
  if (sourceConfig.kind === "error") return sourceConfig;
  if (!isRecord(sourceConfig.value) || !isRecord(sourceConfig.value.git) || sourceConfig.value.git.deploymentEnabled !== false)
    return err({ code: "VERCEL_GIT_DEPLOYMENTS_MUST_BE_DISABLED" });
  const packageJson = await readJson("frontend/package.json");
  if (packageJson.kind === "error") return packageJson;
  if (!isRecord(packageJson.value) || !isRecord(packageJson.value.engines) || packageJson.value.engines.node !== "22.x")
    return err({ code: "FRONTEND_NODE_22_PIN_REQUIRED" });
  const pulled = await command("vercel", ["pull", "--yes", "--environment=preview", "--scope", bindings.orgId], cliEnvironment(bindings), "settings-pull");
  if (pulled.kind === "error") return pulled;
  try {
    const cached = await readJson(".vercel/project.json");
    if (cached.kind === "error") return cached;
    if (!isRecord(cached.value) || cached.value.projectId !== bindings.projectId || cached.value.orgId !== bindings.orgId
      || !isRecord(cached.value.settings) || cached.value.settings.rootDirectory !== "frontend")
      return err({ code: "VERCEL_LOCAL_PROJECT_IDENTITY_MISMATCH" });
    // These cached build settings affect only this GH prebuild, never the remote project's settings.
    await writeFile(".vercel/project.json", JSON.stringify({ ...cached.value, settings: { ...cached.value.settings,
      framework: "nextjs", nodeVersion: "22.x", sourceFilesOutsideRootDirectory: true,
      installCommand: "npm ci", buildCommand: "npm run build", outputDirectory: null,
    } }) + "\n", { mode: 0o600 });
    await writeFile(".vercel/.env.preview.local", Object.entries(runtime.value).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join("\n") + "\n", { mode: 0o600 });
    const built = await command("vercel", ["build", "--yes", "--environment=preview"], cliEnvironment(bindings, runtime.value), "frontend-build");
    if (built.kind === "error") return built;
    const artifact = await checkArtifact();
    if (artifact.kind === "error") return artifact;
    const domains = await reader.previewDomains();
    if (domains.kind === "error") return domains;
    const manualAlias = validatePreviewDomains(domains.value);
    if (manualAlias.kind === "error") return manualAlias;
    const args = ["deploy", "--prebuilt", "--environment=preview", "--yes", "--scope", bindings.orgId,
      "--meta", `fusionCommitSha=${sha}`, "--meta", "fusionEnvironment=STAGING"];
    for (const [key, value] of Object.entries(runtime.value)) args.push("--env", `${key}=${value}`);
    const deployed = await command("vercel", args, cliEnvironment(bindings), "candidate-upload");
    if (deployed.kind === "error") return deployed;
    const reference = deploymentReference(deployed.value.stdout);
    if (reference.kind === "error") return reference;
    const response = await reader.deployment(reference.value);
    if (response.kind === "error") return response;
    const candidate = validateCandidate(response.value, bindings, sha, "STAGING");
    if (candidate.kind === "error") return candidate;
    const after = await reader.stagingAlias();
    if (after.kind === "error") return after;
    if (after.value.deploymentId !== before.value.deploymentId || candidate.value.id === before.value.deploymentId)
      return err({ code: "STAGING_ALIAS_CHANGED_DURING_BUILD" });
    const output = { candidate_id: candidate.value.id, candidate_url: candidate.value.url,
      previous_id: before.value.deploymentId, source_sha: sha };
    if (!process.env.GITHUB_OUTPUT) return err({ code: "GITHUB_OUTPUT_REQUIRED" });
    await appendFile(process.env.GITHUB_OUTPUT, Object.entries(output).map(([key, value]) => `${key}=${value}\n`).join(""));
    console.log(JSON.stringify({ check: "vercel-candidate", ...output, vercelTarget: "preview", status: "ready-for-authorization" }));
    return ok(undefined);
  } catch { return err({ code: "VERCEL_CANDIDATE_IO_FAILED" }); }
  finally {
    try { await rm(".vercel/.env.preview.local", { force: true }); }
    catch { console.error(JSON.stringify({ check: "vercel-deploy", code: "VERCEL_TEMP_ENV_CLEANUP_FAILED" })); }
  }
}

async function main(): Promise<Result<void, DeployError>> {
  const [operation, first, shaArgument, previous, ...extra] = process.argv.slice(2);
  if (!first || extra.length || (operation === "candidate" ? shaArgument !== undefined
    : !["activate", "rollback"].includes(operation ?? "") || !shaArgument || !previous))
    return err({ code: "VERCEL_DEPLOY_ARGUMENTS_INVALID" });
  const sha = operation === "candidate" ? first : shaArgument;
  if (!sha) return err({ code: "VERCEL_DEPLOY_ARGUMENTS_INVALID" });
  const context = githubReleaseContext(process.env, sha);
  if (context.kind === "error") return context;
  const bindings = readBindings(process.env);
  if (bindings.kind === "error") return bindings;
  if (bindings.value.projectId !== FUSION_PROJECT_ID || bindings.value.orgId !== FUSION_TEAM_ID)
    return err({ code: "VERCEL_STAGING_IDENTITY_MISMATCH" });
  const head = await command("git", ["rev-parse", "HEAD"], cliEnvironment(bindings.value), "checkout-identity");
  if (head.kind === "error") return head;
  if (head.value.stdout.trim() !== sha) return err({ code: "VERCEL_CHECKOUT_COMMIT_MISMATCH" });
  const reader = new VercelReader(bindings.value);
  const project = await reader.project();
  if (project.kind === "error") return project;
  const identity = validateProject(project.value, bindings.value);
  if (identity.kind === "error") return identity;
  if (operation === "candidate") {
    const environment = validatePreviewEnvironment(project.value);
    return environment.kind === "error" ? environment : buildCandidate(reader, bindings.value, sha);
  }
  if (!previous || !/^dpl_[A-Za-z0-9]+$/.test(previous)) return err({ code: "PREVIOUS_STAGING_DEPLOYMENT_REQUIRED" });
  const response = await reader.deployment(first);
  if (response.kind === "error") return response;
  const candidate = validateCandidate(response.value, bindings.value, sha, "STAGING");
  if (candidate.kind === "error") return candidate;
  return operation === "activate" ? activate(reader, bindings.value, candidate.value, previous)
    : rollback(reader, bindings.value, candidate.value, previous);
}

void main().then(result => {
  if (result.kind === "error") { console.error(JSON.stringify({ check: "vercel-deploy", ...result.error })); process.exitCode = 1; }
}).catch(() => {
  console.error(JSON.stringify({ check: "vercel-deploy", code: "UNEXPECTED_FAILURE" })); process.exitCode = 1;
});
