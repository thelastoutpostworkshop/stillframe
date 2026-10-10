'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  isSupportedImage,
  compareImageNames,
  createImageId,
  emptyLibrary,
  addImageFiles,
  validateImportPlacement,
  restoreImageFiles,
  createSession,
  normalizeStoredSettings,
  reconcileOrder,
  validatePlaybackOptions,
  scanImageFolder,
} = require('../src/library.cjs');

const images = ['a', 'b', 'c'].map((id) => ({ id, name: `${id}.png` }));

async function temporarySource(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'stillframe-library-'));
  t.after(async () => {
    const relativeDirectory = path.relative(path.resolve(os.tmpdir()), path.resolve(directory));
    assert.equal(relativeDirectory.startsWith('stillframe-library-'), true);
    assert.equal(relativeDirectory.includes(path.sep), false);
    await fs.rm(directory, { recursive: true, force: true });
  });
  return directory;
}

async function sourceSnapshot(directory) {
  const snapshot = [];
  async function visit(current) {
    const entries = await fs.readdir(current, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) await visit(fullPath);
      else if (entry.isFile()) {
        snapshot.push({
          name: path.relative(directory, fullPath),
          contents: (await fs.readFile(fullPath)).toString('base64'),
          modified: (await fs.stat(fullPath)).mtimeMs,
        });
      }
    }
  }
  await visit(directory);
  return snapshot;
}

test('filenames sort naturally and supported formats ignore extension case', () => {
  assert.deepEqual(['photo10.jpg', 'photo2.JPG', 'Photo1.png'].sort(compareImageNames),
    ['Photo1.png', 'photo2.JPG', 'photo10.jpg']);
  for (const name of ['one.JPG', 'two.JPEG', 'three.png', 'four.WebP', 'five.gif', 'six.BMP', 'seven.avif']) {
    assert.equal(isSupportedImage(name), true);
  }
  assert.equal(isSupportedImage('notes.txt'), false);
  assert.equal(isSupportedImage('photo.svg'), false);
});

test('image IDs are stable and case-insensitive on Windows', () => {
  const imagePath = path.resolve('example', 'Photo.PNG');
  assert.equal(createImageId(imagePath, 'win32'), createImageId(imagePath.toLowerCase(), 'win32'));
  assert.match(createImageId(imagePath), /^[a-f0-9]{64}$/);
  assert.notEqual(createImageId(imagePath), createImageId(`${imagePath}.jpg`));
});

test('restore retains surviving order and adds new images exactly once', () => {
  assert.deepEqual(reconcileOrder(images, ['c', 'missing', 'a', 'c']), ['c', 'a', 'b']);
  assert.deepEqual(reconcileOrder(images, undefined), ['a', 'b', 'c']);
});

test('restoring excluded files preserves exclusions and appends genuinely new files', () => {
  assert.deepEqual(reconcileOrder(images, ['c'], ['a', 'c']), ['c', 'b']);
  assert.deepEqual(reconcileOrder(images, [], ['a', 'b', 'c']), []);
  assert.deepEqual(reconcileOrder(images, [], ['a', 'b']), ['c']);
});

test('stored preferences recover safely from corrupt values', () => {
  assert.deepEqual(normalizeStoredSettings(null), { durationSeconds: 5, loop: true, thumbnailSize: 220 });
  assert.deepEqual(normalizeStoredSettings({ durationSeconds: NaN, loop: 'yes' }), { durationSeconds: 5, loop: true, thumbnailSize: 220 });
  assert.deepEqual(normalizeStoredSettings({ durationSeconds: 0, loop: false }), { durationSeconds: 5, loop: false, thumbnailSize: 220 });
  assert.deepEqual(normalizeStoredSettings({ durationSeconds: 2.5, loop: false }), { durationSeconds: 2.5, loop: false, thumbnailSize: 220 });
});

test('playback validates settings and copies the requested image order', () => {
  const options = { orderedIds: ['c', 'a'], durationSeconds: 1, loop: false };
  const result = validatePlaybackOptions(options, images);
  assert.deepEqual(result, options);
  assert.notEqual(result.orderedIds, options.orderedIds);
  for (const durationSeconds of [0, 3601, Infinity, NaN, '5']) {
    assert.throws(() => validatePlaybackOptions({ ...options, durationSeconds }, images), /duration/);
  }
  assert.throws(() => validatePlaybackOptions({ ...options, loop: 1 }, images), /repeat/);
  assert.throws(() => validatePlaybackOptions({ ...options, orderedIds: ['unknown'] }, images), /unknown/);
  assert.throws(() => validatePlaybackOptions({ ...options, orderedIds: ['a', 'a'] }, images), /once/);
  assert.throws(() => validatePlaybackOptions({ ...options, orderedIds: [] }, images), /at least one/);
  assert.deepEqual(validatePlaybackOptions({ ...options, orderedIds: [] }, images, { allowEmpty: true }).orderedIds, []);
});

