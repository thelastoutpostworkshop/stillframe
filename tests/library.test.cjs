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
  normalizeStoredSettings,
  reconcileOrder,
  validatePlaybackOptions,
  scanImageFolder,
} = require('../src/library.cjs');

const images = ['a', 'b', 'c'].map((id) => ({ id, name: `${id}.png` }));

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
  assert.deepEqual(normalizeStoredSettings(null), { durationSeconds: 5, loop: true });
  assert.deepEqual(normalizeStoredSettings({ durationSeconds: NaN, loop: 'yes' }), { durationSeconds: 5, loop: true });
  assert.deepEqual(normalizeStoredSettings({ durationSeconds: 0, loop: false }), { durationSeconds: 5, loop: false });
  assert.deepEqual(normalizeStoredSettings({ durationSeconds: 2.5, loop: false }), { durationSeconds: 2.5, loop: false });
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
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'stillframe-library-'));
  t.after(async () => {
    const relativeDirectory = path.relative(path.resolve(os.tmpdir()), path.resolve(directory));
    assert.equal(relativeDirectory.startsWith('stillframe-library-'), true);
    assert.equal(relativeDirectory.includes(path.sep), false);
    await fs.rm(directory, { recursive: true, force: true });
  });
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
  assert.equal(first.library.folderPath, await fs.realpath(directory));
  for (const image of first.library.images) {
    assert.equal(image.src, `slideshow-media://image/${image.id}`);
    assert.equal(first.imagePaths.get(image.id), path.join(first.library.folderPath, image.name));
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
