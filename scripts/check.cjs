'use strict';

const { readdirSync } = require('node:fs');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');

for (const directory of ['src', 'scripts', 'tests']) {
  for (const file of readdirSync(join(__dirname, '..', directory))) {
    if (!/\.(?:c?js)$/.test(file)) continue;
    const result = spawnSync(process.execPath, ['--check', join(__dirname, '..', directory, file)], { stdio: 'inherit' });
    if (result.status !== 0) process.exit(result.status || 1);
  }
}
console.log('JavaScript syntax checks passed.');
