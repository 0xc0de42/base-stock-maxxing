"use strict";
import path = require("node:path");
import { spawnSync } from "node:child_process";
for (const venue of ["clanker", "bankr"]) {
  console.log(`Running the ${venue} local chain lifecycle`);
  const result = spawnSync(
    process.execPath,
    [path.join(__dirname, "live-engine.integration.cts")],
    {
      stdio: "inherit",
      env: { ...process.env, FUSION_TEST_VENUE: venue },
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
