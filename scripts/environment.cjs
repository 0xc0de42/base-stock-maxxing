'use strict';
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
function loadEnvironment(file = path.join(root, '.env')) {
  // Exported shell variables take precedence; never print configuration values.
  if (fs.existsSync(file)) process.loadEnvFile(file);
}
module.exports = { root, loadEnvironment };
