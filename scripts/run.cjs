#!/usr/bin/env node
// Keep setup executable on a fresh clone before the TypeScript runner is installed.
'use strict';
const { spawn, spawnSync } = require('node:child_process');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const root = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
function run(command, parameters, cwd) {
  const result = spawnSync(command, parameters, { cwd, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status || 1);
}
if (args[0] === 'setup') {
  for (const directory of ['.', 'contracts', 'frontend']) run(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['ci'], path.join(root, directory));
  if (args.includes("--preset")) run(process.execPath, ["--import", "./scripts/register.mjs", "scripts/demo/preset.cts"], root);
} else {
  const child = spawn(process.execPath, ['--import', pathToFileURL(path.join(__dirname, 'register.mjs')).href, path.join(__dirname, 'run.cts'), ...args], { cwd: root, stdio: 'inherit' });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
  child.once('error', error => { console.error(error.message); process.exitCode = 1; });
  child.once('exit', (code, signal) => { process.exitCode = code ?? (signal === 'SIGINT' || signal === 'SIGTERM' ? 0 : 1); });
}
