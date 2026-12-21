"use strict";
import fs = require("node:fs");
import path = require("node:path");
const root = path.resolve(__dirname, "..");
function loadEnvironment(file: string = path.join(root, ".env")) {
  // Exported shell variables take precedence; never print configuration values.
  if (fs.existsSync(file)) process.loadEnvFile(file);
  // Archive access belongs exclusively to the fork launcher.
  delete process.env.BASE_FORK_UPSTREAM_RPC_URL;
}
export { root, loadEnvironment };
