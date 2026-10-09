'use strict';

const path = require('node:path');
const { spawnSync } = require('node:child_process');

// Electron 44+ exposes runtime installation as an explicit CLI step.
const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'node_modules', 'electron', 'install.js')], {
  stdio: 'inherit',
  env: { ...process.env, electron_config_cache: path.join(__dirname, '..', '.cache', 'electron') },
});
if (result.error) console.error(result.error.message);
process.exit(result.status ?? 1);
