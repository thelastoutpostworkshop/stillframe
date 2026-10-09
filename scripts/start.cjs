'use strict';

const path = require('node:path');
const { spawn } = require('node:child_process');
const electron = require('electron');
const environment = { ...process.env };
delete environment.ELECTRON_RUN_AS_NODE;

const application = spawn(electron, [path.join(__dirname, '..')], {
  stdio: 'inherit',
  env: environment,
  windowsHide: true,
});
application.on('error', (error) => { console.error(error.message); process.exitCode = 1; });
application.on('exit', (code) => { process.exitCode = code ?? 0; });
