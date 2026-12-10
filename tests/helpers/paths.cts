"use strict";
import path = require("node:path");
import { createRequire } from "node:module";
const root = path.resolve(__dirname, "../..");
const frontend = path.join(root, "frontend");
const frontendRequire = createRequire(path.join(frontend, "package.json"));
export { root, frontend, frontendRequire };