test('folder scan includes only supported regular files at the top level', async (t) => {
  const directory = await temporarySource(t);
  await Promise.all([
    fs.writeFile(path.join(directory, 'photo10.JPG'), 'test'),
    fs.writeFile(path.join(directory, 'Photo2.png'), 'test'),
    fs.writeFile(path.join(directory, 'notes.txt'), 'test'),
    fs.mkdir(path.join(directory, 'subfolder.jpg')),
  ]);
  await fs.writeFile(path.join(directory, 'subfolder.jpg', 'nested.png'), 'test');
  const first = await scanImageFolder(directory);
  assert.deepEqual(first.library.images.map((image) => image.name), ['Photo2.png', 'photo10.JPG']);
  assert.equal(first.imagePaths.size, 2);
  const canonicalFolder = await fs.realpath(directory);
  for (const image of first.library.images) {
    assert.equal(image.src, `slideshow-media://image/${image.id}`);
    assert.equal(first.imagePaths.get(image.id), path.join(canonicalFolder, image.name));
  }
  const stored = {
    orderedIds: first.library.orderedIds.slice().reverse(),
    imageIds: first.library.orderedIds,
    durationSeconds: 12,
    loop: false,
  };
  await fs.writeFile(path.join(directory, 'photo3.avif'), 'test');
  const rescanned = await scanImageFolder(directory, stored);
  assert.deepEqual(rescanned.library.orderedIds.slice(0, 2), stored.orderedIds);
  assert.equal(rescanned.library.orderedIds[2], rescanned.library.images.find((image) => image.name === 'photo3.avif').id);
  assert.equal(rescanned.library.durationSeconds, 12);
  assert.equal(rescanned.library.loop, false);
});

test('individual files import in drop order, deduplicate by canonical path, and retain identical names from different folders', async (t) => {
  const directory = await temporarySource(t);
  const firstFolder = path.join(directory, 'Images #100% étude');
  const secondFolder = path.join(directory, 'second');
  await Promise.all([fs.mkdir(firstFolder), fs.mkdir(secondFolder)]);
  const first = path.join(firstFolder, 'same.png');
  const second = path.join(secondFolder, 'same.png');
  const third = path.join(firstFolder, 'image 10.JPG');
  const unsupported = path.join(firstFolder, 'notes.txt');
  const namedDirectory = path.join(firstFolder, 'directory.png');
  await Promise.all([
    fs.writeFile(first, 'first original'), fs.writeFile(second, 'second original'),
    fs.writeFile(third, 'third original'), fs.writeFile(unsupported, 'notes'), fs.mkdir(namedDirectory),
  ]);
  const before = await sourceSnapshot(directory);
  const imported = await addImageFiles([second, third, first, second, unsupported, namedDirectory, path.join(directory, 'missing.png')]);
  assert.deepEqual(imported.library.images.map((image) => image.name), ['same.png', 'image 10.JPG', 'same.png']);
  assert.deepEqual([...imported.imagePaths.values()], await Promise.all([second, third, first].map((filePath) => fs.realpath(filePath))));
  assert.deepEqual(imported.library.orderedIds, imported.library.images.map((image) => image.id));
  assert.notEqual(imported.library.images[0].id, imported.library.images[2].id);
  assert.equal(imported.library.addedCount, 3);
  assert.equal(imported.library.skippedCount, 4);
  assert.deepEqual(await sourceSnapshot(directory), before, 'Import must leave source contents, modification times, and file inventory untouched');
  for (const image of imported.library.images) assert.equal(image.src, `slideshow-media://image/${image.id}`);
});

