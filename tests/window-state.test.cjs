'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { DEFAULT_WINDOW_STATE, MIN_WINDOW_SIZE, normalizeWindowState, readWindowState, writeWindowState } = require('../src/window-state.cjs');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stillframe-window-state-'));
  t.after(() => {
    const relative = path.relative(os.tmpdir(), directory);
    assert.ok(relative.startsWith('stillframe-window-state-') && !relative.includes(path.sep) && !path.isAbsolute(relative));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return directory;
}

test('missing and invalid window state uses the normal default size', () => {
  const invalid = [null, [], {}, { width: 1040, height: 740 },
    { width: 899, height: 740, maximized: false },
    { width: 1040, height: 639, maximized: false },
    { width: 1040.5, height: 740, maximized: false },
    { width: Infinity, height: 740, maximized: false },
    { width: 1040, height: 740, maximized: 'true' }];
  for (const value of invalid) assert.deepEqual(normalizeWindowState(value), DEFAULT_WINDOW_STATE);
  const normal = normalizeWindowState({ width: 1040, height: 740, maximized: true, x: -500, y: 100 });
  assert.deepEqual(normal, { width: 1040, height: 740, maximized: true });
  normal.width = 900;
  assert.equal(DEFAULT_WINDOW_STATE.width, 1280);
});

test('restored normal dimensions fit the current work area and retain minimum constraints', () => {
  assert.deepEqual(normalizeWindowState({ width: 4000, height: 2500, maximized: true }, { width: 1366, height: 768 }),
    { width: 1366, height: 768, maximized: true });
  assert.deepEqual(normalizeWindowState(null, { width: 1024, height: 768 }),
    { width: 1024, height: 768, maximized: false });
  assert.deepEqual(normalizeWindowState({ width: 1040, height: 740, maximized: false }, { width: 800, height: 600 }),
    { ...MIN_WINDOW_SIZE, maximized: false });
  assert.deepEqual(normalizeWindowState({ width: 1040, height: 740, maximized: false }, { width: 0, height: NaN }),
    { width: 1040, height: 740, maximized: false });
});

test('reading missing, corrupt, or invalid state falls back without altering the stored file', (t) => {
  const filename = path.join(fixture(t), 'window-state.json');
  assert.deepEqual(readWindowState(filename), DEFAULT_WINDOW_STATE);
  for (const text of ['not json', '{"width":10,"height":10,"maximized":true}']) {
    fs.writeFileSync(filename, text);
    assert.deepEqual(readWindowState(filename), DEFAULT_WINDOW_STATE);
    assert.equal(fs.readFileSync(filename, 'utf8'), text);
  }
  fs.writeFileSync(filename, JSON.stringify({ width: 2400, height: 1600, maximized: true }));
  assert.deepEqual(readWindowState(filename, { width: 1200, height: 800 }), { width: 1200, height: 800, maximized: true });
});

test('atomic synchronous size updates replace only their separate settings file', (t) => {
  const directory = fixture(t);
  const sessionFile = path.join(directory, 'slideshow-session.json');
  const session = '{"version":2,"thumbnailSize":225,"orderedIds":[]}';
  fs.writeFileSync(sessionFile, session);
  const filename = path.join(directory, 'window-state.json');
  writeWindowState(filename, { width: 1040, height: 740, maximized: false });
  writeWindowState(filename, { width: 1040, height: 740, maximized: true });
  assert.deepEqual(readWindowState(filename), { width: 1040, height: 740, maximized: true });
  assert.equal(fs.readFileSync(sessionFile, 'utf8'), session);
  assert.deepEqual(fs.readdirSync(directory).sort(), ['slideshow-session.json', 'window-state.json']);
});

test('a failed atomic replacement removes its temporary file and retains the existing target', (t) => {
  const directory = fixture(t);
  const filename = path.join(directory, 'window-state.json');
  fs.mkdirSync(filename);
  assert.throws(() => writeWindowState(filename, DEFAULT_WINDOW_STATE));
  assert.ok(fs.statSync(filename).isDirectory());
  assert.deepEqual(fs.readdirSync(directory), ['window-state.json']);
});
