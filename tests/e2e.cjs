/* Real Electron smoke test. Uses only disposable fixture images and user data. */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { _electron: electron } = require('playwright');

const appRoot = path.resolve(__dirname, '..');
const artifactDirectory = path.join(appRoot, 'artifacts');
const expectedNames = ['image 2.png', 'image 10 #100%.png', 'image 20 étude.png'];
// A larger opaque fixture makes image fitting and letterboxing visually checkable.
function makeFixturePng(width, height) {
  const raw = Buffer.alloc(height * (width * 3 + 1));
  const colors = [[72, 125, 200], [104, 197, 175], [231, 163, 104], [166, 120, 181]];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const framed = x < 6 || y < 6 || x >= width - 6 || y >= height - 6
        || Math.abs(x - width / 2) < 2 || Math.abs(y - height / 2) < 2;
      const color = framed ? [245, 245, 245] : colors[(y >= height / 2 ? 2 : 0) + (x >= width / 2 ? 1 : 0)];
      const offset = y * (width * 3 + 1) + 1 + x * 3;
      for (let channel = 0; channel < 3; channel++) raw[offset + channel] = color[channel];
    }
  }
  function chunk(type, data) {
    const payload = Buffer.concat([Buffer.from(type), data]);
    let crc = 0xffffffff;
    for (const byte of payload) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    const result = Buffer.alloc(data.length + 12);
    result.writeUInt32BE(data.length);
    payload.copy(result, 4);
    result.writeUInt32BE((crc ^ 0xffffffff) >>> 0, data.length + 8);
    return result;
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2; // Eight-bit RGB, without transparency.
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const fixtureSize = { width: 320, height: 240 };
const png = makeFixturePng(fixtureSize.width, fixtureSize.height);
const portraitSize = { width: 180, height: 270 };

async function eventually(read, predicate, description, timeout = 10000) {
  const deadline = Date.now() + timeout;
  let lastValue;
  do {
    lastValue = await read();
    if (predicate(lastValue)) return lastValue;
    await new Promise((resolve) => setTimeout(resolve, 75));
  } while (Date.now() < deadline);
  assert.fail(`${description}. Last value: ${JSON.stringify(lastValue)}`);
}

async function launchApplication(userDataPath) {
  const launchEnvironment = { ...process.env, STILLFRAME_USER_DATA: userDataPath };
  delete launchEnvironment.ELECTRON_RUN_AS_NODE;
  const packagedExecutable = process.env.STILLFRAME_ELECTRON_EXECUTABLE
    ? path.resolve(process.env.STILLFRAME_ELECTRON_EXECUTABLE) : undefined;
  const application = await electron.launch({
    ...(packagedExecutable ? { executablePath: packagedExecutable } : {}),
    args: packagedExecutable ? [`--user-data-dir=${userDataPath}`] : [appRoot],
    cwd: appRoot,
    env: launchEnvironment,
    timeout: 30000,
  });
  try {
    // Check isolation before test mutations, including for packaged executables.
    const actualUserDataPath = await application.evaluate(({ app }) => app.getPath('userData'));
    assert.equal(path.resolve(actualUserDataPath), path.resolve(userDataPath), 'The app must use the disposable test user-data directory');
    const organizer = await application.firstWindow();
    await organizer.waitForLoadState('domcontentloaded');
    return { application, organizer };
  } catch (error) {
    await application.close().catch(() => {});
    throw error;
  }
}

async function openPlayer(application, organizer, { awaitImage = true } = {}) {
  const created = application.waitForEvent('window');
  await organizer.locator('#launch').click();
  const player = await created;
  await player.waitForLoadState('domcontentloaded');
  if (awaitImage) {
    await eventually(
      () => player.locator('#slide-image').evaluate((image) => image.complete && image.naturalWidth > 0),
      Boolean,
      'The first slide must decode successfully',
    );
  }
  // A native focus event can move the physical pointer near the top on open.
  const viewport = await player.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  await player.mouse.move(viewport.width / 2, viewport.height / 2);
  return player;
}

async function nativeFiles(organizer, filePaths) {
  await organizer.evaluate(() => {
    if (document.getElementById('smoke-native-files')) return;
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.hidden = true;
    input.id = 'smoke-native-files';
    document.body.append(input);
  });
  await organizer.locator('#smoke-native-files').setInputFiles(filePaths);
}

async function dropFiles(organizer, filePaths) {
  await nativeFiles(organizer, filePaths);
  await organizer.evaluate(() => {
    const transfer = new DataTransfer();
    for (const file of document.getElementById('smoke-native-files').files) transfer.items.add(file);
    const target = document.getElementById('drop-zone');
    for (const type of ['dragenter', 'dragover', 'drop']) {
      target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer }));
    }
  });
}

async function closeOrganizerNormally(application, organizer) {
  const closed = application.waitForEvent('close', { timeout: 15000 });
  await organizer.evaluate(() => window.close()).catch((error) => {
    if (!/has been closed/.test(error.message)) throw error;
  });
  await closed;
}

async function filenames(organizer) {
  return organizer.locator('.image-card .image-name').allTextContents();
}

async function cardIds(organizer) {
  return organizer.locator('.image-card').evaluateAll((cards) => cards.map((card) => card.dataset.imageId));
}

async function waitForIds(organizer, expected, description) {
  await eventually(() => cardIds(organizer), (ids) => JSON.stringify(ids) === JSON.stringify(expected), description);
  if (expected.length) await eventually(() => organizer.locator('#lineup').isVisible(), Boolean, 'The matching gallery must finish its import/restore operation');
}

async function setThumbnailSize(organizer, size) {
  const slider = organizer.locator('#thumbnail-size');
  await eventually(() => slider.isEnabled(), Boolean, 'Thumbnail sizing must be enabled after restoration');
  if (size === 160 || size === 360) {
    // Exercise the native range input with its keyboard endpoints.
    await slider.focus();
    await slider.press(size === 160 ? 'Home' : 'End');
  } else {
    await slider.evaluate((input, value) => {
      input.value = String(value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }, size);
  }
  await eventually(() => slider.inputValue(), (value) => Number(value) === size, 'The slider must retain its chosen integer size');
  assert.equal((await organizer.locator('#thumbnail-size-value').textContent()).trim(), `${size} px`);
}

async function assertThumbnailSize(organizer, size, previousDimensions) {
  assert.equal(await organizer.locator('#thumbnail-size').inputValue(), String(size));
  const geometry = await organizer.locator('.image-card').evaluateAll((cards) => cards.map((card) => {
    const preview = card.querySelector('.image-card-preview');
    const image = card.querySelector('img');
    const box = preview.getBoundingClientRect();
    return { cardWidth: card.getBoundingClientRect().width, width: box.width, height: box.height, fit: getComputedStyle(image).objectFit };
  }));
  assert.ok(geometry.length > 0, 'Thumbnail sizing needs a displayed original');
  const first = geometry[0];
  for (const item of geometry) {
    assert.ok(Math.abs(item.cardWidth - size) < 1, 'The live slider must set each card to the chosen CSS width');
    assert.ok(Math.abs(item.width - first.width) < 1 && Math.abs(item.height - first.height) < 1,
      'All previews must have the same dimensions regardless of original image aspect ratio');
    assert.equal(item.fit, 'contain', 'Each thumbnail must preserve the complete original image');
  }
  if (previousDimensions) {
    assert.ok(Math.abs(first.width - previousDimensions.width) < 1 && Math.abs(first.height - previousDimensions.height) < 1,
      'Changing the image count or window size must not stretch the chosen thumbnails');
  }
  return { width: first.width, height: first.height };
}

async function resizeOrganizer(application, organizer, width, height) {
  await application.evaluate(({ BrowserWindow }, size) => {
    const window = BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.getURL().endsWith('/index.html'));
    window.setBounds({ ...window.getBounds(), width: size.width, height: size.height });
  }, { width, height });
  await organizer.waitForTimeout(150);
}

async function organizerNativeState(application) {
  return application.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.getURL().endsWith('/index.html'));
    return { bounds: window.getBounds(), normalBounds: window.getNormalBounds(),
      visible: window.isVisible(), maximized: window.isMaximized(), minimized: window.isMinimized() };
  });
}

function hasDimensions(bounds, expected) {
  return Math.abs(bounds.width - expected.width) <= 1 && Math.abs(bounds.height - expected.height) <= 1;
}

async function verifyWindowPersistence(userDataDirectory) {
  const sessionPath = path.join(userDataDirectory, 'slideshow-session.json');
  const savedSession = JSON.parse(await fs.readFile(sessionPath, 'utf8'));
  let normalSize = { width: 1040, height: 740 };
  let application;
  let organizer;
  async function reopen(maximized) {
    ({ application, organizer } = await launchApplication(userDataDirectory));
    await waitForIds(organizer, savedSession.orderedIds, 'Window restoration must retain the saved image order');
    await assertThumbnailSize(organizer, savedSession.thumbnailSize);
    assert.equal(await organizer.locator('#duration').inputValue(), String(savedSession.durationSeconds));
    assert.equal(await organizer.locator('#loop').isChecked(), savedSession.loop);
    const state = await eventually(() => organizerNativeState(application),
      (value) => value.visible && !value.minimized && value.maximized === maximized
        && hasDimensions(value.normalBounds, normalSize),
      'Reopening must restore the normal window dimensions and maximized preference');
    if (!maximized) assert.ok(hasDimensions(state.bounds, normalSize), 'A normal restored window must use the saved outer dimensions');
  }
  async function close() {
    await closeOrganizerNormally(application, organizer);
    application = undefined;
    const after = JSON.parse(await fs.readFile(sessionPath, 'utf8'));
    assert.deepEqual(after, savedSession, 'Window changes must not alter image inventory/order or slideshow/thumbnail preferences');
  }
  async function changeState(action, predicate, description) {
    await application.evaluate(({ BrowserWindow }, name) => {
      const window = BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.getURL().endsWith('/index.html'));
      window[name]();
    }, action);
    await eventually(() => organizerNativeState(application), predicate, description);
  }
  try {
    ({ application, organizer } = await launchApplication(userDataDirectory));
    await waitForIds(organizer, savedSession.orderedIds, 'The size durability fixture must finish restoring');
    await eventually(() => organizerNativeState(application), (state) => state.visible && !state.maximized && !state.minimized,
      'The normal organizer must be shown before a user resizes it');
    // Do not wait for a debounce: closing directly after setBounds must persist it.
    const resized = await application.evaluate(({ BrowserWindow }, size) => {
      const window = BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.getURL().endsWith('/index.html'));
      window.setBounds({ ...window.getBounds(), width: size.width, height: size.height });
      return window.getBounds();
    }, normalSize);
    assert.ok(hasDimensions(resized, normalSize));
    await close();
    await reopen(false);
    await changeState('maximize', (state) => state.maximized, 'The own organizer must maximize');
    await close();
    await reopen(true);
    await changeState('minimize', (state) => state.minimized, 'A maximized organizer must minimize');
    await close();
    await reopen(true);
    await changeState('unmaximize', (state) => !state.maximized && hasDimensions(state.bounds, normalSize),
      'Unmaximizing must restore the last normal dimensions');
    await changeState('minimize', (state) => state.minimized, 'A normal organizer must minimize');
    await close();
    await reopen(false);
    // Explicit quit must save a fresh resize before any debounce/native queue settles.
    normalSize = { width: 1120, height: 780 };
    const quit = application.waitForEvent('close', { timeout: 15000 });
    await application.evaluate(({ app, BrowserWindow }, size) => {
      const window = BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.getURL().endsWith('/index.html'));
      window.setBounds({ ...window.getBounds(), width: size.width, height: size.height });
      app.quit();
    }, normalSize).catch((error) => {
      if (!/has been closed/.test(error.message)) throw error;
    });
    await quit;
    application = undefined;
    assert.deepEqual(JSON.parse(await fs.readFile(sessionPath, 'utf8')), savedSession,
      'Explicit app quit must preserve the collection and display preferences');
    await reopen(false);
    await close();
    const windowState = JSON.parse(await fs.readFile(path.join(userDataDirectory, 'window-state.json'), 'utf8'));
    assert.ok(hasDimensions(windowState, normalSize), 'The durable window settings must keep the last normal outer dimensions');
    assert.equal(windowState.maximized, false);
    assert.equal('x' in windowState || 'y' in windowState, false, 'Window position must not be persisted');
  } finally {
    if (application) await application.close().catch(() => {});
  }
}

async function prepareGalleryDrop(organizer, files, point) {
  await nativeFiles(organizer, files);
  await organizer.evaluate((position) => {
    const transfer = new DataTransfer();
    for (const file of document.getElementById('smoke-native-files').files) transfer.items.add(file);
    window.__smokeGalleryDrop = { transfer, position };
    const target = document.elementFromPoint(position.x, position.y);
    if (!target) throw new Error('The intended gallery drop point is outside the window');
    for (const type of ['dragenter', 'dragover']) {
      target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer,
        clientX: position.x, clientY: position.y }));
    }
  }, point);
}

async function finishGalleryDrop(organizer) {
  await organizer.evaluate(() => {
    const { transfer, position } = window.__smokeGalleryDrop;
    const target = document.elementFromPoint(position.x, position.y);
    target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer,
      clientX: position.x, clientY: position.y }));
    delete window.__smokeGalleryDrop;
  });
}

