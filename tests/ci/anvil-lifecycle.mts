/**
 * Static guard for the staging Anvil lifecycle: Anvil starts, stops and is recreated only by the manual
 * restart path and the host's boot and shutdown coordinator. This scans deploy tooling text for commands
 * that would stop, start, restart, recreate, remove or `up` the anvil service or container (directly, by
 * addressing every service, or as a Compose dependency), or stop the Docker daemon or the host under it.
 *
 * It is a lexical check, not a shell parser. A target held in a variable (`docker stop ${q(step.id)}`)
 * cannot be resolved here; the integration tests assert the generated release and populate commands.
 */
import { readdirSync } from "node:fs";
import { join, relative } from "node:path";

/** The only files allowed to change Anvil's lifecycle. */
export const MANUAL_RESTART_PATHS = [
  ".github/workflows/staging-anvil.yml",
  "scripts/deploy/staging-anvil.mts",
  "scripts/deploy/staging-anvil-policy.mts",
  "scripts/deploy/staging-runtime.mts",
  "scripts/deploy/host-runtime.mts",
  // Starts the first Anvil on an empty host. It refuses a host that already has one, and no workflow runs it.
  "scripts/deploy/staging-initialize.mts",
] as const;

export type SourceKind = "typescript" | "shell";
export type LifecycleReason = "TARGETS_ANVIL" | "ALL_SERVICES" | "STARTS_DEPENDENCIES" | "STOPS_DOCKER_OR_HOST";
export interface LifecycleViolation { reason: LifecycleReason; command: string }

/** `anvil` as a service, container or property name; not `health-anvil`, `ANVIL_ENV` or `anvilSettings`. */
const ANVIL = /(?<![\w-])anvil(?![\w-])|-anvil-\d+\b/i;
const DOCKER_VERBS = new Set(["stop", "start", "restart", "rm", "kill", "update", "pause", "unpause"]);
const COMPOSE_COMMANDS = new Set(["attach", "build", "commit", "config", "cp", "create", "down", "events", "exec", "export", "images",
  "kill", "logs", "ls", "pause", "port", "ps", "publish", "pull", "push", "restart", "rm", "run", "scale", "start", "stats", "stop",
  "top", "unpause", "up", "version", "volumes", "wait", "watch"]);
/** Subcommands that create or start containers, and therefore their dependencies unless `--no-deps`. */
const COMPOSE_STARTERS = new Set(["up", "create", "run", "scale"]);
/** Subcommands that act on every service when none is named. */
const COMPOSE_TARGETED = new Set(["start", "restart", "stop", "kill", "rm", "pause", "unpause"]);
const VALUE_FLAGS = new Set(["-t", "--timeout", "--wait-timeout", "--pull", "--scale", "-e", "--env", "--env-from-file", "--name",
  "--entrypoint", "-w", "--workdir", "-u", "--user", "-l", "--label", "-v", "--volume", "-p", "--publish", "--exit-code-from",
  "--attach", "--no-attach", "--signal", "-s", "--cap-add", "--cap-drop", "--time"]);

