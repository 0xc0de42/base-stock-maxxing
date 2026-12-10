'use strict';
const path = require('node:path');
const { spawnSync } = require('node:child_process');
for (const venue of ['clanker', 'bankr']) {
  console.log(`Running the ${venue} local chain lifecycle`);
  const result = spawnSync(process.execPath, [path.join(__dirname, 'live-engine.integration.cjs')], {
    stdio: 'inherit', env: { ...process.env, FUSION_TEST_VENUE: venue },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