async function leaveGalleryDrop(organizer) {
  await organizer.evaluate(() => {
    const { transfer } = window.__smokeGalleryDrop;
    document.dispatchEvent(new DragEvent('dragleave', { bubbles: true, dataTransfer: transfer, clientX: -1, clientY: -1 }));
    delete window.__smokeGalleryDrop;
  });
  assert.equal(await organizer.locator('#insertion-marker').isVisible(), false, 'Leaving the window must clear the insertion bar');
}

async function assertInsertionMarker(organizer, beforeId, index) {
  const marker = organizer.locator('#insertion-marker');
  await eventually(() => marker.isVisible(), Boolean, 'Dragging over the gallery must show an insertion bar');
  assert.equal(await marker.getAttribute('data-before-id'), beforeId ?? 'end');
  assert.equal(await marker.getAttribute('data-insertion-index'), String(index));
  const bounds = await marker.boundingBox();
  assert.ok(bounds.width > 0 && bounds.height > bounds.width * 5, 'The insertion marker must be a visible vertical bar');
}

async function holdCardDrag(application, organizer, sourceId, point) {
  // Keep this app focused: a genuine native drag is cancelled by window blur.
  await application.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.getURL().endsWith('/index.html'));
    window.focus();
  });
  const source = organizer.locator(`.image-card[data-image-id="${sourceId}"]`);
  await source.scrollIntoViewIfNeeded();
  const bounds = await source.boundingBox();
  await organizer.mouse.move(bounds.x + bounds.width / 4, bounds.y + 80);
  await organizer.mouse.down();
  await organizer.mouse.move(bounds.x + bounds.width / 4 + 12, bounds.y + 80, { steps: 3 });
  await eventually(() => source.evaluate((card) => card.classList.contains('dragging')), Boolean,
    'The actual mouse drag must start an internal card move');
  // Chromium needs another move to dispatch dragover after entering a target.
  await organizer.mouse.move(point.x, point.y, { steps: 5 });
  await organizer.mouse.move(point.x, point.y);
}

async function dragCardBefore(application, organizer, sourceId, beforeId) {
  const expected = await cardIds(organizer);
  const sourceIndex = expected.indexOf(sourceId);
  const insertionIndex = expected.indexOf(beforeId);
  assert.ok(sourceIndex >= 0 && insertionIndex >= 0 && sourceIndex !== insertionIndex);
  const point = await organizer.locator(`.image-card[data-image-id="${beforeId}"]`).evaluate((card) => {
    const r = card.getBoundingClientRect(); return { x: r.x + r.width / 4, y: r.y + 80 };
  });
  await holdCardDrag(application, organizer, sourceId, point);
  await assertInsertionMarker(organizer, beforeId, insertionIndex);
  await organizer.mouse.up();
  expected.splice(sourceIndex, 1);
  expected.splice(insertionIndex - (sourceIndex < insertionIndex ? 1 : 0), 0, sourceId);
  await waitForIds(organizer, expected, 'Dragging before a card must apply the indicated order');
}

async function verifyInternalGalleryReorder(application, organizer, initialOrder, dimensions) {
  const expected = [...initialOrder];
  async function point(index, side = 'left') {
    return organizer.locator('.image-card').nth(index).evaluate((card, half) => {
      const r = card.getBoundingClientRect();
      return { x: r.x + r.width * (half === 'right' ? .75 : .25), y: r.y + 80 };
    }, side);
  }
  async function move(sourceIndex, position, rawIndex, description) {
    const sourceId = expected[sourceIndex];
    await holdCardDrag(application, organizer, sourceId, position);
    await assertInsertionMarker(organizer, expected[rawIndex] ?? null, rawIndex);
    await organizer.mouse.up();
    const [id] = expected.splice(sourceIndex, 1);
    expected.splice(rawIndex - (sourceIndex < rawIndex ? 1 : 0), 0, id);
    await waitForIds(organizer, expected, description);
    assert.equal(await organizer.locator('#insertion-marker').isVisible(), false, 'An internal drop must clear its insertion bar');
    assert.equal(await organizer.locator('.image-card.dragging').count(), 0, 'Replacing cards after a move must clear the native drag state');
  }
  await resizeOrganizer(application, organizer, 1280, 860);
  await organizer.locator('#lineup').evaluate((grid) => { grid.scrollTop = 0; });
  // Both halves of the source describe its existing slot and must be harmless.
  for (const side of ['left', 'right']) {
    await holdCardDrag(application, organizer, expected[0], await point(0, side));
    await assertInsertionMarker(organizer, expected[side === 'left' ? 0 : 1], side === 'left' ? 0 : 1);
    await organizer.mouse.up();
    assert.deepEqual(await cardIds(organizer), expected, 'Dropping on either half of the source must keep its position');
    assert.equal(await organizer.locator('#insertion-marker').isVisible(), false);
  }
  await move(0, await point(1, 'right'), 2, 'The right half must move a preceding card after its target without an off-by-one error');
  await move(2, await point(0), 0, 'The left half must move a later card before its target');
  const gap = await organizer.locator('.image-card').evaluateAll((cards) => {
    const a = cards[1].getBoundingClientRect(); const b = cards[2].getBoundingClientRect();
    return { x: (a.right + b.x) / 2, y: a.y + 80 };
  });
  const boxes = await organizer.locator('.image-card').evaluateAll((cards) => cards.map((card) => {
    const r = card.getBoundingClientRect(); return [r.x, r.y, r.width, r.height];
  }));
  await holdCardDrag(application, organizer, expected[0], gap);
  await assertInsertionMarker(organizer, expected[2], 2);
  assert.deepEqual(await organizer.locator('.image-card').evaluateAll((cards) => cards.map((card) => {
    const r = card.getBoundingClientRect(); return [r.x, r.y, r.width, r.height];
  })), boxes, 'An internal insertion overlay must not shift or resize any card');
  await organizer.screenshot({ path: path.join(artifactDirectory, 'internal-between-images-smoke.png') });
  await organizer.mouse.up();
  expected.splice(1, 0, expected.shift());
  await waitForIds(organizer, expected, 'A gap drop must insert at the indicated shared slot');
  await assertThumbnailSize(organizer, 220, dimensions);

  await resizeOrganizer(application, organizer, 900, 640);
  await organizer.locator('#lineup').evaluate((grid) => { grid.scrollTop = 0; });
  const wrapped = await organizer.locator('.image-card').evaluateAll((cards) => {
    const last = cards[1].getBoundingClientRect(); const next = cards[2].getBoundingClientRect();
    const grid = document.getElementById('lineup').getBoundingClientRect();
    if (next.y <= last.y) throw new Error('The internal placement fixture must wrap its rows');
    return { x: Math.min(last.right + 35, grid.right - 14), y: last.y + 80 };
  });
  await holdCardDrag(application, organizer, expected[0], wrapped);
  await assertInsertionMarker(organizer, expected[2], 2);
  await organizer.screenshot({ path: path.join(artifactDirectory, 'internal-wrapped-gutter-smoke.png') });
  await organizer.mouse.up();
  expected.splice(1, 0, expected.shift());
  await waitForIds(organizer, expected, 'The blank gutter after a wrapped row must place the dragged card before the next row');
  const edges = await organizer.locator('#lineup').evaluate((grid) => {
    const r = grid.getBoundingClientRect();
    return { bottom: { x: r.x + 25, y: r.bottom - 8 }, top: { x: r.x + 25, y: r.y + 8 } };
  });
  await holdCardDrag(application, organizer, expected[0], edges.bottom);
  await eventually(() => organizer.locator('#lineup').evaluate((grid) => grid.scrollTop), (top) => top > 300,
    'Holding an internal drag near the bottom must scroll towards later cards');
  await eventually(() => organizer.locator('#insertion-marker').evaluate((marker) => ({
    index: Number(marker.dataset.insertionIndex), visible: !marker.hidden,
  })), (marker) => marker.visible && marker.index >= 4, 'The internal insertion bar must follow rows during edge scrolling');
  await organizer.mouse.move(edges.top.x, edges.top.y);
  await organizer.mouse.move(edges.top.x, edges.top.y);
  await eventually(() => organizer.locator('#lineup').evaluate((grid) => grid.scrollTop), (top) => top === 0,
    'Holding an internal drag near the top must scroll back');
  await organizer.mouse.move(edges.bottom.x, edges.bottom.y);
  await organizer.mouse.move(edges.bottom.x, edges.bottom.y);
  await eventually(() => organizer.locator('#lineup').evaluate((grid) => grid.scrollTop), (top) => top > 40,
    'An internal drag must restart edge scrolling');
  const outside = await organizer.locator('#drop-zone').boundingBox();
  await organizer.mouse.move(outside.x + 30, outside.y + outside.height / 2);
  await eventually(() => organizer.locator('#insertion-marker').isVisible(), (visible) => !visible,
    'Leaving the gallery must hide the internal insertion bar');
  const stopped = await organizer.locator('#lineup').evaluate((grid) => grid.scrollTop);
  await organizer.waitForTimeout(180);
  assert.equal(await organizer.locator('#lineup').evaluate((grid) => grid.scrollTop), stopped,
    'Leaving the gallery must stop internal drag autoscroll');
  await organizer.mouse.up();
  assert.deepEqual(await cardIds(organizer), expected, 'Dropping outside the gallery must leave the order intact');
  assert.equal(await organizer.locator('.image-card.dragging').count(), 0);

  await organizer.locator('#lineup').evaluate((grid) => { grid.scrollTop = 0; });
  await holdCardDrag(application, organizer, expected[0], edges.bottom);
  await eventually(() => organizer.locator('#lineup').evaluate((grid) => grid.scrollTop >= grid.scrollHeight - grid.clientHeight - 1), Boolean,
    'The held card must be able to reach the final gallery row');
  const end = await organizer.locator('.image-card').last().evaluate((card) => {
    const r = card.getBoundingClientRect(); const grid = document.getElementById('lineup').getBoundingClientRect();
    return { x: Math.min(r.right + 30, grid.right - 14), y: Math.min(r.y + 80, grid.bottom - 50) };
  });
  await organizer.mouse.move(end.x, end.y);
  await organizer.mouse.move(end.x, end.y);
  await assertInsertionMarker(organizer, null, expected.length);
  await organizer.mouse.up();
  expected.push(expected.shift());
  await waitForIds(organizer, expected, 'Dropping after the final wrapped card must move the source to the end');
  assert.equal(await organizer.locator('#insertion-marker').isVisible(), false);
  await assertThumbnailSize(organizer, 220, dimensions);
  return expected;
}

