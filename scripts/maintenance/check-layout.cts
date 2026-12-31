"use strict";
import assert = require("node:assert/strict");
import fs = require("node:fs");
import path = require("node:path");
import { execFileSync, spawnSync } from "node:child_process";
const root = path.resolve(__dirname, "../..");
const failures = [];
const sourceOnly = process.argv.includes("--source-only");
const excluded = new Set([
  "node_modules",
  ".git",
  ".next",
  ".demo-local",
  "test-results",
  "playwright-report",
  "artifacts",
  "cache",
  "dist",
  ".fusion-metadata",
]);
function files(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (excluded.has(entry.name)) return [];
    const filename = path.join(directory, entry.name);
    return entry.isDirectory()
      ? files(filename)
      : entry.isFile()
        ? [filename]
        : [];
  });
}
for (const old of [
  "frontend/scripts",
  "contracts/scripts",
  "docker/.env.example",
  "frontend/.env.example",
])
  if (fs.existsSync(path.join(root, old)))
    failures.push(`Old layout remains: ${old}`);
assert(fs.existsSync(path.join(root, ".env.example")));
for (const directory of [".", "frontend", "contracts"]) {
  const base = path.join(root, directory);
  const pkg = JSON.parse(
    fs.readFileSync(path.join(base, "package.json"), "utf8"),
  ) as { scripts: Record<string, string> };
  assert(
    fs.existsSync(path.join(base, "package-lock.json")),
    `${directory} requires a lockfile`,
  );
  for (const [name, command] of Object.entries(pkg.scripts)) {
    for (const match of command.matchAll(
      /(?:^|\s)([^\s]+\.(?:cts|mts|cjs|mjs|ts|js))(?=\s|$)/g,
    )) {
      if (
        (sourceOnly && match[1].startsWith("node_modules/")) ||
        match[1].includes("*") ||
        match[1].startsWith("--") ||
        match[1].includes("node_modules/.cache/")
      )
        continue;
      if (!fs.existsSync(path.resolve(base, match[1])))
        failures.push(`${directory}:${name}: missing ${match[1]}`);
    }
  }
}
for (const filename of files(root)) {
  const relative = path.relative(root, filename);
  if (
    relative.startsWith("docs/archive/") ||
    relative.startsWith("tests/archive/")
  )
    continue;
  if (filename.endsWith(".md")) {
    const text = fs.readFileSync(filename, "utf8");
    for (const match of text.matchAll(/\]\(([^\s)]+)(?:\s+"[^"]*")?\)/g)) {
      const link = match[1];
      if (/^(?:[a-z]+:|#|\/)/i.test(link)) continue;
      const target = decodeURIComponent(link.split("#")[0]);
      // Historical raw evidence is intentionally not tracked; guides disclose this.
      if (target.split("/").includes("test-results")) continue;
      if (!fs.existsSync(path.resolve(path.dirname(filename), target)))
        failures.push(`${relative}: broken link ${link}`);
    }
  }
  if (/^(scripts|tests)\//.test(relative) && /\.(mjs|cjs)$/.test(filename)) {
    const result = spawnSync(process.execPath, ["--check", filename], {
      encoding: "utf8",
    });
    if (result.status !== 0) failures.push(`${relative}: ${result.stderr}`);
  }
}
const tracked = execFileSync("git", ["ls-files", "-z"], {
  cwd: root,
  encoding: "utf8",
}).split("\0");
assert(
  !tracked.some((file) =>
    /(^|\/)(test-results|playwright-report|node_modules)\//.test(file),
  ),
  "Generated files are tracked",
);
const ignored = [
  "test-results/probe.json",
  "frontend/test-results/probe.png",
  "playwright-report/probe.html",
  ".env",
  ".demo-local/probe.json",
];
for (const file of ignored) {
  const result = spawnSync("git", ["check-ignore", "--quiet", file], {
    cwd: root,
  });
  if (result.status !== 0) failures.push(`Git does not ignore ${file}`);
}
const dockerIgnore = fs.readFileSync(path.join(root, ".dockerignore"), "utf8");
for (const pattern of [
  "**/node_modules",
  "**/test-results",
  "**/playwright-report",
  "**/.env*",
  ".demo-local",
])
  if (!dockerIgnore.split("\n").includes(pattern))
    failures.push(`Docker ignore missing: ${pattern}`);
if (failures.length) {
  console.error(failures.join("\n"));
  process.exitCode = 1;
} else
  console.log(
    "Repository layout, command paths, JavaScript syntax, documentation links and ignore rules passed.",
  );
