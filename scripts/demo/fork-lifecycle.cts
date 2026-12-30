import { cpSync, readFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import {sealGeneration,verifyGeneration,sealFile} from "./checkpoint.cts";
import { join } from "node:path";
import { err, none, ok, some, type Option, type Result } from "@fusion/catalog-contracts";
import { baseFork, parseBasePin, type BasePin } from "../../packages/fusion-read/src/baseFork";
import defaults from "../../contracts/config/base-fork.json";

export type ForkMode = "fresh" | "resume";
export function forkMode(input: unknown): Result<ForkMode, "INVALID_FORK_MODE"> {
  if (input === "fresh") return ok("fresh");
  if (input === "resume") return ok("resume");
  return err("INVALID_FORK_MODE");
}

export function replayPin(json: string | undefined): Result<Option<BasePin>, "INVALID_BASE_PIN"> {
  if (json === undefined) return ok(none());
  try {
    const parsed = parseBasePin(JSON.parse(json));
    return parsed.kind === "error" ? parsed : ok(some(parsed.value));
  } catch { return err("INVALID_BASE_PIN"); }
}

type Read = (method: string, params: unknown[]) => Promise<unknown>;
/** Use a single finalized number throughout bootstrap. Verify the upstream
 * actually serves the state at that height before touching a saved demo. */
export async function finalizedPin(read: Read, replay: Option<BasePin> = none()): Promise<Result<BasePin,
    "WRONG_NETWORK" | "INVALID_BASE_PIN" | "FORK_STATE_UNAVAILABLE" | "RPC_UNAVAILABLE">> {
  try {
    if (await read("eth_chainId", []) !== "0x2105") return err("WRONG_NETWORK");
    const block = await read("eth_getBlockByNumber", ["finalized", false]);
    if (!block || typeof block !== "object" || !("number" in block) || !("hash" in block) ||
        typeof block.number !== "string" || !/^0x[1-9a-f][0-9a-f]*$/i.test(block.number)) return err("INVALID_BASE_PIN");
    const parsed = parseBasePin({ chainId: 8453, blockNumber: Number(block.number), blockHash: block.hash });
    if (parsed.kind === "error") return parsed;
    const pin = replay.kind === "some" ? replay.value : parsed.value;
    if (pin.blockNumber > parsed.value.blockNumber ||
        (pin.blockNumber === parsed.value.blockNumber && pin.blockHash !== parsed.value.blockHash))
      return err("INVALID_BASE_PIN");
    const number = "0x" + pin.blockNumber.toString(16);
    const canonical = await read("eth_getBlockByNumber", [number, false]);
    if (!canonical || typeof canonical !== "object" || !("hash" in canonical) || !("number" in canonical)
        || canonical.hash !== pin.blockHash || canonical.number !== number) return err("INVALID_BASE_PIN");
    const code = await read("eth_getCode", [defaults.settlementToken, number]);
    if (typeof code !== "string" || !/^0x(?:[a-f0-9]{2})+$/i.test(code)) return err("FORK_STATE_UNAVAILABLE");
    const decimals = await read("eth_call", [{ to: defaults.settlementToken, data: "0x313ce567" }, number]);
    if (typeof decimals !== "string" || !/^0x0{63}6$/i.test(decimals)) return err("FORK_STATE_UNAVAILABLE");
    return ok(pin);
  } catch { return err("RPC_UNAVAILABLE"); }
}

const pinFile = "fork.json";
const backups = "checkpoints";
function entries(root: string) {
  return readdirSync(root).filter(name => name !== backups);
}

/** Only run with the project stopped. Same-volume renames keep large Anvil
 * checkpoints intact without copying or overwriting prior generations. */
function archive(root: string) {
  const files = entries(root);
  if (!files.length) return;
  let id = Date.now();
  while (existsSync(join(root, backups, String(id))) || existsSync(join(root, backups, id + ".pending"))) id++;
  const directory = join(root, backups, String(id));
  mkdirSync(join(root, backups), { recursive: true });
  const pending=directory+".pending";
  mkdirSync(pending);
  console.log("Saving previous demo in /demo/checkpoints/" + id);
  for (const name of files) renameSync(join(root, name), join(pending, name));
  const sealed=sealGeneration(pending);
  if (sealed.kind==="error") throw new Error(sealed.error);
  renameSync(pending,directory);
  console.log("Recover with npm run demo:preset -- restore " + id);
}

// Copy before rotating the active generation. A failed copy (e.g. disk full)
// leaves both the original checkpoint and the active chain untouched.
function stageCopy(root: string, source: string) {
  const directory = join(root, backups);
  mkdirSync(directory, { recursive: true });
  let id = Date.now();
  while (existsSync(join(directory, String(id)))) id++;
  const pending = join(directory, id + ".pending");
  mkdirSync(pending);
  try {
    for (const name of entries(source)) cpSync(join(source, name), join(pending, name), { recursive: true });
    const checked = source === root ? sealGeneration(pending) : verifyGeneration(pending);
    if (checked.kind === "error") throw new Error(checked.error);
    return { pending, id };
  } catch (cause) {
    rmSync(pending, { recursive: true, force: true });
    throw cause;
  }
}

export function prepareFork(root: string, operation: { kind: "fresh"; pin: BasePin } | { kind: "resume" } | { kind: "snapshot" }
    | { kind: "restore" | "check-restore"; id: string }, profile: string): Result<BasePin, "PRESET_MISMATCH" | "MISSING_CHECKPOINT" | "INVALID_CHECKPOINT" | "INVALID_BASE_PIN" | "CHECKPOINT_IO"> {
  try {
    if (typeof profile !== "string" || !/^[a-f0-9]{64}(?:\.[a-f0-9]{64})?$/.test(profile)) return err("PRESET_MISMATCH");
    const [current, previous] = profile.split(".");
    const identity = "preset-v1.sha256";
    const file = join(root, pinFile);
    const directory = join(root, backups);
    if (existsSync(directory) && readdirSync(directory).some(name=>name.endsWith(".pending")))
      return err("INVALID_CHECKPOINT");
    if (operation.kind === "fresh") {
      const parsed = parseBasePin(operation.pin);
      if (parsed.kind === "error") return parsed;
      archive(root);
      writeFileSync(join(root, identity), current, { flag: "wx", flush: true });
      writeFileSync(file, JSON.stringify(parsed.value) + "\n", { flag: "wx", flush: true });
      return parsed;
    }
    const restoring = operation.kind === "restore" || operation.kind === "check-restore";
    if (restoring && !/^\d{13}$/.test(operation.id)) return err("MISSING_CHECKPOINT");
    const source = restoring ? join(root, backups, operation.id) : root;
    if (!["chain/state.json", "chain/mnemonic", "bootstrap.json", "indexed.json", "funding.json"].every(
      name => existsSync(join(source, name)))) return err("MISSING_CHECKPOINT");
    const stored = join(source, pinFile);
    if (!existsSync(stored)) return err("INVALID_BASE_PIN");
    if (restoring && verifyGeneration(source).kind === "error") return err("INVALID_CHECKPOINT");
    const fork = baseFork(stored);
    const pin: BasePin = { chainId: 8453, blockNumber: fork.blockNumber, blockHash: fork.blockHash };
    if (operation.kind !== "resume") {
      const bootstrap: unknown = JSON.parse(readFileSync(join(source, "bootstrap.json"), "utf8"));
      const historical = bootstrap && typeof bootstrap === "object" && "scenario" in bootstrap &&
        bootstrap.scenario === "indexed-showcase-v2";
      const expected = historical ? previous : current;
      if (!expected || !existsSync(join(source, identity)) ||
          readFileSync(join(source, identity), "utf8") !== expected) return err("PRESET_MISMATCH");
    }
    if (operation.kind === "restore") {
      const { pending } = stageCopy(root, source);
      archive(root);
      for (const name of entries(pending)) if (name !== sealFile) renameSync(join(pending, name), join(root, name));
      rmSync(pending, { recursive: true });
    } else if (operation.kind === "snapshot") {
      if (existsSync(join(root, "population/runner.lock")) || existsSync(join(root, "bootstrap.pending.json")))
        return err("INVALID_CHECKPOINT");
      const { pending, id } = stageCopy(root, root);
      renameSync(pending, join(directory, String(id)));
      console.log("Reusable snapshot saved. Run npm run demo:preset -- restore " + id);
    }
    return ok(pin);
  } catch { return err("CHECKPOINT_IO"); }
}
