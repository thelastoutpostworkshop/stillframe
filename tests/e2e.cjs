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

async function revealAndExerciseTopBar(player) {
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
    await fs.writeFile(path.join(secondaryDirectory, expectedNames[0]), png);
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
    // setInputFiles uses DOM.setFileInputFiles: these Files retain their real paths.
    await organizer.locator('#image-files').setInputFiles([primaryPaths[1], primaryPaths[0]]);
    await waitForIds(organizer, [primaryIds[1], primaryIds[0]], 'The native file input must import individual originals in selected order');
    assert.deepEqual(await filenames(organizer), [expectedNames[1], expectedNames[0]]);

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
      () => organizer.locator('.image-card img').evaluateAll((images) => images.length === 4 && images.every((image) => image.complete && image.naturalWidth === 320 && image.naturalHeight === 240)),
      Boolean,
      'All previews must load directly from the original images',
    );
    const duplicateResult = await organizer.evaluate(() => window.slideshow.addFiles(Array.from(document.getElementById('smoke-native-files').files)));
    assert.equal(duplicateResult.addedCount, 0);
    assert.equal(duplicateResult.skippedCount, mixedDrop.length);
    assert.equal(duplicateResult.images.length, 4);
    assert.deepEqual(duplicateResult.orderedIds, importedIds);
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
    const playerViewport = await revealAndExerciseTopBar(player);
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

    await application.close();
    application = undefined;
    ({ application, organizer } = await launchApplication(userDataDirectory));
    await waitForIds(organizer, chosenIds, 'Imported originals and saved order must survive restart');
    assert.equal(await organizer.locator('#duration').inputValue(), '1.25');
    assert.equal(await organizer.locator('#loop').isChecked(), true);

    // Close before the debounced save runs; removals, moves, and duration must flush.
    const excludedId = chosenIds[1];
    await organizer.locator('.image-card').nth(1).getByRole('button', { name: /^Remove / }).click();
    await organizer.locator('.image-card').nth(2).getByRole('button', { name: /earlier/i }).click();
    const survivingIds = [chosenIds[0], chosenIds[3], chosenIds[2]];
    assert.deepEqual(await cardIds(organizer), survivingIds);
    await organizer.locator('#duration').fill('2.5');
    await closeOrganizerNormally(application, organizer);
    application = undefined;
    ({ application, organizer } = await launchApplication(userDataDirectory));
    await waitForIds(organizer, survivingIds, 'Excluded images must stay excluded and immediate-close order must persist');
    assert.equal(await organizer.locator('#duration').inputValue(), '2.5');
    await fs.access(primaryPaths[0]);
    await dropFiles(organizer, [primaryPaths[0]]);
    await waitForIds(organizer, [...survivingIds, excludedId], 'Re-dropping an excluded original must append it to the selection');
    assert.equal(await organizer.locator('#import-feedback').getAttribute('data-added-count'), '1');
    assert.equal(await organizer.locator('#import-feedback').getAttribute('data-skipped-count'), '0');

    for (let count = 0; count < 4; count++) {
      await organizer.locator('.image-card').first().getByRole('button', { name: /^Remove / }).click();
    }
    assert.deepEqual(await cardIds(organizer), []);
    assert.equal(await organizer.locator('#launch').isDisabled(), true);
    assert.equal(await organizer.locator('#drop-zone').evaluate((zone) => zone.classList.contains('is-empty')), true);
    await organizer.locator('#reset-order').click();
    assert.deepEqual(await cardIds(organizer), naturalIds, 'Reset must restore the full imported collection after all images are excluded');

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
    assert.equal(await missingPlayer.locator('#slide-image').evaluate((image) => !image.hidden && image.complete && image.naturalWidth === 320), true);
    await escapePlayer(missingPlayer, application);
    await fs.rename(temporarilyMissing + '.moved', temporarilyMissing);
    await closeOrganizerNormally(application, organizer);
    application = undefined;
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
    ({ application, organizer } = await launchApplication(legacyUserDataDirectory));
    await waitForIds(organizer, [legacyIds[2], legacyIds[1]], 'Version 1 folder session migration must preserve order and exclusions');
    assert.equal(await organizer.locator('#duration').inputValue(), '3.5');
    assert.equal(await organizer.locator('#loop').isChecked(), false);
    const migrated = JSON.parse(await fs.readFile(path.join(legacyUserDataDirectory, 'slideshow-session.json'), 'utf8'));
    assert.equal(migrated.version, 2);
    assert.deepEqual(migrated.filePaths, legacyPaths);
    assert.deepEqual(migrated.orderedIds, [legacyIds[2], legacyIds[1]]);
    await closeOrganizerNormally(application, organizer);
    application = undefined;
    await assertNoThumbnails(legacyUserDataDirectory);
    assert.deepEqual(await snapshotDirectory(sourceDirectory), sourceBefore, 'Original directories, file hashes, and modification times must remain unchanged; no thumbnail files may be created');

    console.log('Electron smoke passed: native file input/external drops, multi-folder originals, dedup/skips, drag/buttons/reset, hidden top controls/reveal/hover/click, duration/fullscreen/pause/navigation/loop/end/Escape, missing-image recovery, exclusions/re-drop/immediate-close persistence, migration, and no original/thumbnail writes.');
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
