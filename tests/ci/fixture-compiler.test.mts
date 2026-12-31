import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { z } from "zod";

// Hardhat loads its project once per process. Resolve the build without compiling or downloading anything.
function resolveCompiler(job: string, path: string) {
  const probe = `
    const hre = require("hardhat");
    const { TASK_COMPILE_SOLIDITY_GET_SOLC_BUILD } = require("hardhat/builtin-tasks/task-names");
    hre.run(TASK_COMPILE_SOLIDITY_GET_SOLC_BUILD, { solcVersion: hre.config.solidity.compilers[0].version, quiet: true })
      .then(build => console.log(JSON.stringify(build)));
  `;
  const output = execFileSync(process.execPath, ["-e", probe], {
    cwd: new URL("../../contracts/", import.meta.url),
    env: { ...process.env, GITHUB_JOB: job, FUSION_FIXTURE_SOLC: path },
    encoding: "utf8",
  });
  return z.object({ compilerPath: z.string(), isSolcJs: z.boolean(), version: z.string(), longVersion: z.string() })
    .parse(JSON.parse(output));
}

test("only integration fixtures opt in to the native Solidity build", () => {
  const binary = "/tmp/fixture-solc";
  const native = resolveCompiler("integration", binary);
  assert.equal(native.compilerPath, binary);
  assert.equal(native.isSolcJs, false);
  const fallback = resolveCompiler("integration", "");
  assert.equal(fallback.isSolcJs, true);
  assert.equal(native.version, fallback.version);
  assert.equal(native.longVersion.split(".Linux")[0], fallback.longVersion.split(".Emscripten")[0]);
  assert.deepEqual(resolveCompiler("contracts", binary), fallback);
});
