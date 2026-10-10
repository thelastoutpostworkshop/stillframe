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

async function assertControlsVisible(player, description) {
  await eventually(
    () => player.locator('#controls').evaluate((bar) => {
      const style = getComputedStyle(bar);
      return !bar.classList.contains('hidden') && Number(style.opacity) >= 0.99
        && style.visibility === 'visible' && style.pointerEvents !== 'none';
    }),
    Boolean,
    description,
  );
}

async function revealAndExerciseTopBar(player, application) {
  await application.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.getURL().endsWith('/player.html'));
    window.focus();
  });
  await eventually(() => player.evaluate(() => document.hasFocus()), Boolean, 'The test player must have native focus for pointer controls');
  const viewport = await player.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  await player.mouse.move(viewport.width / 2, 12);
  await assertControlsVisible(player, 'Moving near the top must reveal the slideshow bar');
  const bounds = await player.locator('#controls').boundingBox();
  assert.ok(bounds && bounds.y >= 0 && bounds.y <= 64 && bounds.y + bounds.height < viewport.height / 2,
    'The revealed slideshow bar must sit at the top of the viewport');
  await player.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height - 8);
  await assertControlsVisible(player, 'Hovering inside the bar must keep it visible');
  await player.locator('#toggle-play').click();
  await eventually(() => playerState(player), (state) => !state.paused, 'The revealed Resume button must work');
  await assertControlsVisible(player, 'Clicking a bar control must keep the bar visible');
  await player.locator('#toggle-play').click();
  await eventually(() => playerState(player), (state) => state.paused, 'The revealed Pause button must work');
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
  const userDataDirectory = path.join(temporaryDirectory, 'user-data');
  const legacyUserDataDirectory = path.join(temporaryDirectory, 'legacy-user-data');
  const unavailableUserDataDirectory = path.join(temporaryDirectory, 'unavailable-user-data');
  let application;
  let organizer;
  try {
    await fs.mkdir(primaryDirectory, { recursive: true });
    await fs.mkdir(secondaryDirectory);
    await fs.mkdir(legacyDirectory);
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

    await organizer.locator('.image-card').nth(3).dragTo(organizer.locator('.image-card').nth(0));
    assert.deepEqual(await cardIds(organizer), [secondaryId, ...importedIds.slice(0, 3)], 'Internal dragging must reorder rather than import images');
    await organizer.locator('#reset-order').click();
    const naturalIds = [primaryIds[0], secondaryId, primaryIds[1], primaryIds[2]];
    assert.deepEqual(await cardIds(organizer), naturalIds, 'Reset must restore natural filename order with stable ties');
    for (const index of [3, 2, 1]) {
      await organizer.locator('.image-card').nth(index).getByRole('button', { name: /earlier/i }).click();
    }
    const chosenIds = [primaryIds[2], ...naturalIds.slice(0, 3)];
    assert.deepEqual(await cardIds(organizer), chosenIds, 'Move buttons must change actual playback order');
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
    await player.keyboard.press('Space');
    await eventually(() => playerState(player), (state) => state.paused, 'Space must pause playback');
    await assertControlsHidden(player, 'Keyboard pause must not reveal the slideshow bar');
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
    await waitForIndex(player, 1);
    const firstInterval = Date.now() - resumedAt;
    assert.ok(firstInterval >= 950 && firstInterval < 3500, 'Configured 1.25-second interval must control advancement; observed ' + firstInterval + ' ms');
    await waitForIndex(player, 2);
    await waitForIndex(player, 3);
    await eventually(() => playerState(player), (state) => state.ended && state.paused && state.index === 3, 'Non-looping playback must stop on its final image');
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
    await organizer.locator('.image-card').nth(2).getByRole('button', { name: /earlier/i }).click();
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

    console.log('Electron smoke passed: native file input/external drops, mixed-aspect originals, dedup/skips, drag/buttons/reset, live fixed thumbnail sizing/empty-profile and immediate-close persistence/startup restore guard, native window dimensions/maximize/minimize/immediate-quit persistence, hidden top controls/reveal/hover/click, duration/fullscreen/pause/navigation/loop/end/Escape, missing-image recovery, exclusions/re-drop persistence, migration, and no original/thumbnail writes.');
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
