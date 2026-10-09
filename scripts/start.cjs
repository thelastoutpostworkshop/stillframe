'use strict';

const path = require('node:path');
const { spawn } = require('node:child_process');
const electron = require('electron');
const environment = { ...process.env };
delete environment.ELECTRON_RUN_AS_NODE;

console.log('Opening Stillframe. This terminal stays running until you close the app.');

const application = spawn(electron, [path.join(__dirname, '..')], {
  stdio: 'inherit',
  env: environment,
  // This child is the desktop app: hiding it can suppress its first Windows show().
  windowsHide: false,
});
application.on('error', (error) => { console.error(error.message); process.exitCode = 1; });
application.on('exit', (code, signal) => {
  if (code || signal) console.error(`Stillframe exited unexpectedly (${signal || `code ${code}`}).`);
  process.exitCode = code ?? (signal ? 1 : 0);
});
