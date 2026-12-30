import { err, ok, type Result } from "@fusion/catalog-contracts";
import { parseBasePin } from "../../packages/fusion-read/src/baseFork";
import { replayPin } from "./fork-lifecycle.cts";
import { databaseStartup, forkStartup, job, nextGeneration, runtime, stopServices } from "./split-services.cts";

export type Outcome<T = void> = Result<T, string>;
export type Compose = (args: string[], capture?: boolean, overrides?: NodeJS.ProcessEnv) => Outcome<string>;
export const check = [...job, "populate", "node", "/app/scripts/demo/check.cts"];

export function steps(compose: Compose, commands: string[][]): Outcome {
  for (const command of commands) {
    const result = compose(command);
    if (result.kind === "error") return result;
  }
  return ok(undefined);
}

function selectPin(compose: Compose, archived: string | undefined): Outcome<string> {
  const replay = replayPin(archived);
  if (replay.kind === "error") return err("Invalid archived fork.json.");
  const select = [...runtime, "select-fork"];
  if (replay.value.kind === "some") select.push(JSON.stringify(replay.value.value));
  const selected = compose(select, true);
  if (selected.kind === "error") return selected;
  let raw: unknown;
  try {
    raw = JSON.parse(selected.value);
  } catch (cause) {
    if (cause instanceof SyntaxError) return err("Invalid finalized Base snapshot.");
    throw cause;
  }
  const pin = parseBasePin(raw);
  if (pin.kind === "error") return err("Invalid finalized Base snapshot.");
  if (replay.value.kind === "some" && (pin.value.blockNumber !== replay.value.value.blockNumber ||
      pin.value.blockHash !== replay.value.value.blockHash)) return err("Replay pin mismatch.");
  return ok(JSON.stringify(pin.value));
}

type Operation =
  | { kind: "fresh"; workflow: "smoke" | "originals" | "curated"; replay: string | undefined }
  | { kind: "resume" | "snapshot" | "import" }
  | { kind: "restore"; checkpoint: string };
interface Startup {
  profile: string;
  operation: Operation;
  state: "new" | "saved" | "import";
  servingInterval: string;
  populationInterval: string;
}

export function startPreset(compose: Compose, options: Startup): Outcome {
  const { profile, operation, state } = options;
  const curated = (command: string) => [...job, "populate", "node",
    "node_modules/.cache/fusion-demo/curated.cjs", command];

  // First install owns its database. On an existing project preflight the
  // selected pin or checkpoint before interrupting any running services.
  if (state !== "saved") {
    const installed = steps(compose, [[...job, "permissions"], ...databaseStartup(true)]);
    if (installed.kind === "error") return installed;
  }
  const prepare = [...runtime, "prepare-fork"];
  switch (operation.kind) {
    case "fresh": {
      const pin = selectPin(compose, operation.replay);
      if (pin.kind === "error") return pin;
      prepare.push("fresh", profile, pin.value);
      break;
    }
    case "snapshot": {
      const verified = steps(compose, [check, curated("optional")]);
      if (verified.kind === "error") return verified;
      prepare.push("snapshot", profile);
      break;
    }
    case "restore": {
      const checked = compose([...prepare, "check-restore", profile, operation.checkpoint]);
      if (checked.kind === "error") return checked;
      prepare.push("restore", profile, operation.checkpoint);
      break;
    }
    case "import":
    case "resume":
      prepare.push("resume", profile);
      break;
  }
  if (state === "saved") {
    const stopped = steps(compose, [...stopServices, [...job, "permissions"], ...databaseStartup(false)]);
    if (stopped.kind === "error") return stopped;
  }
  function boot(initial: boolean) {
    const env = { ...nextGeneration(),
      ANVIL_STATE_INTERVAL_SECONDS: initial ? options.populationInterval : options.servingInterval };
    return steps(args => compose(args, false, env), forkStartup(initial ? "init" : "resume"));
  }
  const prepared = compose(prepare);
  if (prepared.kind === "error") return prepared;
  const started = boot(operation.kind === "fresh");
  if (started.kind === "error") return started;

  const seed = [...job, "populate", "node", "/app/scripts/demo/runtime.cts"];
  if (operation.kind === "fresh") {
    const expand = operation.workflow === "curated";
    const smoke = operation.workflow === "smoke";
    const populated = steps(compose, [
      ...(expand ? [curated("init")] : []),
      [...seed, smoke ? "populate" : "seed"],
      check,
      ...(expand ? [curated("seed")] : []),
      ...stopServices,
      ...(smoke ? [] : [[...runtime, "prepare-fork", "snapshot", profile]]),
      ...databaseStartup(false),
    ]);
    if (populated.kind === "error") return populated;
    const restarted = boot(false);
    if (restarted.kind === "error") return restarted;
  } else if (operation.kind === "resume") {
    const resumed = compose([...seed, "seed"]);
    if (resumed.kind === "error") return resumed;
  }
  return steps(compose, [check, curated("optional")]);
}