async function verifyGalleryInsertion(userDataDirectory, paths, unsupportedPath) {
  const ids = paths.map((file) => crypto.createHash('sha256').update(process.platform === 'win32'
    ? path.resolve(file).toLowerCase() : path.resolve(file)).digest('hex'));
  let application;
  let organizer;
  let expected = ids.slice(0, 3);
  async function cardPoint(index, side = 'left') {
    return organizer.locator('.image-card').nth(index).evaluate((card, half) => {
      const box = card.getBoundingClientRect();
      return { x: box.x + box.width * (half === 'right' ? .75 : .25), y: box.y + 80 };
    }, side);
  }
  async function drop(files, point, beforeId, index) {
    await prepareGalleryDrop(organizer, files, point);
    await assertInsertionMarker(organizer, beforeId, index);
    await finishGalleryDrop(organizer);
    assert.equal(await organizer.locator('#insertion-marker').isVisible(), false, 'Dropping must clear the insertion bar');
  }
  try {
    ({ application, organizer } = await launchApplication(userDataDirectory));
    await eventually(() => organizer.locator('#thumbnail-size').isEnabled(), Boolean, 'The placement profile must finish restoring');
    await organizer.locator('#image-files').setInputFiles(paths.slice(0, 3));
    await waitForIds(organizer, expected, 'Placement fixtures must start in native-input order');
    const dimensions = await assertThumbnailSize(organizer, 220);
    const below = await organizer.locator('.image-card').last().evaluate((card) => {
      const r = card.getBoundingClientRect(); return { x: r.x + 50, y: r.bottom + 30 };
    });
    await drop([paths[9]], below, null, expected.length);
    expected.push(ids[9]);
    await waitForIds(organizer, expected, 'Blank space below the last row must append');
    // Left and right card halves describe before/after insertion positions.
    await drop([paths[3]], await cardPoint(0), ids[0], 0);
    expected.unshift(ids[3]);
    await waitForIds(organizer, expected, 'A drop before the first card must insert at the beginning');
    const gap = await organizer.locator('.image-card').evaluateAll((cards) => {
      const left = cards[1].getBoundingClientRect(); const right = cards[2].getBoundingClientRect();
      return { x: (left.right + right.x) / 2, y: left.y + 80 };
    });
    const beforeBoxes = await organizer.locator('.image-card').evaluateAll((cards) => cards.map((card) => {
      const r = card.getBoundingClientRect(); return [r.x, r.y, r.width, r.height];
    }));
    await prepareGalleryDrop(organizer, [paths[4], paths[5], paths[0], unsupportedPath], gap);
    await assertInsertionMarker(organizer, ids[1], 2);
    const afterBoxes = await organizer.locator('.image-card').evaluateAll((cards) => cards.map((card) => {
      const r = card.getBoundingClientRect(); return [r.x, r.y, r.width, r.height];
    }));
    assert.deepEqual(afterBoxes, beforeBoxes, 'Showing an overlay insertion bar must not move or resize existing cards');
    await organizer.screenshot({ path: path.join(artifactDirectory, 'placement-between-images-smoke.png') });
    await finishGalleryDrop(organizer);
    expected.splice(2, 0, ids[4], ids[5]);
    await waitForIds(organizer, expected, 'A multi-file gap drop must retain incoming order without moving selected duplicates');
    assert.equal(await organizer.locator('#import-feedback').getAttribute('data-added-count'), '2');
    assert.equal(await organizer.locator('#import-feedback').getAttribute('data-skipped-count'), '2');
    await assertThumbnailSize(organizer, 220, dimensions);
    await drop([paths[6]], await cardPoint(0, 'right'), expected[1], 1);
    expected.splice(1, 0, ids[6]);
    await waitForIds(organizer, expected, 'The right half of a card must insert after that card');
    const end = await organizer.locator('.image-card').last().evaluate((card) => {
      const r = card.getBoundingClientRect(); const grid = document.getElementById('lineup').getBoundingClientRect();
      return { x: Math.min(r.right + 30, grid.right - 14), y: r.y + 70 };
    });
    await drop([paths[7]], end, null, expected.length);
    expected.push(ids[7]);
    await waitForIds(organizer, expected, 'Blank space beyond the final card must append');
    await organizer.locator(`.image-card[data-image-id="${ids[4]}"]`).getByRole('button', { name: /^Remove / }).click();
    expected.splice(expected.indexOf(ids[4]), 1);
    await drop([paths[4]], await cardPoint(1), expected[1], 1);
    expected.splice(1, 0, ids[4]);
    await waitForIds(organizer, expected, 'Re-dropping an excluded original must restore it at the indicated position');
    assert.equal(await organizer.locator('#import-feedback').getAttribute('data-added-count'), '1');
    assert.equal(await organizer.locator('#import-feedback').getAttribute('data-skipped-count'), '0');

    // At the minimum size, blank space right of a wrapped row inserts before the next row.
    await resizeOrganizer(application, organizer, 900, 640);
    const edges = await organizer.locator('#lineup').evaluate((grid) => {
      const r = grid.getBoundingClientRect();
      return { bottom: { x: r.x + 25, y: r.bottom - 8 }, top: { x: r.x + 25, y: r.y + 8 } };
    });
    await prepareGalleryDrop(organizer, [paths[8]], edges.bottom);
    await eventually(() => organizer.locator('#lineup').evaluate((grid) => grid.scrollTop), (top) => top > 300,
      'An external file drag near the gallery bottom must scroll towards later images');
    await eventually(() => organizer.locator('#insertion-marker').evaluate((marker) => ({
      index: Number(marker.dataset.insertionIndex), visible: !marker.hidden,
    })), (marker) => marker.visible && marker.index >= 4, 'The insertion bar must follow the later rows while autoscrolling');
    await organizer.screenshot({ path: path.join(artifactDirectory, 'placement-autoscroll-smoke.png') });
    await organizer.evaluate((position) => {
      const drag = window.__smokeGalleryDrop; drag.position = position;
      document.elementFromPoint(position.x, position.y).dispatchEvent(new DragEvent('dragover', {
        bubbles: true, cancelable: true, dataTransfer: drag.transfer, clientX: position.x, clientY: position.y,
      }));
    }, edges.top);
    await eventually(() => organizer.locator('#lineup').evaluate((grid) => grid.scrollTop), (top) => top === 0,
      'An external file drag near the gallery top must scroll back to earlier images');
    await leaveGalleryDrop(organizer);
    await prepareGalleryDrop(organizer, [paths[8]], edges.bottom);
    await eventually(() => organizer.locator('#lineup').evaluate((grid) => grid.scrollTop), (top) => top > 40,
      'The held file drag must start scrolling again');
    await leaveGalleryDrop(organizer);
    const stoppedScroll = await organizer.locator('#lineup').evaluate((grid) => grid.scrollTop);
    await organizer.waitForTimeout(180);
    assert.equal(await organizer.locator('#lineup').evaluate((grid) => grid.scrollTop), stoppedScroll,
      'Clearing the drag must stop its animation-frame autoscroll');
    await organizer.locator('#lineup').evaluate((grid) => { grid.scrollTop = 0; });
    const wrapped = await organizer.locator('.image-card').evaluateAll((cards) => {
      const second = cards[1].getBoundingClientRect(); const next = cards[2].getBoundingClientRect();
      const grid = document.getElementById('lineup').getBoundingClientRect();
      if (next.y <= second.y) throw new Error('The narrow test window must wrap its fixed-width cards');
      return { x: Math.min(second.right + 35, grid.right - 14), y: second.y + 80 };
    });
    await prepareGalleryDrop(organizer, [paths[8]], wrapped);
    await assertInsertionMarker(organizer, expected[2], 2);
    await organizer.screenshot({ path: path.join(artifactDirectory, 'placement-wrapped-gutter-smoke.png') });
    await leaveGalleryDrop(organizer);
    await prepareGalleryDrop(organizer, [paths[8]], wrapped);
    await assertInsertionMarker(organizer, expected[2], 2);
    await finishGalleryDrop(organizer);
    expected.splice(2, 0, ids[8]);
    // Close immediately after dispatching the import, before awaiting its response.
    await closeOrganizerNormally(application, organizer);
    application = undefined;
    ({ application, organizer } = await launchApplication(userDataDirectory));
    await waitForIds(organizer, expected, 'A positioned drop must survive an immediate close and reopen');
    await assertThumbnailSize(organizer, 220, dimensions);
    assert.equal(await organizer.locator('#insertion-marker').isVisible(), false);
    expected = await verifyInternalGalleryReorder(application, organizer, expected, dimensions);
    await closeOrganizerNormally(application, organizer);
    application = undefined;
    ({ application, organizer } = await launchApplication(userDataDirectory));
    await waitForIds(organizer, expected, 'Internal insertion moves must persist after an immediate normal close');
    await assertThumbnailSize(organizer, 220, dimensions);
    assert.equal(await organizer.locator('#insertion-marker').isVisible(), false);
    const player = await openPlayer(application, organizer);
    await player.keyboard.press('Space');
    const playback = await player.evaluate(() => window.slideshow.getPlayback());
    assert.deepEqual(playback.images.map((image) => image.id), expected, 'Playback must use the placed and internally reordered sequence');
    await escapePlayer(player, application);
    await closeOrganizerNormally(application, organizer);
    application = undefined;
    await assertNoThumbnails(userDataDirectory);
  } catch (error) {
    if (organizer && !organizer.isClosed()) await organizer.screenshot({ path: path.join(artifactDirectory, 'placement-smoke-failure.png') }).catch(() => {});
    throw error;
  } finally {
    if (application) await application.close().catch(() => {});
  }
}