test('dropping excluded images adds them back after the selected order without mutating the prior library', async (t) => {
  const directory = await temporarySource(t);
  const files = ['a.png', 'b.png', 'c.png', 'd.png'].map((name) => path.join(directory, name));
  await Promise.all(files.map((filePath) => fs.writeFile(filePath, 'original')));
  const first = await addImageFiles(files.slice(0, 3));
  first.library.orderedIds = [first.library.images[2].id, first.library.images[0].id];
  first.library.durationSeconds = 3.5;
  first.library.loop = false;
  first.library.thumbnailSize = 280;
  const originalLibrary = structuredClone(first.library);
  const originalPaths = [...first.imagePaths];
  const imported = await addImageFiles([files[1], files[0], files[3], files[1]], first.library, first.imagePaths);
  assert.deepEqual(imported.library.orderedIds, [first.library.images[2].id, first.library.images[0].id,
    first.library.images[1].id, imported.library.images[3].id]);
  assert.equal(imported.library.addedCount, 2);
  assert.equal(imported.library.skippedCount, 2);
  assert.equal(imported.library.durationSeconds, 3.5);
  assert.equal(imported.library.loop, false);
  assert.equal(imported.library.thumbnailSize, 280);
  assert.deepEqual(first.library, originalLibrary);
  assert.deepEqual([...first.imagePaths], originalPaths);
});

test('import placement accepts only an optional beforeId string or explicit end position', async () => {
  assert.equal(validateImportPlacement(undefined), undefined);
  for (const beforeId of [null, 'selected-id', 'stale-id', '']) {
    const placement = { beforeId };
    assert.deepEqual(validateImportPlacement(placement), placement);
    assert.notEqual(validateImportPlacement(placement), placement);
  }
  for (const placement of [null, false, 2, 'selected-id', [], {}, { beforeId: undefined },
    { beforeId: 1 }, { beforeId: [] }, { beforeId: null, extra: true }, Object.create({ beforeId: null }),
    Object.defineProperty({ extra: true }, 'beforeId', { value: null })]) {
    assert.throws(() => validateImportPlacement(placement), /insertion position/);
    await assert.rejects(addImageFiles([], null, new Map(), placement), /insertion position/);
  }
});

test('new files insert before the first or middle anchor, after a card, or at the end in incoming order', async (t) => {
  const directory = await temporarySource(t);
  const files = ['a.png', 'b.png', 'c.png', 'new 2.png', 'new 1.png'].map((name) => path.join(directory, name));
  await Promise.all(files.map((filename) => fs.writeFile(filename, `original ${path.basename(filename)}`)));
  const first = await addImageFiles(files.slice(0, 3));
  first.library.durationSeconds = 8.5;
  first.library.loop = false;
  first.library.thumbnailSize = 297;
  const [a, b, c] = first.library.orderedIds;
  const addedIds = await Promise.all(files.slice(3).map(async (filename) => createImageId(await fs.realpath(filename))));
  const originalLibrary = structuredClone(first.library);
  const originalPaths = [...first.imagePaths];
  const before = await sourceSnapshot(directory);
  const cases = [
    [{ beforeId: a }, [...addedIds, a, b, c]],
    [{ beforeId: b }, [a, ...addedIds, b, c]],
    [{ beforeId: c }, [a, b, ...addedIds, c]],
    [{ beforeId: null }, [a, b, c, ...addedIds]],
    [undefined, [a, b, c, ...addedIds]],
  ];
  for (const [placement, expected] of cases) {
    const imported = await addImageFiles(files.slice(3), first.library, first.imagePaths, placement);
    assert.deepEqual(imported.library.orderedIds, expected);
    assert.equal(imported.library.addedCount, 2);
    assert.equal(imported.library.skippedCount, 0);
    assert.equal(imported.library.durationSeconds, 8.5);
    assert.equal(imported.library.loop, false);
    assert.equal(imported.library.thumbnailSize, 297);
    const saved = createSession(imported.library, imported.imagePaths);
    assert.deepEqual(saved.orderedIds, expected, 'The persistence candidate must already contain its final placed order');
    assert.deepEqual((await restoreImageFiles(saved)).library.orderedIds, expected);
    assert.deepEqual(first.library, originalLibrary);
    assert.deepEqual([...first.imagePaths], originalPaths);
  }
  assert.deepEqual(await sourceSnapshot(directory), before, 'Placement imports must never write original files or thumbnails');
});