/** Comments are prose, not commands. Removed text keeps its line breaks. */
function stripComments(source: string, kind: SourceKind): string {
  const blank = (text: string) => text.replace(/[^\n]/g, " ");
  if (kind === "shell") return source.replace(/(^|\s)#.*$/gm, (match, lead: string) => lead + blank(match.slice(lead.length)));
  return source
    .replace(/(^|\s)\/\*[\s\S]*?\*\//g, (match, lead: string) => lead + blank(match.slice(lead.length)))
    .replace(/(^|\s)\/\/.*$/gm, (match, lead: string) => lead + blank(match.slice(lead.length)));
}

/** Joins what the shell or TypeScript treats as one command: `\` line continuations and `"…" +` string concatenation. */
function joinContinuations(source: string, kind: SourceKind): string {
  const continued = source.replace(/\\\n/g, " ");
  return kind === "shell" ? continued : continued.replace(/[`"']\s*\+\s*\n\s*[`"']/g, "");
}

/** Command lists: split at line breaks (also `\n` escapes inside strings), `;`, `&&` and `||`. Pipelines stay whole. */
const commandLists = (text: string) => text.split(/\n|\\n|;|&&|\|\|/).map(part => part.trim()).filter(part => part.length > 0);

/** Words split at whitespace and at `(`, `[` and `,` (subshells, calls, argv arrays); a `${…}` interpolation stays one word. */
function words(command: string): string[] {
  const result: string[] = [];
  let current = "", depth = 0;
  for (let index = 0; index < command.length; index++) {
    const char = command[index] ?? "";
    if (char === "$" && command[index + 1] === "{") { depth++; current += "${"; index++; continue; }
    if (depth > 0 && char === "{") depth++;
    if (depth > 0 && char === "}") depth--;
    if (depth === 0 && /[\s([,]/.test(char)) { if (current) result.push(current); current = ""; continue; }
    current += char;
  }
  if (current) result.push(current);
  return result;
}

interface Word { text: string; ends: boolean }
/** Drops argv-array punctuation and quotes. In TypeScript an unmatched closing quote ends the command string. */
function clean(word: string, kind: SourceKind): Word {
  if (word.startsWith("${")) {
    // An interpolation is one argument; only what follows its closing brace can end the string.
    const close = word.lastIndexOf("}") + 1, rest = word.slice(close);
    return { text: word.slice(0, close), ends: kind === "typescript" && /^[^`"']*[`"']/.test(rest) && rest.split(/[`"']/).length % 2 === 0 };
  }
  let text = word.replace(/^[[(]+/, "").replace(/[\]),;]+$/, "");
  const last = text.at(-1) ?? "";
  const ends = kind === "typescript" && ["`", "\"", "'"].includes(last) && text.split(last).length % 2 === 0;
  if (ends) text = text.slice(0, -1);
  return { text: text.replace(/^["'`]+|["'`]+$/g, ""), ends };
}

/** Arguments after a subcommand, up to a redirection, a pipe or the end of the command string. */
function argumentsFrom(items: Word[]): { flags: string[]; positionals: string[] } {
  const flags: string[] = [], positionals: string[] = [];
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    if (!item || /^(?:\d*>|<|\||&)/.test(item.text)) break;
    if (item.text.startsWith("-")) {
      flags.push(item.text);
      if (VALUE_FLAGS.has(item.text) && !items[index]?.ends) index++;
    } else if (item.text && !/^\d+$/.test(item.text)) positionals.push(item.text);
    if (items[index]?.ends) break;
  }
  return { flags, positionals };
}

const composeInvocation = (items: Word[], index: number): number => {
  const text = items[index]?.text ?? "";
  if (text === "docker-compose") return index + 1;
  if (text === "docker" && items[index + 1]?.text === "compose") return index + 2;
  // `${compose(files, image)}`, `${deployedCompose(plan)}`: a Compose command built by a helper.
  if (/^\$\{\s*[\w$]*compose[\w$]*\b/i.test(text)) return index + 1;
  return -1;
};

function composeViolation(items: Word[], start: number): LifecycleReason | undefined {
  let index = start;
  while (index < items.length && !COMPOSE_COMMANDS.has(items[index]?.text ?? "")) {
    if (items[index]?.ends) return undefined;
    index++;
  }
  const command = items[index]?.text;
  if (command === undefined) return undefined;
  if (command === "down") return "ALL_SERVICES";
  const { flags, positionals } = argumentsFrom(items.slice(index + 1));
  const targets = command === "run" ? positionals.slice(0, 1) : positionals;
  if (targets.some(target => ANVIL.test(target))) return COMPOSE_STARTERS.has(command) || COMPOSE_TARGETED.has(command) ? "TARGETS_ANVIL" : undefined;
  if (COMPOSE_STARTERS.has(command)) {
    if (targets.length === 0 && command !== "run") return "ALL_SERVICES";
    if (!flags.includes("--no-deps")) return "STARTS_DEPENDENCIES";
  }
  if (COMPOSE_TARGETED.has(command) && targets.length === 0) return "ALL_SERVICES";
  return undefined;
}

function dockerViolation(items: Word[], index: number, pipeline: string): LifecycleReason | undefined {
  if (items[index]?.text !== "docker") return undefined;
  const verbAt = items[index + 1]?.text === "container" ? index + 2 : index + 1;
  if (!DOCKER_VERBS.has(items[verbAt]?.text ?? "")) return undefined;
  const { positionals } = argumentsFrom(items.slice(verbAt + 1));
  // Without arguments the targets arrive on stdin (`… | xargs docker stop`): look at the whole pipeline.
  return (positionals.length ? positionals.some(target => ANVIL.test(target)) : ANVIL.test(pipeline)) ? "TARGETS_ANVIL" : undefined;
}

/** Stopping dockerd or the host stops Anvil too; with restart "no" it would not come back. */
function hostViolation(items: Word[], index: number, pipeline: string): LifecycleReason | undefined {
  const text = items[index]?.text ?? "", next = items[index + 1]?.text ?? "", after = items[index + 2]?.text ?? "";
  const commandPosition = index === 0 || ["sudo", "then", "do", "else", "exec"].includes(items[index - 1]?.text ?? "");
  if (text === "systemctl" && ["stop", "restart", "kill"].includes(next) && /^(?:docker|containerd)(?:\.service|\.socket)?$/.test(after)) return "STOPS_DOCKER_OR_HOST";
  if (text === "systemctl" && ["reboot", "poweroff", "halt"].includes(next)) return "STOPS_DOCKER_OR_HOST";
  if (text === "service" && /^(?:docker|containerd)$/.test(next) && ["stop", "restart"].includes(after)) return "STOPS_DOCKER_OR_HOST";
  if (commandPosition && ["reboot", "poweroff", "halt", "shutdown"].includes(text)) return "STOPS_DOCKER_OR_HOST";
  if (index === 0 && /\b(?:reboot-instance|stop-instance|(?:Reboot|Stop)Instances?Command)\b/.test(pipeline)) return "STOPS_DOCKER_OR_HOST";
  return undefined;
}

/** Every command in `source` that would change Anvil's lifecycle. */
export function anvilLifecycleViolations(source: string, kind: SourceKind): LifecycleViolation[] {
  const violations: LifecycleViolation[] = [];
  for (const pipeline of commandLists(joinContinuations(stripComments(source, kind), kind))) {
    const items = words(pipeline).map(word => clean(word, kind));
    for (let index = 0; index < items.length; index++) {
      const compose = composeInvocation(items, index);
      const reason = (compose >= 0 ? composeViolation(items, compose) : undefined) ??
        dockerViolation(items, index, pipeline) ?? hostViolation(items, index, pipeline);
      if (reason) { violations.push({ reason, command: pipeline }); break; }
    }
  }
  return violations;
}

/** The deploy tooling in scope: workflows, staging deploy scripts and the Lightsail Terraform. */
export function deployToolingFiles(root: string): Array<{ path: string; kind: SourceKind }> {
  const walk = (directory: string): string[] => readdirSync(join(root, directory), { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? walk(join(directory, entry.name)) : entry.isFile() ? [join(directory, entry.name)] : []);
  const kindOf = (path: string): SourceKind | undefined =>
    /\.(?:[cm]?ts|[cm]?js)$/.test(path) ? "typescript" : /\.(?:ya?ml|sh|bash|tf)$/.test(path) ? "shell" : undefined;
  return [".github/workflows", "scripts/deploy", "infra"].flatMap(walk).map(path => relative(root, join(root, path)).split("\\").join("/"))
    .flatMap(path => { const kind = kindOf(path); return kind ? [{ path, kind }] : []; })
    .sort((left, right) => left.path.localeCompare(right.path));
}
