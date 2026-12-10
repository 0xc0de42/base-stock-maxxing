"use strict";
import test = require("node:test");
import assert = require("node:assert/strict");
import fs = require("node:fs");
import os = require("node:os");
import path = require("node:path");
import { execFileSync } from "node:child_process";
test("root environment loads defaults and preserves explicit shell overrides", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-env-test-"));
  const file = path.join(directory, ".env");
  fs.writeFileSync(
    file,
    "FUSION_ENV_TEST_DEFAULT=from-file\nFUSION_ENV_TEST_OVERRIDE=from-file\n",
  );
  try {
    const module = path.resolve(__dirname, "../../../scripts/environment.cts");
    const code = `require(${JSON.stringify(module)}).loadEnvironment(${JSON.stringify(file)});console.log(JSON.stringify([process.env.FUSION_ENV_TEST_DEFAULT,process.env.FUSION_ENV_TEST_OVERRIDE]));`;
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      FUSION_ENV_TEST_OVERRIDE: "from-shell",
    };
    delete env.FUSION_ENV_TEST_DEFAULT;
    assert.deepEqual(
      JSON.parse(
        execFileSync(process.execPath, ["-e", code], { env, encoding: "utf8" }),
      ),
      ["from-file", "from-shell"],
    );
  } finally {
    fs.rmSync(directory, { recursive: true });
  }
});
test("missing environment file is optional and parsing preserves quoted values and empty shell overrides", () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "fusion env spaces "),
  );
  try {
    const module = path.resolve(__dirname, "../../../scripts/environment.cts");
    const file = path.join(directory, ".env");
    fs.writeFileSync(
      file,
      'FUSION_ENV_TEST_DEFAULT="value with spaces # literal"\nFUSION_ENV_TEST_OVERRIDE=from-file\n',
    );
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      FUSION_ENV_TEST_OVERRIDE: "",
    };
    delete env.FUSION_ENV_TEST_DEFAULT;
    const code = `const {loadEnvironment}=require(${JSON.stringify(module)});loadEnvironment(${JSON.stringify(file + ".missing")});loadEnvironment(${JSON.stringify(file)});console.log(JSON.stringify([process.env.FUSION_ENV_TEST_DEFAULT,process.env.FUSION_ENV_TEST_OVERRIDE]));`;
    assert.deepEqual(
      JSON.parse(
        execFileSync(process.execPath, ["-e", code], {
          cwd: directory,
          env,
          encoding: "utf8",
        }),
      ),
      ["value with spaces # literal", ""],
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