async function verifyImagePreview(userDataDirectory, filePaths) {
  const imageId = (file) => crypto.createHash('sha256').update(process.platform === 'win32'
    ? path.resolve(file).toLowerCase() : path.resolve(file)).digest('hex');
  // Put the portrait in a later row so returning from preview must retain scroll.
  const importedPaths = [filePaths[0], ...filePaths.slice(2, 7), filePaths[1], ...filePaths.slice(7)];
  const selectedIds = importedPaths.slice(0, -1).map(imageId);
  const portraitId = imageId(filePaths[1]);
  const excludedId = imageId(importedPaths.at(-1));
  const sessionPath = path.join(userDataDirectory, 'slideshow-session.json');
  const cataloguePath = path.join(userDataDirectory, 'saved-sequences.json');
  let application;
  let organizer;
  let missingPortrait;
  async function saved() {
    await eventually(() => organizer.locator('#save-status').textContent(), (status) => /saved/i.test(status),
      'Preview fixtures must finish saving their current sequence');
  }
  async function persistence() {
    const result = {};
    for (const [key, file] of [['session', sessionPath], ['catalogue', cataloguePath]]) {
      const [contents, stat] = await Promise.all([fs.readFile(file, 'utf8'), fs.stat(file)]);
      result[key] = { contents, modified: stat.mtimeMs };
    }
    return result;
  }
  async function workspace() {
    return organizer.evaluate(() => ({
      ids: [...document.querySelectorAll('.image-card')].map((card) => card.dataset.imageId),
      scrollTop: document.getElementById('lineup').scrollTop,
      duration: document.getElementById('duration').value, loop: document.getElementById('loop').checked,
      size: document.getElementById('thumbnail-size').value,
      activeId: document.getElementById('active-sequence-name').dataset.sequenceId,
      selectedId: document.getElementById('sequence-select').value,
    }));
  }
  async function assertReturned(before) {
    await eventually(() => organizer.evaluate(() => document.hasFocus()), Boolean, 'Escape must return native focus to the organizer');
    assert.deepEqual(await workspace(), before, 'Preview must retain gallery scroll, image order, preferences and active binding');
    assert.equal(application.windows().length, 1, 'Closing preview must leave only its organizer');
  }
  async function waitPreviewSlide(player, position, expectedIds = selectedIds) {
    const playback = await player.evaluate(() => window.slideshow.getPlayback());
    assert.equal(playback.images[position].id, expectedIds[position]);
    const source = playback.images[position].src;
    await eventually(() => player.locator('#slide-image').evaluate((image, expected) => (
      image.getAttribute('src') === expected.source && image.complete && image.naturalWidth > 0 && !image.hidden
      && document.body.dataset.slideIndex === String(expected.position) && document.body.dataset.playbackState === 'preview'
    ), { source, position }), Boolean, 'Preview navigation must display the expected original in sequence order');
    assert.equal(await player.locator('#slide-message').textContent(), '');
    return source;
  }
  async function waitPreview(player, id, dimensions, expectedIds = selectedIds) {
    await player.waitForLoadState('domcontentloaded');
    const playback = await player.evaluate(() => window.slideshow.getPlayback());
    assert.equal(playback.mode, 'preview');
    assert.deepEqual(playback.images.map((image) => image.id), expectedIds, 'Preview must contain the active sequence in its current order');
    assert.equal(playback.startIndex, expectedIds.indexOf(id), 'Preview must start at the clicked image');
    const source = await waitPreviewSlide(player, playback.startIndex, expectedIds);
    assert.equal(await player.locator('body').getAttribute('data-playback-mode'), 'preview');
    assert.equal(await player.locator('body').getAttribute('data-playback-state'), 'preview');
    const fit = await player.locator('#slide-image').evaluate((image) => {
      const r = image.getBoundingClientRect();
      return { natural: { width: image.naturalWidth, height: image.naturalHeight }, fit: getComputedStyle(image).objectFit,
        inside: r.x >= -1 && r.y >= -1 && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1 };
    });
    assert.deepEqual(fit.natural, dimensions);
    assert.equal(fit.fit, 'contain');
    assert.equal(fit.inside, true, 'The complete original must fit inside the fullscreen viewport');
    await eventually(() => application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((window) =>
      window.webContents.getURL().endsWith('/player.html') && window.isVisible() && window.isFullScreen()).length),
    (count) => count === 1, 'Preview must use a single visible native fullscreen window');
    assert.equal(application.windows().length, 2);
    await assertControlsHidden(player, 'Static preview must have no slideshow toolbar');
    await assertPauseCue(player, false, 'Static preview must not show a Paused cue');
    return source;
  }
  async function directPreview(id) {
    const created = application.waitForEvent('window');
    await organizer.evaluate((imageId) => window.slideshow.previewImage(imageId), id);
    return created;
  }
  try {
    ({ application, organizer } = await launchApplication(userDataDirectory));
    await eventually(() => organizer.locator('#new-sequence').isEnabled(), Boolean, 'Preview fixture preferences must initialize');
    await organizer.locator('#image-files').setInputFiles(importedPaths);
    await waitForIds(organizer, importedPaths.map(imageId), 'Preview originals must import in native-input order');
    await organizer.locator('#duration').fill('1');
    await organizer.locator('#loop').uncheck();
    await setThumbnailSize(organizer, 225);
    await organizer.locator('#save-sequence').click();
    await organizer.locator('#sequence-name').fill('Preview originals');
    await organizer.locator('#sequence-save-confirm').click();
    await organizer.locator('#sequence-save-dialog').waitFor({ state: 'hidden' });
    const sequence = (await organizer.evaluate(() => window.slideshow.listSequences()))[0];
    assert.equal(await organizer.locator('.move-button, .move-buttons, [data-action="earlier"], [data-action="later"]').count(), 0);
    assert.doesNotMatch(await organizer.locator('#collection-hint').textContent(), /earlier|later|arrows/i);

    await organizer.locator(`.image-card[data-image-id="${excludedId}"]`).getByRole('button', { name: /^Remove / }).click();
    await waitForIds(organizer, selectedIds, 'A single remove-button click must only remove its original');
    await organizer.locator('.image-card').first().scrollIntoViewIfNeeded();
    await dragCardBefore(application, organizer, selectedIds[1], selectedIds[0]);
    selectedIds.unshift(selectedIds.splice(1, 1)[0]);
    await saved();
    assert.equal(application.windows().length, 1, 'A remove-button click must not open preview');
    const unchanged = await persistence();
    const rejectedIds = await organizer.evaluate(async (candidates) => Promise.all(candidates.map(async (id) => {
      try { await window.slideshow.previewImage(id); return false; } catch { return true; }
    })), [null, '0'.repeat(64), excludedId]);
    assert.ok(rejectedIds.every(Boolean), 'Invalid, unknown and excluded preview IDs must be rejected');
    assert.deepEqual(await persistence(), unchanged, 'Rejected preview requests must not alter persisted workspace or catalogue');
    assert.equal(application.windows().length, 1);

    await resizeOrganizer(application, organizer, 900, 640);
    const portrait = organizer.locator(`.image-card[data-image-id="${portraitId}"] .image-card-preview`);
    await portrait.scrollIntoViewIfNeeded();
    assert.ok((await workspace()).scrollTop > 0, 'The portrait preview fixture must exercise a scrolled gallery');
    await organizer.locator('#duration').fill('0');
    assert.equal(await organizer.locator('#launch').isDisabled(), true);
    const beforePreview = await workspace();
    const beforeUiPersistence = await persistence();
    // Keep the first request pending while a second actual double-click arrives.
    await application.evaluate(({ ipcMain }) => {
      const channel = 'slideshow:preview-image';
      const handler = ipcMain._invokeHandlers.get(channel);
      const gate = { entered: false, release: null };
      globalThis.__smokePreviewGate = gate;
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, async (...args) => {
        ipcMain.removeHandler(channel); ipcMain.handle(channel, handler);
        gate.entered = true;
        await new Promise((resolve) => { gate.release = resolve; });
        return handler(...args);
      });
    });
    let previewWindows = 0;
    application.on('window', () => { previewWindows += 1; });
    const created = application.waitForEvent('window');
    await portrait.dblclick();
    await eventually(() => application.evaluate(() => globalThis.__smokePreviewGate.entered), Boolean,
      'Double-clicking a thumbnail must reach preview even with an invalid slideshow duration');
    await portrait.dblclick();
    await application.evaluate(() => globalThis.__smokePreviewGate.release());
    const player = await created;
    const portraitSource = await waitPreview(player, portraitId, portraitSize);
    assert.equal(previewWindows, 1, 'Repeated double-clicks while opening must create only one preview window');
    const playerRejected = await player.evaluate(async (id) => {
      try { await window.slideshow.previewImage(id); return false; } catch { return true; }
    }, portraitId);
    assert.equal(playerRejected, true, 'A player window must not open organizer previews');
    const viewport = await player.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    await player.mouse.move(viewport.width / 2, 12);
    await assertControlsHidden(player, 'Moving to the top must not reveal controls in static preview');
    const portraitIndex = selectedIds.indexOf(portraitId);
    await player.keyboard.press('ArrowRight');
    await waitPreviewSlide(player, portraitIndex + 1);
    await player.keyboard.press('ArrowLeft');
    await waitPreviewSlide(player, portraitIndex);
    await player.keyboard.press('ArrowLeft');
    await waitPreviewSlide(player, portraitIndex - 1);
    await player.keyboard.press('ArrowRight');
    await waitPreviewSlide(player, portraitIndex);
    for (const key of ['Space', 'ArrowUp', 'ArrowDown', 'Control+ArrowRight', 'Alt+ArrowLeft']) await player.keyboard.press(key);
    await assertPauseCue(player, false, 'Preview keyboard input must not pause or display a cue');
    await player.waitForTimeout(2200); // Longer than two intervals of the saved 1-second slideshow.
    assert.equal(await player.locator('body').getAttribute('data-playback-state'), 'preview');
    assert.equal(await player.locator('body').getAttribute('data-slide-index'), String(portraitIndex));
    assert.equal(await player.locator('#slide-image').getAttribute('src'), portraitSource);
    assert.equal(await player.locator('#slide-message').textContent(), '');
    await assertControlsHidden(player, 'Static preview must remain free of slideshow controls');
    await assertPauseCue(player, false, 'Static preview must remain free of pause feedback');
    await player.screenshot({ path: path.join(artifactDirectory, 'image-preview-smoke.png') });
    await escapePlayer(player, application);
    await assertReturned(beforePreview);
    const afterUiPersistence = await persistence();
    assert.equal(afterUiPersistence.session.contents, beforeUiPersistence.session.contents);
    assert.equal(afterUiPersistence.catalogue.contents, beforeUiPersistence.catalogue.contents);
    assert.equal((await organizer.evaluate(() => window.slideshow.listSequences()))[0].id, sequence.id);

    await organizer.locator('#duration').fill('1');
    await organizer.locator('#duration').blur();
    await organizer.locator('#loop').check();
    await saved();
    const beforeDirect = await persistence();
    const beforeDirectWorkspace = await workspace();
    const nextPreview = await directPreview(selectedIds[0]);
    await waitPreview(nextPreview, selectedIds[0], fixtureSize);
    await nextPreview.keyboard.press('ArrowLeft');
    await waitPreviewSlide(nextPreview, 0);
    for (let position = 1; position < selectedIds.length; position += 1) await nextPreview.keyboard.press('ArrowRight');
    await waitPreviewSlide(nextPreview, selectedIds.length - 1);
    await nextPreview.keyboard.press('ArrowRight');
    await waitPreviewSlide(nextPreview, selectedIds.length - 1);
    await nextPreview.keyboard.press('ArrowLeft');
    await waitPreviewSlide(nextPreview, selectedIds.length - 2);
    await assertControlsHidden(nextPreview, 'Preview navigation must keep slideshow controls hidden even when Repeat is enabled');
    await escapePlayer(nextPreview, application);
    await assertReturned(beforeDirectWorkspace);
    assert.deepEqual(await persistence(), beforeDirect, 'The preview API must not write session/catalogue bytes or timestamps');

    missingPortrait = filePaths[1] + '.preview-smoke-unavailable';
    await fs.rename(filePaths[1], missingPortrait);
    await application.evaluate(({ session }) => session.defaultSession.clearCache());
    const beforeMissing = await workspace();
    const missingPreview = await directPreview(portraitId);
    await missingPreview.waitForLoadState('domcontentloaded');
    await eventually(() => missingPreview.locator('#slide-message').textContent(),
      (message) => /could not open/i.test(message) && /escape/i.test(message), 'A moved original must show a readable preview error and Escape guidance');
    await assertControlsHidden(missingPreview, 'A missing-original preview must keep playback controls hidden');
    await missingPreview.keyboard.press('ArrowRight');
    await waitPreviewSlide(missingPreview, portraitIndex + 1);
    await missingPreview.keyboard.press('ArrowLeft');
    await eventually(() => missingPreview.locator('#slide-message').textContent(),
      (message) => /could not open/i.test(message), 'Navigating back to an unavailable original must show its error');
    await missingPreview.keyboard.press('ArrowLeft');
    await waitPreviewSlide(missingPreview, portraitIndex - 1);
    await escapePlayer(missingPreview, application);
    await assertReturned(beforeMissing);
    assert.deepEqual(await persistence(), beforeDirect);
    await fs.rename(missingPortrait, filePaths[1]); missingPortrait = null;
    const repaired = await directPreview(portraitId);
    await waitPreview(repaired, portraitId, portraitSize);
    await escapePlayer(repaired, application);
    await assertReturned(beforeMissing);
    assert.equal(previewWindows, 4, 'Repeated normal, missing and repaired previews must each open one window');
    assert.deepEqual(await persistence(), beforeDirect);
    for (const id of selectedIds.slice(1)) {
      await organizer.locator(`.image-card[data-image-id="${id}"]`).getByRole('button', { name: /^Remove / }).click();
    }
    const singleIds = selectedIds.slice(0, 1);
    await waitForIds(organizer, singleIds, 'The single-image preview fixture must contain one selected original');
    await saved();
    const beforeSingle = await workspace();
    const beforeSinglePersistence = await persistence();
    const singlePreview = await directPreview(singleIds[0]);
    await waitPreview(singlePreview, singleIds[0], fixtureSize, singleIds);
    for (const key of ['ArrowLeft', 'ArrowRight', 'ArrowRight', 'ArrowLeft', 'Space']) await singlePreview.keyboard.press(key);
    await waitPreviewSlide(singlePreview, 0, singleIds);
    await assertPauseCue(singlePreview, false, 'A single-image preview must remain static after keyboard navigation');
    await escapePlayer(singlePreview, application);
    await assertReturned(beforeSingle);
    assert.equal(previewWindows, 5, 'Single-image navigation must retain its existing fullscreen window');
    assert.deepEqual(await persistence(), beforeSinglePersistence);
    await closeOrganizerNormally(application, organizer); application = undefined;
    await assertNoThumbnails(userDataDirectory);
  } catch (error) {
    if (organizer && !organizer.isClosed()) await organizer.screenshot({ path: path.join(artifactDirectory, 'image-preview-smoke-failure.png') }).catch(() => {});
    throw error;
  } finally {
    if (missingPortrait) await fs.rename(missingPortrait, filePaths[1]);
    if (application) {
      await application.evaluate(() => globalThis.__smokePreviewGate?.release?.()).catch(() => {});
      await application.close().catch(() => {});
    }
  }
}

