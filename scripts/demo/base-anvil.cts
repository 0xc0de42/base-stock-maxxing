import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

// This is the Linux executable mounted in the indexed preset's Docker container.
const directory = ".demo-local/base-foundry";
const release = "https://github.com/base/base-anvil/releases/download/v1.5.1/foundry_v1.5.1_linux_amd64.tar.gz";
const archiveHash = "9fc087a687e48ec626bcac9d86e67737f7cf095d11bd2033227fe4ccbdcb14ff";
/** The reviewed executable. A new staging host must hold the same one. */
export const anvilHash = "d62576b709edf9a605b8d0d68707f1454c20f1e1c451db312951138ae46f05b8";

function verify(file: string, expected: string) {
  if (createHash("sha256").update(readFileSync(file)).digest("hex") !== expected) {
    throw new Error(`Unexpected Base Anvil checksum for ${file}. See docs/architecture/CLANKER-VAULT-DEMO.md.`);
  }
}

export function prepareBaseAnvil() {
  const binary = join(directory, "anvil");
  if (existsSync(binary)) return verify(binary, anvilHash);
  const architecture = execFileSync("docker", ["info", "--format", "{{.Architecture}}"], { encoding: "utf8" }).trim();
  if (!["amd64", "x86_64"].includes(architecture)) {
    throw new Error("The indexed demo uses Base Anvil for Linux amd64. Select an amd64 Docker host.");
  }
  mkdirSync(directory, { recursive: true });
  const temp = mkdtempSync(join(directory, "install-"));
  try {
    const archive = join(temp, "foundry.tar.gz");
    console.log("Downloading Base Anvil v1.5.1 for the indexed preset.");
    execFileSync("curl", ["-fsSL", "--max-time", "180", release, "-o", archive], { stdio: "inherit" });
    verify(archive, archiveHash);
    execFileSync("tar", ["xzf", archive, "-C", temp, "anvil"]);
    const extracted = join(temp, "anvil");
    verify(extracted, anvilHash);
    copyFileSync(extracted, binary, constants.COPYFILE_EXCL);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
