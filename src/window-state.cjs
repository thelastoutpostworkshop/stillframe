'use strict';

const fs = require('node:fs');
const path = require('node:path');

const MIN_WINDOW_SIZE = Object.freeze({ width: 900, height: 640 });
const DEFAULT_WINDOW_STATE = Object.freeze({ width: 1280, height: 860, maximized: false });

function normalizeWindowState(value, workArea) {
  const valid = value && typeof value === 'object' && !Array.isArray(value)
    && Number.isSafeInteger(value.width) && value.width >= MIN_WINDOW_SIZE.width
    && Number.isSafeInteger(value.height) && value.height >= MIN_WINDOW_SIZE.height
    && typeof value.maximized === 'boolean';
  const state = valid
    ? { width: value.width, height: value.height, maximized: value.maximized }
    : { ...DEFAULT_WINDOW_STATE };

  for (const dimension of ['width', 'height']) {
    const available = workArea?.[dimension];
    if (Number.isFinite(available) && available > 0) {
      // Keep the existing minimum even on displays smaller than that minimum.
      state[dimension] = Math.min(state[dimension], Math.max(MIN_WINDOW_SIZE[dimension], Math.floor(available)));
    }
  }
  return state;
}

function readWindowState(filename, workArea) {
  try {
    return normalizeWindowState(JSON.parse(fs.readFileSync(filename, 'utf8')), workArea);
  } catch {
    return normalizeWindowState(null, workArea);
  }
}

function writeWindowState(filename, state) {
  const temporaryFile = `${filename}.${process.pid}.tmp`;
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  try {
    fs.writeFileSync(temporaryFile, JSON.stringify(normalizeWindowState(state), null, 2), 'utf8');
    fs.renameSync(temporaryFile, filename);
  } catch (error) {
    try { fs.unlinkSync(temporaryFile); } catch {}
    throw error;
  }
}

module.exports = { DEFAULT_WINDOW_STATE, MIN_WINDOW_SIZE, normalizeWindowState, readWindowState, writeWindowState };