async function verifySavedSequences(userDataDirectory, filePaths) {
  const ids = filePaths.map((file) => crypto.createHash('sha256').update(process.platform === 'win32'
    ? path.resolve(file).toLowerCase() : path.resolve(file)).digest('hex'));
  const cataloguePath = path.join(userDataDirectory, 'saved-sequences.json');
  const sessionPath = path.join(userDataDirectory, 'slideshow-session.json');
  let application;
  let organizer;
  const missingFiles = new Map();
  const firstSettings = { durationSeconds: 2.25, loop: false, thumbnailSize: 225 };
  const secondSettings = { durationSeconds: 1.5, loop: true, thumbnailSize: 275 };
  const emptySettings = { durationSeconds: 2.75, loop: false, thumbnailSize: 287 };
  const recoverySettings = { durationSeconds: 2.5, loop: false, thumbnailSize: 245 };
  const repairedSettings = { durationSeconds: 3.25, loop: true, thumbnailSize: 255 };
  async function list() { return organizer.evaluate(() => window.slideshow.listSequences()); }
  async function store() { return JSON.parse(await fs.readFile(cataloguePath, 'utf8')); }
  async function session() {
    try { return JSON.parse(await fs.readFile(sessionPath, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
  }
  async function ready() {
    await eventually(() => organizer.locator('#new-sequence').isEnabled(), Boolean, 'The active-sequence workspace must initialize');
  }
  async function restart() {
    await closeOrganizerNormally(application, organizer);
    application = undefined;
    ({ application, organizer } = await launchApplication(userDataDirectory));
    await ready();
  }
  async function select(sequence) {
    await eventually(() => organizer.locator('#sequence-select option').evaluateAll((options) => options.map((option) => option.value)),
      (values) => values.includes(sequence.id), 'The sequence must appear in the native selection control');
    const selector = organizer.locator('#sequence-select');
    if (await selector.inputValue() !== sequence.id) await selector.selectOption(sequence.id);
  }
  async function preferences(settings) {
    await organizer.locator('#duration').fill(String(settings.durationSeconds));
    await organizer.locator('#loop').setChecked(settings.loop);
    await setThumbnailSize(organizer, settings.thumbnailSize);
  }
  async function assertBinding(sequence) {
    await eventually(async () => (await session()).activeSequenceId ?? null,
      (value) => value === (sequence?.id ?? null), 'The durable active identity must match the sequence being edited');
    await eventually(() => organizer.locator('#active-sequence-name').getAttribute('data-sequence-id'),
      (value) => value === (sequence?.id ?? ''), 'The gallery identity must match the editing binding');
    await eventually(() => organizer.locator('#sequence-select').inputValue(),
      (value) => value === (sequence?.id ?? ''), 'The sequence selector must show the active identity or unnamed placeholder');
    if (sequence) await eventually(() => organizer.locator('#active-sequence-name').textContent(),
      (text) => text.includes(sequence.name), 'The gallery must identify the active sequence separately from the dropdown');
  }
  async function assertActive(order, settings, sequence) {
    await waitForIds(organizer, order, 'The active sequence must display its selected image order');
    await eventually(() => organizer.evaluate(() => ({
      durationSeconds: Number(document.getElementById('duration').value), loop: document.getElementById('loop').checked,
      thumbnailSize: Number(document.getElementById('thumbnail-size').value),
    })), (value) => Object.entries(settings).every(([key, expected]) => value[key] === expected),
    'The active sequence must apply its playback and thumbnail preferences');
    if (order.length) await assertThumbnailSize(organizer, settings.thumbnailSize);
    else assert.equal(await organizer.locator('#launch').isDisabled(), true, 'An empty sequence cannot launch a slideshow');
    await assertBinding(sequence);
  }
  async function record(sequence, paths, settings) {
    return eventually(async () => (await store()).sequences.find((item) => item.id === sequence.id),
      (value) => value && JSON.stringify(value.filePaths) === JSON.stringify(paths)
        && Object.entries(settings).every(([key, expected]) => value[key] === expected),
      'Edits must automatically persist to the active named sequence');
  }
  async function delayCall(channel) {
    await application.evaluate(({ ipcMain }, channel) => {
      const handler = ipcMain._invokeHandlers.get(channel);
      if (typeof handler !== 'function') throw new Error('The sequence handler is unavailable');
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, async (...args) => {
        ipcMain.removeHandler(channel); ipcMain.handle(channel, handler);
        await new Promise((resolve) => setTimeout(resolve, 250));
        return handler(...args);
      });
    }, channel);
  }
  async function named(name, { empty = false, close = false } = {}) {
    await organizer.locator(empty ? '#new-sequence' : '#save-sequence').click();
    await organizer.locator('#sequence-save-dialog').waitFor({ state: 'visible' });
    await organizer.locator('#sequence-name').fill(name);
    if (close) await delayCall(empty ? 'slideshow:create-sequence' : 'slideshow:save-sequence');
    await organizer.locator('#sequence-save-confirm').click();
    if (close) await restart();
    else await organizer.locator('#sequence-save-dialog').waitFor({ state: 'hidden' });
    const sequence = (await list()).find((item) => item.name === name);
    assert.ok(sequence, 'The created sequence must appear in the durable catalogue');
    await assertBinding(sequence);
    return sequence;
  }
  async function remove(id) {
    await organizer.locator(`.image-card[data-image-id="${id}"]`).getByRole('button', { name: /^Remove / }).click();
  }
  async function load(sequence) { await select(sequence); }
  async function erase(sequence, { cancel = false, close = false } = {}) {
    await select(sequence);
    await organizer.locator('#delete-sequence').click();
    await organizer.locator('#sequence-delete-dialog').waitFor({ state: 'visible' });
    await organizer.locator(cancel ? '#sequence-delete-cancel' : '#sequence-delete-confirm').click();
    if (close) await restart();
    if (!cancel) await eventually(list, (items) => !items.some((item) => item.id === sequence.id), 'Deletion must persist');
  }
  async function makeMissing(file) {
    const moved = file + '.sequence-smoke-unavailable';
    await fs.rename(file, moved); missingFiles.set(file, moved);
  }
  async function repairFiles() {
    for (const [file, moved] of missingFiles) { await fs.rename(moved, file); missingFiles.delete(file); }
  }
  async function friendly(selector) {
    assert.doesNotMatch(await organizer.locator(selector).textContent(), /Error invoking remote method|slideshow:/i,
      'Sequence messages must show useful text without internal IPC details');
  }
  try {
    ({ application, organizer } = await launchApplication(userDataDirectory));
    await ready();
    assert.deepEqual(await list(), []);
    assert.equal(await organizer.locator('#update-sequence').count(), 0, 'Active sequences save automatically without an Update action');
    assert.equal(await organizer.locator('#load-sequence').count(), 0, 'Choosing a saved sequence must load directly without a separate Load action');
    assert.equal(await organizer.locator('#save-sequence').isEnabled(), true, 'Save as must also accept an empty lineup');
    const first = await named('Morning #1 \u2014 caf\u00e9', { empty: true, close: true });
    assert.equal(first.imageCount, 0);
    await record(first, [], { durationSeconds: 5, loop: true, thumbnailSize: 220 });
    await select(first);
    assert.equal(await organizer.locator('#play-sequence').isDisabled(), true);
    await load(first);
    await assertActive([], { durationSeconds: 5, loop: true, thumbnailSize: 220 }, first);
    await organizer.locator('#image-files').setInputFiles(filePaths.slice(0, 3));
    await waitForIds(organizer, ids.slice(0, 3), 'Adding files to an empty named sequence must populate it');
    await dragCardBefore(application, organizer, ids[2], ids[0]);
    const firstOrder = [ids[2], ids[0], ids[1]];
    await preferences(firstSettings);
    await restart(); // Pending reorder and range-input debounce must be flushed on close.
    await assertActive(firstOrder, firstSettings, first);
    const firstRecord = await record(first, [filePaths[2], filePaths[0], filePaths[1]], firstSettings);
    assert.equal(firstRecord.createdAt, first.createdAt);
    assert.ok(Date.parse(firstRecord.updatedAt) > Date.parse(first.updatedAt));

    const second = await named('Evening', { close: true });
    assert.notEqual(second.id, first.id, 'Save as must establish a separate active copy');
    await assertActive(firstOrder, firstSettings, second);
    assert.deepEqual((await store()).sequences.find((item) => item.id === first.id), firstRecord);
    await remove(ids[0]);
    await dragCardBefore(application, organizer, ids[1], ids[2]);
    await organizer.locator('#image-files').setInputFiles([filePaths[3]]);
    const secondOrder = [ids[1], ids[2], ids[3]];
    await waitForIds(organizer, secondOrder, 'An import must append to the active copy');
    await delayCall('slideshow:save-session');
    await preferences(secondSettings);
    await select(first); // Switch while the previous sequence still has queued/debounced saves.
    await assertActive(firstOrder, firstSettings, first);
    const secondRecord = await record(second, [filePaths[1], filePaths[2], filePaths[3]], secondSettings);
    assert.deepEqual((await store()).sequences.find((item) => item.id === first.id), firstRecord,
      'Switching must flush the previous sequence before loading the chosen saved state');
    const editedFirstSettings = { ...firstSettings, durationSeconds: 2.35, thumbnailSize: 235 };
    await preferences(editedFirstSettings);
    await record(first, [filePaths[2], filePaths[0], filePaths[1]], editedFirstSettings);
    assert.deepEqual((await store()).sequences.find((item) => item.id === second.id), secondRecord,
      'Edits after selecting a sequence must autosave only to the newly active sequence');
    await preferences(firstSettings);
    await record(first, [filePaths[2], filePaths[0], filePaths[1]], firstSettings);
    await delayCall('slideshow:load-sequence');
    await select(second);
    assert.equal(await organizer.locator('#sequence-select').isDisabled(), true, 'An in-flight selection load must prevent overlapping switches');
    await restart();
    await assertActive(secondOrder, secondSettings, second);
    await record(second, [filePaths[1], filePaths[2], filePaths[3]], secondSettings);
    await organizer.locator('#save-sequence').click();
    await organizer.locator('#sequence-name').fill(first.name);
    await organizer.locator('#sequence-save-confirm').click();
    await eventually(() => organizer.locator('#sequence-name-error').textContent(),
      (message) => /already|exists|unique|different/i.test(message), 'Duplicate names must show readable validation');
    await friendly('#sequence-name-error'); await friendly('#sequence-status');
    assert.equal((await list()).length, 2);
    await organizer.screenshot({ path: path.join(artifactDirectory, 'saved-sequence-dialog-smoke.png') });
    await organizer.locator('#sequence-save-cancel').click();
    await assertBinding(second);

    await load(first);
    await assertActive(firstOrder, firstSettings, first);
    await select(second);
    const created = application.waitForEvent('window');
    await organizer.locator('#play-sequence').click();
    const player = await created;
    await player.waitForLoadState('domcontentloaded');
    await eventually(() => player.locator('#slide-image').evaluate((image) => image.complete && image.naturalWidth > 0), Boolean,
      'Play saved must decode the selected active sequence');
    await player.keyboard.press('Space');
    const playback = await player.evaluate(() => window.slideshow.getPlayback());
    assert.deepEqual(playback.images.map((image) => image.id), secondOrder);
    assert.equal(playback.durationSeconds, secondSettings.durationSeconds);
    assert.equal(playback.loop, secondSettings.loop);
    const playerAccess = await player.evaluate(async ({ savedId, options }) => Promise.all([
      () => window.slideshow.listSequences(), () => window.slideshow.loadSequence(savedId),
      () => window.slideshow.deleteSequence(savedId), () => window.slideshow.saveSequence({ name: 'Player must not save', options }),
      () => window.slideshow.previewImage(options.orderedIds[0]),
      () => window.slideshow.createSequence({ name: 'Player must not create', settings: {
        durationSeconds: options.durationSeconds, loop: options.loop, thumbnailSize: options.thumbnailSize,
      } }),
    ].map(async (operation) => {
      try { await operation(); return false; } catch { return true; }
    })), { savedId: first.id, options: { orderedIds: secondOrder, ...secondSettings } });
    assert.ok(playerAccess.every(Boolean), 'The player must not access or mutate organizer sequences, including New');
    await escapePlayer(player, application);
    await assertActive(secondOrder, secondSettings, second);
    await delayCall('slideshow:load-sequence');
    let openedWhileClosing = false;
    application.on('window', () => { openedWhileClosing = true; });
    await organizer.locator('#play-sequence').click();
    await restart();
    assert.equal(openedWhileClosing, false, 'Closing during Play saved must not open another window');
    await assertActive(secondOrder, secondSettings, second);

    // Fail after the catalogue candidate is written, bypassing the UI's pre-save.
    const beforeFailedNew = await fs.readFile(cataloguePath, 'utf8');
    const sessionBeforeFailedNew = await fs.readFile(sessionPath, 'utf8');
    const mainPid = await application.evaluate(() => process.pid);
    const blockedSessionTemp = `${sessionPath}.${mainPid}.tmp`;
    await fs.mkdir(blockedSessionTemp);
    try {
      const failed = await organizer.evaluate(async (settings) => {
        try { await window.slideshow.createSequence({ name: 'Failed New must stay absent', settings }); return { rejected: false }; }
        catch (error) { return { rejected: true, message: error.message }; }
      }, secondSettings);
      assert.equal(failed.rejected, true, 'A failed autosession write must reject New');
      assert.match(failed.message, /could not save|settings/i);
      assert.equal(await fs.readFile(cataloguePath, 'utf8'), beforeFailedNew, 'Failed New must roll back its catalogue entry');
      assert.equal(await fs.readFile(sessionPath, 'utf8'), sessionBeforeFailedNew, 'Failed New must preserve the previous autosession');
    } finally { await fs.rmdir(blockedSessionTemp); }
    const recoveredSave = await organizer.evaluate((options) => window.slideshow.saveSession(options), {
      orderedIds: secondOrder, ...secondSettings,
    });
    assert.equal(recoveredSave.activeSequenceId, second.id, 'Failure recovery must retain the authoritative active binding in memory');
    assert.equal(await fs.readFile(cataloguePath, 'utf8'), beforeFailedNew);
    assert.equal((await list()).length, 2);
    await assertActive(secondOrder, secondSettings, second);

    const empty = await named('Start fresh', { empty: true });
    await assertActive([], secondSettings, empty);
    assert.deepEqual((await session()).filePaths, [], 'New must clear the imported inventory as well as the selection');
    await preferences(emptySettings);
    await delayCall('slideshow:add-images');
    await organizer.locator('#image-files').setInputFiles([filePaths[3]]);
    await restart(); // Close while the native-backed file import is still queued.
    await assertActive([ids[3]], emptySettings, empty);
    await record(empty, [filePaths[3]], emptySettings);
    await delayCall('slideshow:save-session');
    await remove(ids[3]);
    assert.equal(await organizer.locator('#play-sequence').isDisabled(), true,
      'Removing the final image must disable Play before its debounced catalogue update');
    await restart();
    await assertActive([], emptySettings, empty);
    await record(empty, [], emptySettings);
    await load(empty);
    await assertActive([], emptySettings, empty);
    await select(empty);
    assert.equal(await organizer.locator('#play-sequence').isDisabled(), true);
    await organizer.locator('#reset-order').click();
    assert.equal(await organizer.locator('#play-sequence').isEnabled(), true,
      'Restoring the imported selection must enable Play before its metadata debounce');
    await waitForIds(organizer, [ids[3]], 'Reset must restore the last excluded original');
    await remove(ids[3]);
    assert.equal(await organizer.locator('#play-sequence').isDisabled(), true);
    await record(empty, [], emptySettings);
    const emptyCopy = await named('Empty copy', { close: true });
    await record(emptyCopy, [], emptySettings);
    await assertActive([], emptySettings, emptyCopy);
    await erase(emptyCopy, { cancel: true });
    await assertBinding(emptyCopy);
    assert.ok((await list()).some((item) => item.id === emptyCopy.id));
    await erase(emptyCopy, { close: true });
    await assertBinding(null);
    const detachedCatalogue = await fs.readFile(cataloguePath, 'utf8');
    await organizer.locator('#image-files').setInputFiles([filePaths[3]]);
    await waitForIds(organizer, [ids[3]], 'A detached lineup must remain editable');
    const detachedSettings = { durationSeconds: 4, loop: false, thumbnailSize: 265 };
    await preferences(detachedSettings);
    await restart();
    await assertActive([ids[3]], detachedSettings, null);
    assert.equal(await fs.readFile(cataloguePath, 'utf8'), detachedCatalogue, 'Edits after deleting the active sequence must not recreate it or change another entry');

    // A failed choice must reset to the placeholder so the same name can be retried.
    await makeMissing(filePaths[0]); await makeMissing(filePaths[1]); await makeMissing(filePaths[2]);
    await select(first);
    await eventually(() => organizer.locator('#alert').isVisible(), Boolean, 'Unavailable originals must report a failed selection');
    await assertActive([ids[3]], detachedSettings, null);
    assert.equal(await fs.readFile(cataloguePath, 'utf8'), detachedCatalogue);
    await repairFiles();
    await load(first);
    await assertActive(firstOrder, firstSettings, first);
    await erase(second);
    await assertActive(secondOrder, secondSettings, null);
    await load(first);
    await assertActive(firstOrder, firstSettings, first);
    await load(empty);
    await assertActive([], emptySettings, empty);
    await makeMissing(filePaths[0]);
    await load(first);
    await assertActive([ids[2], ids[1]], firstSettings, first);
    await eventually(() => organizer.locator('#sequence-status').textContent(),
      (message) => /missing|unavailable|could not|not available/i.test(message), 'A partial load must explain missing originals');
    const passiveCatalogue = await fs.readFile(cataloguePath, 'utf8');
    await restart();
    await assertActive([ids[2], ids[1]], firstSettings, first);
    assert.equal(await fs.readFile(cataloguePath, 'utf8'), passiveCatalogue, 'Passive close/reopen must not discard missing references or change catalogue timestamps');
    await preferences(recoverySettings);
    await record(first, [filePaths[2], filePaths[0], filePaths[1]], recoverySettings);
    await dragCardBefore(application, organizer, ids[1], ids[2]);
    await record(first, [filePaths[0], filePaths[1], filePaths[2]], recoverySettings);
    await remove(ids[2]);
    await record(first, [filePaths[0], filePaths[1]], recoverySettings);
    await organizer.locator('#image-files').setInputFiles([filePaths[3]]);
    await waitForIds(organizer, [ids[1], ids[3]], 'Available edits must remain possible while another original is missing');
    const repairPaths = [filePaths[0], filePaths[1], filePaths[3]];
    await record(first, repairPaths, recoverySettings);
    await makeMissing(filePaths[1]); await makeMissing(filePaths[2]); await makeMissing(filePaths[3]);
    await restart();
    await assertActive([], recoverySettings, first);
    await preferences(repairedSettings);
    await record(first, repairPaths, repairedSettings);
    await restart();
    await assertActive([], repairedSettings, first);
    const offlineCopy = await named('Offline empty copy', { close: true });
    await assertActive([], repairedSettings, offlineCopy);
    assert.deepEqual((await session()).filePaths, [], 'Saving an empty copy must not inherit another sequence\'s deferred unavailable inventory');
    await record(offlineCopy, [], repairedSettings);
    const beforeFailure = await fs.readFile(sessionPath, 'utf8');
    const catalogueBeforeFailure = await fs.readFile(cataloguePath, 'utf8');
    if (await organizer.locator('#alert').isVisible()) await organizer.locator('#dismiss-alert').click();
    await select(first);
    await eventually(() => organizer.locator('#alert').evaluate((alert) => ({ message: alert.textContent, visible: !alert.hidden })),
      (alert) => alert.visible && /missing|unavailable|could not|not available|no.*image/i.test(alert.message), 'A nonempty all-missing choice must report an error');
    await friendly('#alert'); await friendly('#sequence-status');
    await assertActive([], repairedSettings, offlineCopy);
    assert.equal(await fs.readFile(sessionPath, 'utf8'), beforeFailure, 'A failed selection must preserve the active autosession');
    assert.equal(await fs.readFile(cataloguePath, 'utf8'), catalogueBeforeFailure);
    await repairFiles();
    const repairedOrder = [ids[0], ids[1], ids[3]];
    await select(first);
    await assertActive(repairedOrder, repairedSettings, first);
    await select(offlineCopy);
    await assertActive([], repairedSettings, offlineCopy);
    await restart();
    await assertActive([], repairedSettings, offlineCopy);
    await load(first);
    await assertActive(repairedOrder, repairedSettings, first);
    await erase(offlineCopy);
    await assertActive([], repairedSettings, null);
    await select(empty);
    await assertActive([], emptySettings, empty);
    assert.equal(await organizer.locator('#play-sequence').isDisabled(), true);
    await organizer.screenshot({ path: path.join(artifactDirectory, 'saved-empty-sequence-smoke.png') });
    await erase(empty);
    await assertActive([], emptySettings, null);
    await select(first);
    await assertActive(repairedOrder, repairedSettings, first);
    await organizer.screenshot({ path: path.join(artifactDirectory, 'saved-sequences-smoke.png') });
    const finalSettings = { ...repairedSettings, durationSeconds: 3.75 };
    await preferences(finalSettings);
    await restart();
    await assertActive(repairedOrder, finalSettings, first);
    await record(first, repairPaths, finalSettings);
    assert.deepEqual((await list()).map((item) => item.id), [first.id]);
    await closeOrganizerNormally(application, organizer); application = undefined;
    await assertNoThumbnails(userDataDirectory);
  } catch (error) {
    if (organizer && !organizer.isClosed()) await organizer.screenshot({ path: path.join(artifactDirectory, 'saved-sequences-smoke-failure.png') }).catch(() => {});
    throw error;
  } finally {
    await repairFiles();
    if (application) await application.close().catch(() => {});
  }
}

async function assertRestoreDisablesSize(application, organizer, savedSize) {
  // Delay only the isolated test app's restore reply so this cannot depend on disk speed.
  await application.evaluate(({ ipcMain }) => {
    const channel = 'slideshow:restore-session';
    const handler = ipcMain._invokeHandlers.get(channel);
    if (typeof handler !== 'function') throw new Error('Could not instrument the existing restore handler');
    const hook = { handler, started: false, release: null };
    globalThis.__stillframeSmokeRestore = hook;
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (...args) => {
      const restored = await handler(...args);
      hook.started = true;
      await new Promise((resolve) => { hook.release = resolve; });
      return restored;
    });
  });
  try {
    await organizer.reload({ waitUntil: 'domcontentloaded' });
    await eventually(() => application.evaluate(() => globalThis.__stillframeSmokeRestore.started), Boolean,
      'The reload must reach the delayed restore response');
    assert.equal(await organizer.locator('#thumbnail-size').isDisabled(), true,
      'Thumbnail edits must be disabled until startup restoration completes');
    await application.evaluate(() => globalThis.__stillframeSmokeRestore.release());
    await eventually(() => organizer.locator('#thumbnail-size').isEnabled(), Boolean, 'Restoration must re-enable the size slider');
    assert.equal(await organizer.locator('#thumbnail-size').inputValue(), String(savedSize), 'Delayed restoration must retain the saved size');
  } finally {
    await application.evaluate(({ ipcMain }) => {
      const hook = globalThis.__stillframeSmokeRestore;
      hook.release?.();
      ipcMain.removeHandler('slideshow:restore-session');
      ipcMain.handle('slideshow:restore-session', hook.handler);
      delete globalThis.__stillframeSmokeRestore;
    });
  }
}

async function snapshotDirectory(directory) {
  const entries = [];
  async function visit(current) {
    const children = await fs.readdir(current, { withFileTypes: true });
    for (const child of children) {
      const fullPath = path.join(current, child.name);
      const relative = path.relative(directory, fullPath);
      if (child.isDirectory()) { entries.push({ path: relative, directory: true }); await visit(fullPath); }
      else if (child.isFile()) {
        const [data, stat] = await Promise.all([fs.readFile(fullPath), fs.stat(fullPath)]);
        entries.push({ path: relative, sha256: crypto.createHash('sha256').update(data).digest('hex'), size: stat.size, modified: stat.mtimeMs });
      }
    }
  }
  await visit(directory);
  return entries.sort((a, b) => a.path.localeCompare(b.path));
}

async function assertNoThumbnails(userDataDirectory) {
  const files = await snapshotDirectory(userDataDirectory);
  const thumbnailFiles = files.filter((file) => !file.directory && (/\.(?:png|jpe?g|webp|gif|bmp|avif|ico)$/i.test(file.path) || /thumbnail|thumbs/i.test(file.path)));
  assert.deepEqual(thumbnailFiles, [], 'The app must not create thumbnail image files in user data');
}

async function playerState(player) {
  return player.evaluate(() => ({
    index: Number(document.body.dataset.slideIndex),
    loading: document.body.dataset.playbackState === 'loading',
    paused: ['paused', 'ended'].includes(document.body.dataset.playbackState),
    ended: document.body.dataset.playbackState === 'ended',
  }));
}

async function waitForIndex(player, index) {
  await eventually(() => playerState(player), (state) => state.index === index && !state.loading, `Expected loaded slide index ${index}`);
}

async function assertControlsHidden(player, description) {
  await eventually(
    () => player.locator('#controls').evaluate((bar) => {
      const style = getComputedStyle(bar);
      return bar.classList.contains('hidden') && Number(style.opacity) <= 0.01
        && style.visibility === 'hidden' && style.pointerEvents === 'none';
    }),
    Boolean,
    description,
  );
}

async function assertControlsVisible(player, description, timeout = 10000) {
  await eventually(
    () => player.locator('#controls').evaluate((bar) => {
      const style = getComputedStyle(bar);
      return !bar.classList.contains('hidden') && Number(style.opacity) >= 0.99
        && style.visibility === 'visible' && style.pointerEvents !== 'none';
    }),
    Boolean,
    description,
    timeout,
  );
}

async function assertPauseCue(player, visible, description, timeout = 10000) {
  await eventually(() => player.locator('#pause-cue').evaluate((cue) => {
    const style = getComputedStyle(cue);
    return { visible: !cue.hidden && style.visibility !== 'hidden' && Number(style.opacity) >= .99,
      hidden: cue.hidden || style.visibility === 'hidden' || Number(style.opacity) <= .01 };
  }), (cue) => visible ? cue.visible : cue.hidden, description, timeout);
}

async function revealAndExerciseTopBar(player, application) {
  await player.evaluate(() => {
    window.__smokePointerTrace = [];
    const record = (event) => {
      window.__smokePointerTrace.push({ type: event.type, x: event.clientX, y: event.clientY, focused: document.hasFocus() });
      if (window.__smokePointerTrace.length > 40) window.__smokePointerTrace.shift();
    };
    document.addEventListener('mousemove', record, true);
    document.addEventListener('mouseleave', record);
    window.addEventListener('blur', record);
  });
  const viewport = await player.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  for (let attempt = 0; ; attempt++) {
    await player.evaluate(() => { window.__smokePointerTrace = []; });
    await application.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.getURL().endsWith('/player.html'));
      window.focus(); window.webContents.focus();
    });
    await eventually(() => player.evaluate(() => document.hasFocus()), Boolean, 'The test player must have native focus for pointer controls');
    await player.mouse.move(viewport.width / 2, viewport.height / 2);
    await player.mouse.move(viewport.width / 2, 12);
    try {
      await assertControlsVisible(player, 'Moving near the top must reveal the slideshow bar', 1200);
      break;
    } catch (error) {
      const trace = await player.evaluate(() => window.__smokePointerTrace);
      // Native focus/leave events can invalidate a delivered test move. Retry only those cases.
      if (attempt < 2 && trace.some((event) => event.type === 'blur' || event.type === 'mouseleave')) continue;
      throw new Error(`${error.message}. Native pointer trace: ${JSON.stringify(trace)}`, { cause: error });
    }
  }
  const bounds = await player.locator('#controls').boundingBox();
  assert.ok(bounds && bounds.y >= 0 && bounds.y <= 64 && bounds.y + bounds.height < viewport.height / 2,
    'The revealed slideshow bar must sit at the top of the viewport');
  await player.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height - 8);
  await assertControlsVisible(player, 'Hovering inside the bar must keep it visible');
  await player.locator('#toggle-play').click();
  await eventually(() => playerState(player), (state) => !state.paused, 'The revealed Resume button must work');
  await assertPauseCue(player, false, 'The Resume button must immediately clear a pause cue', 700);
  await assertControlsVisible(player, 'Clicking a bar control must keep the bar visible');
  await player.locator('#toggle-play').click();
  await eventually(() => playerState(player), (state) => state.paused, 'The revealed Pause button must work');
  await assertPauseCue(player, true, 'The Pause button must briefly show Paused');
  await player.locator('#toggle-play').click();
  await eventually(() => playerState(player), (state) => !state.paused, 'The bar must resume playback while its pause cue is showing');
  await assertPauseCue(player, false, 'Resuming must cancel the pause cue without waiting for its timeout', 700);
  await player.locator('#toggle-play').click();
  await eventually(() => playerState(player), (state) => state.paused, 'The bar must pause again for navigation checks');
  await assertPauseCue(player, true, 'A subsequent pause must show the cue again');
  await player.locator('#next').click();
  await waitForIndex(player, 1);
  await assertControlsVisible(player, 'The bar must stay visible while clicking Next');
  await player.locator('#previous').click();
  await waitForIndex(player, 0);
  await assertControlsVisible(player, 'The bar must stay visible while clicking Previous');
  return viewport;
}