test('placed imports keep selected duplicates in place and interleave new and excluded files in incoming order', async (t) => {
  const directory = await temporarySource(t);
  const files = ['a.png', 'b.png', 'c.png', 'd.png', 'e.png', 'notes.txt'].map((name) => path.join(directory, name));
  await Promise.all(files.map((filename) => fs.writeFile(filename, 'original')));
  const first = await addImageFiles(files.slice(0, 3));
  const [a, b, c] = first.library.orderedIds;
  first.library.orderedIds = [c, a];
  const originalLibrary = structuredClone(first.library);
  const originalPaths = [...first.imagePaths];
  const before = await sourceSnapshot(directory);
  const imported = await addImageFiles(
    [files[3], files[2], files[5], files[1], files[3], files[4], path.join(directory, 'missing.png')],
    first.library, first.imagePaths, { beforeId: a },
  );
  const d = imported.library.images.find((image) => image.name === 'd.png').id;
  const e = imported.library.images.find((image) => image.name === 'e.png').id;
  assert.deepEqual(imported.library.orderedIds, [c, d, b, e, a]);
  assert.equal(imported.library.addedCount, 3);
  assert.equal(imported.library.skippedCount, 4);
  assert.equal(imported.library.images.length, 5);
  assert.deepEqual(first.library, originalLibrary);
  assert.deepEqual([...first.imagePaths], originalPaths);
  assert.deepEqual(await sourceSnapshot(directory), before);

  const duplicates = await addImageFiles([files[0], files[2]], first.library, first.imagePaths, { beforeId: c });
  assert.deepEqual(duplicates.library.orderedIds, [c, a], 'Existing selected files must keep their positions');
  assert.equal(duplicates.library.addedCount, 0);
  assert.equal(duplicates.library.skippedCount, 2);
});

test('an unknown or no-longer-selected anchor falls back to the end even when that anchor is re-added', async (t) => {
  const directory = await temporarySource(t);
  const files = ['a.png', 'b.png', 'new.png'].map((name) => path.join(directory, name));
  await Promise.all(files.map((filename) => fs.writeFile(filename, 'original')));
  const first = await addImageFiles(files.slice(0, 2));
  const [a, b] = first.library.orderedIds;
  first.library.orderedIds = [a];
  for (const beforeId of ['stale-id', b]) {
    const imported = await addImageFiles([files[2], files[1]], first.library, first.imagePaths, { beforeId });
    const added = imported.library.images.find((image) => image.name === 'new.png').id;
    assert.deepEqual(imported.library.orderedIds, [a, added, b]);
    assert.equal(imported.library.addedCount, 2);
    assert.equal(imported.library.skippedCount, 0);
  }
  assert.deepEqual((await addImageFiles([], null, new Map(), { beforeId: 'missing-anchor' })).library, emptyLibrary());
});

test('invalid initial imports return an empty library and preserve existing preferences', async (t) => {
  const directory = await temporarySource(t);
  const invalid = ['', null, directory, 'relative.png', path.join(directory, 'missing.png')];
  const imported = await addImageFiles(invalid, emptyLibrary({ durationSeconds: 2.5, loop: false }));
  assert.deepEqual(imported.library, {
    images: [], orderedIds: [], durationSeconds: 2.5, loop: false, thumbnailSize: 220, addedCount: 0, skippedCount: invalid.length,
  });
  assert.equal(imported.imagePaths.size, 0);
  assert.deepEqual((await addImageFiles([])).library, emptyLibrary());
  await assert.rejects(addImageFiles('not-a-list'), /list/);
});

test('version 2 session stores original inventory paths independently of selected playback order', async (t) => {
  const directory = await temporarySource(t);
  const files = ['c.png', 'a.png', 'b.png'].map((name) => path.join(directory, name));
  await Promise.all(files.map((filePath) => fs.writeFile(filePath, 'original')));
  const imported = await addImageFiles(files);
  imported.library.orderedIds = [imported.library.images[2].id, imported.library.images[0].id];
  imported.library.durationSeconds = 17;
  imported.library.loop = false;
  imported.library.thumbnailSize = 310;
  const saved = createSession(imported.library, imported.imagePaths);
  assert.deepEqual(Object.keys(saved).sort(), ['durationSeconds', 'filePaths', 'loop', 'orderedIds', 'thumbnailSize', 'version']);
  assert.equal(saved.version, 2);
  assert.deepEqual(saved.filePaths, await Promise.all(files.map((filePath) => fs.realpath(filePath))));
  assert.deepEqual(saved.orderedIds, imported.library.orderedIds);
  assert.notEqual(saved.orderedIds, imported.library.orderedIds);
  const restored = await restoreImageFiles(saved);
  assert.deepEqual(restored.library.images.map((image) => image.id), imported.library.images.map((image) => image.id));
  assert.deepEqual(restored.library.orderedIds, saved.orderedIds);
  assert.equal(restored.library.durationSeconds, 17);
  assert.equal(restored.library.loop, false);
  assert.equal(restored.library.thumbnailSize, 310);
});

