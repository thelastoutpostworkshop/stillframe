/* Real Electron smoke test. Uses only disposable fixture images and user data. */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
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

async function chooseFolder(application, organizer, folder) {
  await application.evaluate(({ dialog }, selectedFolder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selectedFolder] });
  }, folder);
  await organizer.locator('#choose-folder').click();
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
  const fixtureDirectory = path.join(temporaryDirectory, 'Images #100% étude');
  const emptyDirectory = path.join(temporaryDirectory, 'No supported images');
  const userDataDirectory = path.join(temporaryDirectory, 'user-data');
  let application;
  let organizer;
  try {
    await fs.mkdir(fixtureDirectory);
    await fs.mkdir(emptyDirectory);
    await fs.writeFile(path.join(emptyDirectory, 'readme.txt'), 'A folder with no supported images.');
    await fs.mkdir(artifactDirectory, { recursive: true });
    // Write in reverse order so insertion order cannot masquerade as natural sort.
    for (const name of [...expectedNames].reverse()) {
      await fs.writeFile(path.join(fixtureDirectory, name), png);
    }
    await fs.writeFile(path.join(fixtureDirectory, 'not-an-image.txt'), 'This must be ignored.');
    await fs.mkdir(path.join(fixtureDirectory, 'subfolder'));
    await fs.writeFile(path.join(fixtureDirectory, 'subfolder', 'nested.png'), png);

    ({ application, organizer } = await launchApplication(userDataDirectory));
    assert.match(await organizer.title(), /Stillframe/);
    await chooseFolder(application, organizer, fixtureDirectory);
    await eventually(() => filenames(organizer), (names) => names.length === 3, 'Expected three supported, top-level images');
    assert.deepEqual(await filenames(organizer), expectedNames, 'Images must sort by filename naturally');
    await eventually(
      () => organizer.locator('.image-card img').evaluateAll((images) => images.length === 3 && images.every((image) => image.complete && image.naturalWidth > 0)),
      Boolean,
      'All organizer previews must decode successfully',
    );

    const restored = await organizer.evaluate(() => window.slideshow.restoreSession());
    assert.equal(restored.folderPath, fixtureDirectory);
    assert.deepEqual(restored.images.map((image) => image.name), expectedNames);
    assert.equal(restored.images.every((image) => image.src.startsWith('slideshow-media://image/')), true);
    await application.evaluate(({ dialog }) => {
      dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] });
    });
    await organizer.locator('#choose-folder').click();
    assert.deepEqual(await filenames(organizer), expectedNames, 'Canceling the chooser must keep the current folder');
    await assert.rejects(
      organizer.evaluate(() => window.slideshow.launch({ orderedIds: [], durationSeconds: 1, loop: false })),
      /image|empty|order/i,
      'An empty selection must not open playback',
    );

    const chosenNames = [expectedNames[2], expectedNames[0], expectedNames[1]];
    await organizer.locator('.image-card').nth(2).dragTo(organizer.locator('.image-card').nth(0));
    assert.deepEqual(await filenames(organizer), chosenNames, 'Dragging must reorder the images');
    await organizer.locator('#reset-order').click();
    assert.deepEqual(await filenames(organizer), expectedNames, 'Reset must restore natural filename order');
    await organizer.locator('.image-card').nth(2).getByRole('button', { name: /earlier/i }).click();
    await organizer.locator('.image-card').nth(1).getByRole('button', { name: /earlier/i }).click();
    assert.deepEqual(await filenames(organizer), chosenNames, 'Move controls must change actual playback order');
    await organizer.locator('#duration').fill('0');
    assert.equal(await organizer.locator('#launch').isDisabled(), true, 'An invalid duration must prevent launch');
    await organizer.locator('#duration').fill('1.25');
    await organizer.locator('#duration').blur();
    await organizer.locator('#loop').uncheck();
    await organizer.screenshot({ path: path.join(artifactDirectory, 'organizer-smoke.png') });

    const player = await openPlayer(application, organizer);
    await player.keyboard.press('Space');
    await eventually(() => playerState(player), (state) => state.paused, 'Space must pause playback');
    const playback = await player.evaluate(() => window.slideshow.getPlayback());
    assert.deepEqual(playback.images.map((image) => image.name), chosenNames);
    assert.equal(playback.durationSeconds, 1.25);
    assert.equal(playback.loop, false);
    await eventually(
      () => application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((window) => window.webContents.getURL().endsWith('/player.html') && window.isVisible() && window.isFullScreen())),
      Boolean,
      'Playback must use a native fullscreen Electron window',
    );
    assert.equal(await player.locator('#slide-image').getAttribute('src'), playback.images[0].src);
    const playerLayout = await assertPlayerFitsViewport(player);
    await fs.writeFile(path.join(artifactDirectory, 'player-smoke-layout.json'), JSON.stringify(playerLayout, null, 2));
    await player.screenshot({ path: path.join(artifactDirectory, 'player-smoke.png') });
    await player.waitForTimeout(1450);
    await waitForIndex(player, 0);
    await player.keyboard.press('ArrowRight');
    await waitForIndex(player, 1);
    assert.equal(await player.locator('#slide-image').getAttribute('src'), playback.images[1].src);
    await player.keyboard.press('ArrowLeft');
    await waitForIndex(player, 0);
    const resumedAt = Date.now();
    await player.keyboard.press('Space');
    await eventually(() => playerState(player), (state) => !state.paused, 'Space must resume playback');
    await waitForIndex(player, 1);
    const firstInterval = Date.now() - resumedAt;
    assert.ok(firstInterval >= 950 && firstInterval < 3500, `The configured 1.25-second interval must control advancement (observed ${firstInterval} ms)`);
    await waitForIndex(player, 2);
    await eventually(() => playerState(player), (state) => state.ended && state.paused && state.index === 2, 'Non-looping playback must stop on its final image');
    await escapePlayer(player, application);
    assert.equal(organizer.isClosed(), false);

    await organizer.locator('#loop').check();
    const loopingPlayer = await openPlayer(application, organizer);
    await loopingPlayer.keyboard.press('Space');
    await eventually(() => playerState(loopingPlayer), (state) => state.paused, 'Loop test must pause first');
    await loopingPlayer.keyboard.press('ArrowRight');
    await loopingPlayer.keyboard.press('ArrowRight');
    await waitForIndex(loopingPlayer, 2);
    await loopingPlayer.keyboard.press('Space');
    await waitForIndex(loopingPlayer, 0);
    assert.equal((await playerState(loopingPlayer)).ended, false, 'Looping playback must continue after the last image');
    await escapePlayer(loopingPlayer, application);

    await application.close();
    application = undefined;
    ({ application, organizer } = await launchApplication(userDataDirectory));
    await eventually(() => filenames(organizer), (names) => names.length === 3, 'Saved folder must restore on restart');
    assert.deepEqual(await filenames(organizer), chosenNames, 'Saved image order must survive restart');
    assert.equal(await organizer.locator('#duration').inputValue(), '1.25');
    assert.equal(await organizer.locator('#loop').isChecked(), true);

    // Close immediately after edits, before the 350 ms debounced save can run.
    await organizer.locator('.image-card').nth(1).getByRole('button', { name: /^Remove / }).click();
    assert.deepEqual(await filenames(organizer), [chosenNames[0], chosenNames[2]]);
    await organizer.locator('.image-card').nth(1).getByRole('button', { name: /earlier/i }).click();
    await organizer.locator('#duration').fill('2.5');
    await closeOrganizerNormally(application, organizer);
    application = undefined;
    ({ application, organizer } = await launchApplication(userDataDirectory));
    const survivingNames = [chosenNames[2], chosenNames[0]];
    await eventually(() => filenames(organizer), (names) => names.length === 2, 'Excluded images must remain excluded after restart');
    assert.deepEqual(await filenames(organizer), survivingNames, 'Immediate normal close must flush the latest image order');
    assert.equal(await organizer.locator('#duration').inputValue(), '2.5', 'Immediate normal close must flush the latest duration');
    assert.equal((await fs.readdir(fixtureDirectory)).includes(chosenNames[1]), true, 'Exclusion must keep the source image');
    await organizer.locator('#reload-folder').click();
    await eventually(() => filenames(organizer), (names) => names.length === 3, 'Reload must restore excluded images');
    assert.deepEqual(await filenames(organizer), [...survivingNames, chosenNames[1]], 'Reload must preserve the current order and append restored images');
    await organizer.locator('#reset-order').click();
    assert.deepEqual(await filenames(organizer), expectedNames);

    // A moved file must produce a helpful playback error and allow navigation.
    const temporarilyMissing = path.join(fixtureDirectory, expectedNames[0]);
    await fs.rename(temporarilyMissing, `${temporarilyMissing}.moved`);
    await application.evaluate(({ session }) => session.defaultSession.clearCache());
    const missingPlayer = await openPlayer(application, organizer, { awaitImage: false });
    await missingPlayer.keyboard.press('Space');
    await eventually(
      () => missingPlayer.locator('#slide-message').textContent(),
      (message) => message.includes(`Could not open ${expectedNames[0]}`),
      'A missing image must show a readable error',
    );
    await missingPlayer.keyboard.press('ArrowRight');
    await waitForIndex(missingPlayer, 1);
    assert.equal(await missingPlayer.locator('#slide-image').evaluate((image) => !image.hidden && image.complete && image.naturalWidth > 0), true, 'A readable image must still display after a missing image');
    await escapePlayer(missingPlayer, application);
    await fs.rename(`${temporarilyMissing}.moved`, temporarilyMissing);

    await chooseFolder(application, organizer, emptyDirectory);
    await organizer.locator('#no-images-state').waitFor({ state: 'visible' });
    assert.deepEqual(await filenames(organizer), [], 'An unsupported-only folder must produce an empty collection');
    assert.equal(await organizer.locator('#launch').isDisabled(), true, 'An empty collection must not launch');
    assert.equal(await organizer.locator('#folder-name').textContent(), path.basename(emptyDirectory));
    console.log('Electron smoke passed: scan/cancel/empty folders, safe media loading, natural order, drag/buttons/reset, duration validation/timing, fullscreen, pause/navigation, loop/end/Escape, missing-image recovery, exclusion/reload, and immediate-close persistence.');
    console.log(`Visual checkpoints: ${artifactDirectory}`);
  } catch (error) {
    if (organizer && !organizer.isClosed()) {
      await organizer.screenshot({ path: path.join(artifactDirectory, 'organizer-smoke-failure.png') }).catch(() => {});
    }
    if (application) {
      for (const [index, window] of application.windows().entries()) {
        if (window !== organizer && !window.isClosed()) {
          await window.screenshot({ path: path.join(artifactDirectory, `player-smoke-failure-${index}.png`) }).catch(() => {});
        }
      }
    }
    throw error;
  } finally {
    if (application) await application.close().catch(() => {});
    // Restrict recursive cleanup to the disposable directory created by this test.
    const resolvedTemporaryDirectory = path.resolve(temporaryDirectory);
    assert.ok(resolvedTemporaryDirectory.startsWith(path.resolve(os.tmpdir()) + path.sep));
    assert.ok(path.basename(resolvedTemporaryDirectory).startsWith('stillframe-smoke-'));
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