async function assertPlayerFitsViewport(player) {
  const layout = await player.evaluate(() => {
    const stage = document.getElementById('stage').getBoundingClientRect();
    const image = document.getElementById('slide-image').getBoundingClientRect();
    return {
      viewport: { width: innerWidth, height: innerHeight },
      stage: { x: stage.x, y: stage.y, width: stage.width, height: stage.height },
      image: { x: image.x, y: image.y, right: image.right, bottom: image.bottom, width: image.width, height: image.height },
      fit: getComputedStyle(document.getElementById('slide-image')).objectFit,
      natural: { width: document.getElementById('slide-image').naturalWidth, height: document.getElementById('slide-image').naturalHeight },
      background: { html: getComputedStyle(document.documentElement).backgroundColor, body: getComputedStyle(document.body).backgroundColor, stage: getComputedStyle(document.getElementById('stage')).backgroundColor },
    };
  });
  assert.ok(Math.abs(layout.stage.x) <= 1 && Math.abs(layout.stage.y) <= 1, 'The fullscreen stage must start at the viewport origin');
  assert.ok(Math.abs(layout.stage.width - layout.viewport.width) <= 1 && Math.abs(layout.stage.height - layout.viewport.height) <= 1, 'The fullscreen stage must match the viewport');
  assert.ok(layout.image.width > 0 && layout.image.height > 0, 'The loaded slide must have a visible image box');
  assert.ok(layout.image.x >= -1 && layout.image.y >= -1 && layout.image.right <= layout.viewport.width + 1 && layout.image.bottom <= layout.viewport.height + 1, `The image box must stay within the viewport to prevent clipping: ${JSON.stringify(layout)}`);
  assert.equal(layout.fit, 'contain', 'Slides must preserve their complete image within the viewport');
  assert.deepEqual(layout.natural, fixtureSize, 'The actual fixture dimensions must decode correctly');
  console.log(`Fullscreen layout: ${JSON.stringify(layout)}`);
  return layout;
}