test('restoration drops missing paths, preserves exclusions, and never scans nearby new images', async (t) => {
  const directory = await temporarySource(t);
  const files = ['a.png', 'b.png', 'c.png'].map((name) => path.join(directory, name));
  await Promise.all(files.map((filePath) => fs.writeFile(filePath, 'original')));
  const imported = await addImageFiles(files);
  imported.library.orderedIds = [imported.library.images[2].id, imported.library.images[0].id];
  const saved = createSession(imported.library, imported.imagePaths);
  await fs.unlink(files[0]);
  await fs.writeFile(path.join(directory, 'new.png'), 'new image');
  saved.filePaths.push(files[1], path.join(directory, 'missing.png'));
  const restored = await restoreImageFiles(saved);
  assert.deepEqual(restored.library.images.map((image) => image.name), ['b.png', 'c.png']);
  assert.deepEqual(restored.library.orderedIds, [imported.library.images[2].id]);
  assert.equal(restored.imagePaths.size, 2);
  assert.deepEqual(createSession(restored.library, restored.imagePaths).filePaths, saved.filePaths.slice(1, 3));
});

test('legacy folder migration preserves IDs, order and exclusions before becoming individual file paths', async (t) => {
  const directory = await temporarySource(t);
  const files = ['image10.png', 'image2.png'].map((name) => path.join(directory, name));
  await Promise.all(files.map((filePath) => fs.writeFile(filePath, 'original')));
  const initial = await scanImageFolder(directory);
  const legacy = {
    version: 1, folderPath: directory, orderedIds: [initial.library.images[1].id],
    imageIds: initial.library.images.map((image) => image.id), durationSeconds: 9, loop: false,
  };
  await fs.writeFile(path.join(directory, 'image3.png'), 'new before migration');
  const migrated = await scanImageFolder(legacy.folderPath, legacy);
  assert.deepEqual(migrated.library.orderedIds, [legacy.orderedIds[0], migrated.library.images[1].id]);
  const saved = createSession(migrated.library, migrated.imagePaths);
  assert.equal(saved.version, 2);
  assert.equal(Object.hasOwn(saved, 'folderPath'), false);
  await fs.writeFile(path.join(directory, 'image4.png'), 'new after migration');
  const restored = await restoreImageFiles(saved);
  assert.deepEqual(restored.library.orderedIds, migrated.library.orderedIds);
  assert.deepEqual(restored.library.images, migrated.library.images);
  assert.equal(restored.library.durationSeconds, 9);
  assert.equal(restored.library.loop, false);
  assert.equal(restored.library.thumbnailSize, 220);
});

test('thumbnail size preferences default safely and accept only whole pixels in the supported range', () => {
  for (const thumbnailSize of [undefined, null, NaN, Infinity, '220', 159, 361, 220.5]) {
    assert.equal(normalizeStoredSettings({ thumbnailSize }).thumbnailSize, 220);
  }
  for (const thumbnailSize of [160, 220, 297, 360]) {
    assert.equal(normalizeStoredSettings({ thumbnailSize }).thumbnailSize, thumbnailSize);
  }
});

test('optional thumbnail size updates validate strictly and omission preserves the current size', () => {
  const current = { ...emptyLibrary({ thumbnailSize: 300 }), images, orderedIds: ['c', 'a'] };
  const playbackOptions = { orderedIds: ['a', 'c'], durationSeconds: 3, loop: false };
  const launched = { ...current, ...validatePlaybackOptions(playbackOptions, images) };
  assert.equal(launched.thumbnailSize, 300, 'Launching without a size must keep the organizer preference');
  for (const thumbnailSize of [160, 297, 360]) {
    const validated = validatePlaybackOptions({ ...playbackOptions, thumbnailSize }, images);
    assert.equal(validated.thumbnailSize, thumbnailSize);
  }
  for (const thumbnailSize of [null, NaN, Infinity, '220', 159, 361, 220.5]) {
    assert.throws(() => validatePlaybackOptions({ ...playbackOptions, thumbnailSize }, images), /thumbnail/);
  }
});

test('thumbnail preference persists with an empty collection and old version 2 sessions restore at default size', async () => {
  const empty = emptyLibrary({ durationSeconds: 8, loop: false, thumbnailSize: 340 });
  const options = validatePlaybackOptions({ orderedIds: [], durationSeconds: 8, loop: false, thumbnailSize: 180 }, [], { allowEmpty: true });
  const updated = { ...empty, ...options };
  const saved = createSession(updated, new Map());
  assert.equal(saved.thumbnailSize, 180);
  assert.deepEqual(saved.filePaths, []);
  assert.equal((await restoreImageFiles(saved)).library.thumbnailSize, 180);
  delete saved.thumbnailSize;
  assert.equal((await restoreImageFiles(saved)).library.thumbnailSize, 220);
  saved.thumbnailSize = 500;
  assert.equal((await restoreImageFiles(saved)).library.thumbnailSize, 220);
});