async function escapePlayer(player, application) {
  const closed = player.waitForEvent('close');
  // The main process closes on keydown; Playwright may be unable to send keyup.
  await player.keyboard.press('Escape').catch((error) => {
    if (!/has been closed/.test(error.message)) throw error;
  });
  await closed;
  await eventually(() => application.windows().length, (count) => count === 1, 'Escape must close playback and keep the organizer');
}

async function main() {
  const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'stillframe-smoke-'));
  const sourceDirectory = path.join(temporaryDirectory, 'originals');
  const primaryDirectory = path.join(sourceDirectory, 'Photos #100% étude');
  const secondaryDirectory = path.join(sourceDirectory, 'A different folder');
  const legacyDirectory = path.join(sourceDirectory, 'Legacy folder');
  const placementDirectory = path.join(sourceDirectory, 'Placement originals');
  const userDataDirectory = path.join(temporaryDirectory, 'user-data');
  const legacyUserDataDirectory = path.join(temporaryDirectory, 'legacy-user-data');
  const unavailableUserDataDirectory = path.join(temporaryDirectory, 'unavailable-user-data');
  const placementUserDataDirectory = path.join(temporaryDirectory, 'placement-user-data');
  const sequenceUserDataDirectory = path.join(temporaryDirectory, 'sequence-user-data');
  const previewUserDataDirectory = path.join(temporaryDirectory, 'preview-user-data');
  let application;
  let organizer;
  try {
    await fs.mkdir(primaryDirectory, { recursive: true });
    await fs.mkdir(secondaryDirectory);
    await fs.mkdir(legacyDirectory);
    await fs.mkdir(placementDirectory);
    await fs.mkdir(artifactDirectory, { recursive: true });
    for (const name of [...expectedNames].reverse()) {
      await fs.writeFile(path.join(primaryDirectory, name), png);
      await fs.writeFile(path.join(legacyDirectory, name), png);
    }
    await fs.writeFile(path.join(secondaryDirectory, expectedNames[0]), makeFixturePng(portraitSize.width, portraitSize.height));
    const unsupportedPath = path.join(primaryDirectory, 'not-an-image.txt');
    await fs.writeFile(unsupportedPath, 'This must be skipped without changing the source.');
    await fs.mkdir(path.join(primaryDirectory, 'subfolder'));
    await fs.writeFile(path.join(primaryDirectory, 'subfolder', 'never-imported.png'), png);
    const placementPaths = [];
    for (let index = 0; index < 10; index++) {
      const file = path.join(placementDirectory, `placement ${index + 1}.png`);
      await fs.writeFile(file, index === 1 ? makeFixturePng(portraitSize.width, portraitSize.height) : png);
      placementPaths.push(await fs.realpath(file));
    }
    const sourceBefore = await snapshotDirectory(sourceDirectory);
    const primaryPaths = await Promise.all(expectedNames.map((name) => fs.realpath(path.join(primaryDirectory, name))));
    const secondaryPath = await fs.realpath(path.join(secondaryDirectory, expectedNames[0]));
    const imageId = (filePath) => crypto.createHash('sha256').update(process.platform === 'win32' ? path.resolve(filePath).toLowerCase() : path.resolve(filePath)).digest('hex');
    const primaryIds = primaryPaths.map(imageId);
    const secondaryId = imageId(secondaryPath);

    ({ application, organizer } = await launchApplication(userDataDirectory));
    assert.match(await organizer.title(), /Stillframe/);
    assert.equal(await organizer.locator('#launch').isDisabled(), true);
    await eventually(() => organizer.locator('#thumbnail-size').isEnabled(), Boolean, 'Fresh preferences must finish restoring');
    assert.equal(await organizer.locator('#thumbnail-size').inputValue(), '220');
    // Preferences must save before the first import, including non-round integer sizes.
    await setThumbnailSize(organizer, 225);
    await organizer.locator('#duration').fill('7.5');
    await organizer.locator('#loop').uncheck();
    await closeOrganizerNormally(application, organizer);
    application = undefined;
    ({ application, organizer } = await launchApplication(userDataDirectory));
    await eventually(() => organizer.locator('#thumbnail-size').isEnabled(), Boolean, 'Empty collection preferences must restore');
    assert.deepEqual(await cardIds(organizer), []);
    assert.equal(await organizer.locator('#thumbnail-size').inputValue(), '225');
    assert.equal(await organizer.locator('#duration').inputValue(), '7.5');
    assert.equal(await organizer.locator('#loop').isChecked(), false);
    const emptySession = JSON.parse(await fs.readFile(path.join(userDataDirectory, 'slideshow-session.json'), 'utf8'));
    assert.deepEqual(emptySession.filePaths, []);
    assert.deepEqual(emptySession.orderedIds, []);
    assert.equal(emptySession.thumbnailSize, 225);
    await assertRestoreDisablesSize(application, organizer, 225);
    // setInputFiles uses DOM.setFileInputFiles: these Files retain their real paths.
    await organizer.locator('#image-files').setInputFiles([primaryPaths[1], primaryPaths[0]]);
    await waitForIds(organizer, [primaryIds[1], primaryIds[0]], 'The native file input must import individual originals in selected order');
    assert.deepEqual(await filenames(organizer), [expectedNames[1], expectedNames[0]]);
    const selectedDimensions = await assertThumbnailSize(organizer, 225);

    // A separate native-backed input feeds external DragEvents through DataTransfer.
    // The same filename in another directory must remain a distinct image.
    const mixedDrop = [primaryPaths[2], secondaryPath, unsupportedPath, primaryPaths[1]];
    await dropFiles(organizer, mixedDrop);
    const importedIds = [primaryIds[1], primaryIds[0], primaryIds[2], secondaryId];
    await waitForIds(organizer, importedIds, 'External file drops must append valid new images and skip duplicate/unsupported inputs');
    assert.equal(await organizer.locator('#import-feedback').getAttribute('data-added-count'), '2');
    assert.equal(await organizer.locator('#import-feedback').getAttribute('data-skipped-count'), '2');
    assert.equal(new Set(await cardIds(organizer)).size, 4);
    assert.equal((await filenames(organizer)).filter((name) => name === expectedNames[0]).length, 2);
    await eventually(
      () => organizer.locator('.image-card img').evaluateAll((images) => images.length === 4 && images.every((image) => image.complete && image.naturalWidth > 0)),
      Boolean,
      'All previews must load directly from the original images',
    );
    const previewOriginalSizes = await organizer.locator('.image-card img').evaluateAll((images) => images.map((image) => [image.naturalWidth, image.naturalHeight]));
    assert.deepEqual(previewOriginalSizes, [[320, 240], [320, 240], [320, 240], [portraitSize.width, portraitSize.height]],
      'Thumbnail sizing must be exercised with originals of different aspect ratios');
    await assertThumbnailSize(organizer, 225, selectedDimensions);
    await setThumbnailSize(organizer, 160);
    await assertThumbnailSize(organizer, 160);
    await setThumbnailSize(organizer, 360);
    await assertThumbnailSize(organizer, 360);
    await setThumbnailSize(organizer, 225);
    await resizeOrganizer(application, organizer, 900, 640);
    await assertThumbnailSize(organizer, 225, selectedDimensions);
    await resizeOrganizer(application, organizer, 1280, 860);
    await assertThumbnailSize(organizer, 225, selectedDimensions);
    // This direct bridge probe bypasses the UI's pre-import save flush.
    await eventually(() => organizer.locator('#save-status').textContent(), (status) => /saved/i.test(status),
      'The chosen size must finish saving before the direct duplicate-import probe');
    const duplicateResult = await organizer.evaluate(() => window.slideshow.addFiles(Array.from(document.getElementById('smoke-native-files').files)));
    assert.equal(duplicateResult.addedCount, 0);
    assert.equal(duplicateResult.skippedCount, mixedDrop.length);
    assert.equal(duplicateResult.images.length, 4);
    assert.deepEqual(duplicateResult.orderedIds, importedIds);
    assert.equal(duplicateResult.thumbnailSize, 225, 'Duplicate imports must preserve the selected thumbnail size');
    assert.equal(duplicateResult.images.every((image) => image.src.startsWith('slideshow-media://image/')), true);
    await assert.rejects(
      organizer.evaluate(() => window.slideshow.launch({ orderedIds: [], durationSeconds: 1, loop: false })),
      /image|empty|order/i,
      'An empty selection must not open playback',
    );

    await organizer.locator('.image-card').nth(3).dragTo(organizer.locator('.image-card').nth(0), {
      sourcePosition: { x: 55, y: 80 }, targetPosition: { x: 55, y: 80 },
    });
    assert.deepEqual(await cardIds(organizer), [secondaryId, ...importedIds.slice(0, 3)], 'Internal dragging must reorder rather than import images');
    await organizer.locator('#reset-order').click();
    const naturalIds = [primaryIds[0], secondaryId, primaryIds[1], primaryIds[2]];
    assert.deepEqual(await cardIds(organizer), naturalIds, 'Reset must restore natural filename order with stable ties');
    assert.equal(await organizer.locator('.move-button, .move-buttons, [data-action="earlier"], [data-action="later"]').count(), 0,
      'Workspace reordering must use dragging without earlier/later buttons');
    assert.doesNotMatch(await organizer.locator('#collection-hint').textContent(), /earlier|later|arrows/i,
      'The workspace hint must describe the available drag interaction');
    await dragCardBefore(application, organizer, primaryIds[2], primaryIds[0]);
    const chosenIds = [primaryIds[2], ...naturalIds.slice(0, 3)];
    assert.deepEqual(await cardIds(organizer), chosenIds, 'Dragging must change actual playback order');
    await assertThumbnailSize(organizer, 225, selectedDimensions);
    await organizer.locator('#duration').fill('0');
    assert.equal(await organizer.locator('#launch').isDisabled(), true, 'Invalid duration must prevent launch');
    await organizer.locator('#duration').fill('1.25');
    await organizer.locator('#duration').blur();
    await organizer.locator('#loop').uncheck();
    await eventually(() => organizer.locator('#save-status').textContent(), (status) => /saved/i.test(status), 'Import and organizer preferences must finish saving');
    await organizer.screenshot({ path: path.join(artifactDirectory, 'organizer-smoke.png') });

    const player = await openPlayer(application, organizer);
    await assertControlsHidden(player, 'Slideshow controls must start hidden');
    const initialViewport = await player.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    await player.mouse.move(initialViewport.width / 2, initialViewport.height / 2);
    await assertControlsHidden(player, 'Moving through the center must not reveal the slideshow bar');
    await player.mouse.move(initialViewport.width / 2, initialViewport.height - 10);
    await assertControlsHidden(player, 'Moving near the bottom must not reveal the slideshow bar');
    await waitForIndex(player, 1);
    await assertControlsHidden(player, 'Automatic slide changes must not reveal the slideshow bar');
    const pausedAt = Date.now();
    await player.keyboard.press('Space');
    await eventually(() => playerState(player), (state) => state.paused, 'Space must pause playback');
    await assertPauseCue(player, true, 'Space must briefly show Paused');
    assert.match(await player.locator('#pause-cue').textContent(), /paused/i);
    assert.equal(await player.locator('#pause-cue').evaluate((cue) => getComputedStyle(cue).pointerEvents), 'none');
    await assertControlsHidden(player, 'Keyboard pause must not reveal the slideshow bar');
    const pausedIndex = (await playerState(player)).index;
    await player.screenshot({ path: path.join(artifactDirectory, 'player-paused-smoke.png') });
    await assertPauseCue(player, false, 'The pause cue must disappear while playback stays paused', 3000);
    assert.ok(Date.now() - pausedAt >= 1000, 'The pause cue must remain long enough to be noticed');
    assert.deepEqual(await playerState(player), { index: pausedIndex, loading: false, paused: true, ended: false });
    await assertControlsHidden(player, 'The disappearing pause cue must leave toolbar visibility unchanged');
    await player.keyboard.press('ArrowLeft');
    await waitForIndex(player, 0);
    await assertControlsHidden(player, 'Keyboard navigation must not reveal the slideshow bar');
    const playback = await player.evaluate(() => window.slideshow.getPlayback());
    assert.deepEqual(playback.images.map((image) => image.id), chosenIds);
    assert.equal(playback.durationSeconds, 1.25);
    assert.equal(playback.loop, false);
    await eventually(
      () => application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((window) => window.webContents.getURL().endsWith('/player.html') && window.isVisible() && window.isFullScreen())),
      Boolean,
      'Playback must use a visible native fullscreen window',
    );
    assert.equal(await player.locator('#slide-image').getAttribute('src'), playback.images[0].src);
    const playerLayout = await assertPlayerFitsViewport(player);
    await fs.writeFile(path.join(artifactDirectory, 'player-smoke-layout.json'), JSON.stringify(playerLayout, null, 2));
    const playerViewport = await revealAndExerciseTopBar(player, application);
    await player.screenshot({ path: path.join(artifactDirectory, 'player-smoke.png') });
    await player.mouse.move(playerViewport.width / 2, playerViewport.height / 2);
    await assertControlsHidden(player, 'Moving away from the top and bar must hide controls again');
    await assertPauseCue(player, false, 'A button-triggered cue must also disappear without resuming playback', 3000);
    await player.screenshot({ path: path.join(artifactDirectory, 'player-hidden-smoke.png') });
    await player.waitForTimeout(1450);
    await waitForIndex(player, 0);
    await player.keyboard.press('ArrowRight');
    await waitForIndex(player, 1);
    await assertControlsHidden(player, 'Keyboard Next must leave controls hidden');
    assert.equal(await player.locator('#slide-image').getAttribute('src'), playback.images[1].src);
    await player.keyboard.press('ArrowLeft');
    await waitForIndex(player, 0);
    await assertControlsHidden(player, 'Keyboard Previous must leave controls hidden');
    const resumedAt = Date.now();
    await player.keyboard.press('Space');
    await eventually(() => playerState(player), (state) => !state.paused, 'Space must resume playback');
    await assertPauseCue(player, false, 'Space resume must leave no pause cue', 700);
    await waitForIndex(player, 1);
    const firstInterval = Date.now() - resumedAt;
    assert.ok(firstInterval >= 950 && firstInterval < 3500, 'Configured 1.25-second interval must control advancement; observed ' + firstInterval + ' ms');
    await waitForIndex(player, 2);
    await waitForIndex(player, 3);
    await eventually(() => playerState(player), (state) => state.ended && state.paused && state.index === 3, 'Non-looping playback must stop on its final image');
    await assertPauseCue(player, false, 'Completing playback must not show a transient pause cue');
    await assertControlsHidden(player, 'Completing playback must not reveal the slideshow bar');
    await escapePlayer(player, application);

    await organizer.locator('#loop').check();
    const loopingPlayer = await openPlayer(application, organizer);
    await assertControlsHidden(loopingPlayer, 'A fresh looping slideshow must also start with hidden controls');
    await loopingPlayer.keyboard.press('Space');
    await eventually(() => playerState(loopingPlayer), (state) => state.paused, 'Loop test must pause first');
    for (let index = 0; index < 3; index++) await loopingPlayer.keyboard.press('ArrowRight');
    await waitForIndex(loopingPlayer, 3);
    await loopingPlayer.keyboard.press('Space');
    await waitForIndex(loopingPlayer, 0);
    assert.equal((await playerState(loopingPlayer)).ended, false);
    await assertControlsHidden(loopingPlayer, 'Looping and keyboard navigation must not reveal the slideshow bar');
    await escapePlayer(loopingPlayer, application);
    await assertThumbnailSize(organizer, 225, selectedDimensions);

    await application.close();
    application = undefined;
    ({ application, organizer } = await launchApplication(userDataDirectory));
    await waitForIds(organizer, chosenIds, 'Imported originals and saved order must survive restart');
    assert.equal(await organizer.locator('#duration').inputValue(), '1.25');
    assert.equal(await organizer.locator('#loop').isChecked(), true);
    await assertThumbnailSize(organizer, 225, selectedDimensions);

    // Close before the debounced save runs; removals, moves, and duration must flush.
    const excludedId = chosenIds[1];
    await organizer.locator('.image-card').nth(1).getByRole('button', { name: /^Remove / }).click();
    await dragCardBefore(application, organizer, chosenIds[3], chosenIds[2]);
    const survivingIds = [chosenIds[0], chosenIds[3], chosenIds[2]];
    assert.deepEqual(await cardIds(organizer), survivingIds);
    await organizer.locator('#duration').fill('2.5');
    await setThumbnailSize(organizer, 287);
    await closeOrganizerNormally(application, organizer);
    application = undefined;
    ({ application, organizer } = await launchApplication(userDataDirectory));
    await waitForIds(organizer, survivingIds, 'Excluded images must stay excluded and immediate-close order must persist');
    assert.equal(await organizer.locator('#duration').inputValue(), '2.5');
    const resizedDimensions = await assertThumbnailSize(organizer, 287);
    await fs.access(primaryPaths[0]);
    await dropFiles(organizer, [primaryPaths[0]]);
    await waitForIds(organizer, [...survivingIds, excludedId], 'Re-dropping an excluded original must append it to the selection');
    assert.equal(await organizer.locator('#import-feedback').getAttribute('data-added-count'), '1');
    assert.equal(await organizer.locator('#import-feedback').getAttribute('data-skipped-count'), '0');
    await assertThumbnailSize(organizer, 287, resizedDimensions);

    for (let count = 0; count < 4; count++) {
      await organizer.locator('.image-card').first().getByRole('button', { name: /^Remove / }).click();
    }
    assert.deepEqual(await cardIds(organizer), []);
    assert.equal(await organizer.locator('#launch').isDisabled(), true);
    assert.equal(await organizer.locator('#drop-zone').evaluate((zone) => zone.classList.contains('is-empty')), true);
    assert.equal(await organizer.locator('#thumbnail-size').inputValue(), '287', 'Excluding every image must retain the chosen size');
    await organizer.locator('#reset-order').click();
    assert.deepEqual(await cardIds(organizer), naturalIds, 'Reset must restore the full imported collection after all images are excluded');
    await assertThumbnailSize(organizer, 287, resizedDimensions);

    // Moved originals must report a readable error and permit navigating onwards.
    const temporarilyMissing = primaryPaths[0];
    await fs.rename(temporarilyMissing, temporarilyMissing + '.moved');
    await application.evaluate(({ session }) => session.defaultSession.clearCache());
    const missingPlayer = await openPlayer(application, organizer, { awaitImage: false });
    await missingPlayer.keyboard.press('Space');
    await eventually(
      () => missingPlayer.locator('#slide-message').textContent(),
      (message) => message.includes('Could not open ' + expectedNames[0]),
      'A missing original must show a readable playback error',
    );
    await missingPlayer.keyboard.press('ArrowRight');
    await waitForIndex(missingPlayer, 1);
    assert.equal(await missingPlayer.locator('#slide-image').evaluate((image) => !image.hidden && image.complete && image.naturalWidth === 180 && image.naturalHeight === 270), true);
    await escapePlayer(missingPlayer, application);
    await fs.rename(temporarilyMissing + '.moved', temporarilyMissing);
    await closeOrganizerNormally(application, organizer);
    application = undefined;
    await verifyWindowPersistence(userDataDirectory);
    await assertNoThumbnails(userDataDirectory);
    await verifyGalleryInsertion(placementUserDataDirectory, placementPaths, unsupportedPath);
    await verifySavedSequences(sequenceUserDataDirectory, placementPaths.slice(0, 4));
    await verifyImagePreview(previewUserDataDirectory, placementPaths);

    // Existing folder sessions migrate once without reintroducing excluded files.
    await fs.mkdir(legacyUserDataDirectory);
    const legacyCanonical = await fs.realpath(legacyDirectory);
    const legacyPaths = expectedNames.map((name) => path.join(legacyCanonical, name));
    const legacyIds = legacyPaths.map(imageId);
    await fs.writeFile(path.join(legacyUserDataDirectory, 'slideshow-session.json'), JSON.stringify({
      version: 1, folderPath: legacyCanonical, imageIds: legacyIds,
      orderedIds: [legacyIds[2], legacyIds[1]], durationSeconds: 3.5, loop: false,
    }));
    // Saving a size while a legacy source is unavailable must not discard its inventory.
    await fs.rename(legacyDirectory, legacyDirectory + '.temporarily-unavailable');
    ({ application, organizer } = await launchApplication(legacyUserDataDirectory));
    await eventually(() => organizer.locator('#thumbnail-size').isEnabled(), Boolean, 'Unavailable legacy preferences must finish restoring');
    assert.deepEqual(await cardIds(organizer), []);
    assert.equal(await organizer.locator('#thumbnail-size').inputValue(), '220', 'Old sessions must receive the default thumbnail size');
    assert.equal(await organizer.locator('#duration').inputValue(), '3.5');
    assert.equal(await organizer.locator('#loop').isChecked(), false);
    await setThumbnailSize(organizer, 251);
    await closeOrganizerNormally(application, organizer);
    application = undefined;
    const unavailableLegacy = JSON.parse(await fs.readFile(path.join(legacyUserDataDirectory, 'slideshow-session.json'), 'utf8'));
    assert.equal(unavailableLegacy.version, 1);
    assert.equal(unavailableLegacy.folderPath, legacyCanonical);
    assert.deepEqual(unavailableLegacy.imageIds, legacyIds);
    assert.deepEqual(unavailableLegacy.orderedIds, [legacyIds[2], legacyIds[1]]);
    assert.equal(unavailableLegacy.thumbnailSize, 251);
    await fs.rename(legacyDirectory + '.temporarily-unavailable', legacyDirectory);
    ({ application, organizer } = await launchApplication(legacyUserDataDirectory));
    await waitForIds(organizer, [legacyIds[2], legacyIds[1]], 'Version 1 folder session migration must preserve order and exclusions');
    assert.equal(await organizer.locator('#duration').inputValue(), '3.5');
    assert.equal(await organizer.locator('#loop').isChecked(), false);
    await assertThumbnailSize(organizer, 251);
    const migrated = JSON.parse(await fs.readFile(path.join(legacyUserDataDirectory, 'slideshow-session.json'), 'utf8'));
    assert.equal(migrated.version, 2);
    assert.deepEqual(migrated.filePaths, legacyPaths);
    assert.deepEqual(migrated.orderedIds, [legacyIds[2], legacyIds[1]]);
    assert.equal(migrated.thumbnailSize, 251, 'Legacy migration must preserve preferences saved while its source was unavailable');
    await closeOrganizerNormally(application, organizer);
    application = undefined;
    await assertNoThumbnails(legacyUserDataDirectory);

    // A disconnected collection must retain all original references and exclusions.
    await fs.mkdir(unavailableUserDataDirectory);
    const unavailableOrder = [primaryIds[2], primaryIds[0]];
    await fs.writeFile(path.join(unavailableUserDataDirectory, 'slideshow-session.json'), JSON.stringify({
      version: 2, filePaths: primaryPaths, orderedIds: unavailableOrder,
      durationSeconds: 4, loop: false, thumbnailSize: 225,
    }));
    await fs.rename(primaryDirectory, primaryDirectory + '.temporarily-unavailable');
    ({ application, organizer } = await launchApplication(unavailableUserDataDirectory));
    await eventually(() => organizer.locator('#thumbnail-size').isEnabled(), Boolean, 'Disconnected collection preferences must restore');
    assert.deepEqual(await cardIds(organizer), []);
    assert.equal(await organizer.locator('#thumbnail-size').inputValue(), '225');
    await setThumbnailSize(organizer, 265);
    await closeOrganizerNormally(application, organizer);
    application = undefined;
    const unavailableSession = JSON.parse(await fs.readFile(path.join(unavailableUserDataDirectory, 'slideshow-session.json'), 'utf8'));
    assert.equal(unavailableSession.version, 2);
    assert.deepEqual(unavailableSession.filePaths, primaryPaths);
    assert.deepEqual(unavailableSession.orderedIds, unavailableOrder);
    assert.equal(unavailableSession.thumbnailSize, 265);
    await fs.rename(primaryDirectory + '.temporarily-unavailable', primaryDirectory);
    ({ application, organizer } = await launchApplication(unavailableUserDataDirectory));
    await waitForIds(organizer, unavailableOrder, 'Reconnected originals must restore their saved order and exclusions');
    await assertThumbnailSize(organizer, 265);
    assert.equal(await organizer.locator('#duration').inputValue(), '4');
    assert.equal(await organizer.locator('#loop').isChecked(), false);
    await closeOrganizerNormally(application, organizer);
    application = undefined;
    await assertNoThumbnails(unavailableUserDataDirectory);
    assert.deepEqual(await snapshotDirectory(sourceDirectory), sourceBefore, 'Original directories, file hashes, and modification times must remain unchanged; no thumbnail files may be created');

    console.log('Electron smoke passed: original fullscreen preview/doubleclick-singlewindow/invalid-duration/ordered-keyboard-navigation/bounded-repeat/single-image/Escape-scroll-focus-recovery/readonly-persistence/missing-file-navigation-repair/API-authorization; sequence selection-autoload/queued-save switching/failed-choice retry/unnamed placeholder/active autosave/Newempty/SaveAscopy/emptyreload/delete-detach/directPlay/duplicate validation/close durability/rollback/missing-reference merge and repair/player authorization; native file input/positioned external drops/shared internal insertion marker/half-gap-wrapped-end positions/no-shift/edge autoscroll/cancel/persistence, mixed-aspect originals, dedup/skips, drag-only reordering/reset, live fixed thumbnail sizing/empty-profile and immediate-close persistence/startup restore guard, native window dimensions/maximize/minimize/immediate-quit persistence, hidden top controls/reveal/hover/click, brief keyboard-and-button Paused cue/auto-hide/resume-cancel, duration/fullscreen/pause/navigation/loop/end/Escape, missing-image recovery, exclusions/re-drop persistence, migration, and no original/thumbnail writes.');
    console.log('Visual checkpoints: ' + artifactDirectory);
  } catch (error) {
    if (organizer && !organizer.isClosed()) {
      await organizer.screenshot({ path: path.join(artifactDirectory, 'organizer-smoke-failure.png') }).catch(() => {});
    }
    if (application) {
      for (const [index, window] of application.windows().entries()) {
        if (window !== organizer && !window.isClosed()) {
          await window.screenshot({ path: path.join(artifactDirectory, 'player-smoke-failure-' + index + '.png') }).catch(() => {});
        }
      }
    }
    throw error;
  } finally {
    if (application) await application.close().catch(() => {});
    const resolved = path.resolve(temporaryDirectory);
    assert.ok(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep) && path.basename(resolved).startsWith('stillframe-smoke-'));
    await fs.rm(resolved, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
