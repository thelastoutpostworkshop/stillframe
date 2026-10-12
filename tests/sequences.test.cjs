'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { addImageFiles } = require('../src/library.cjs');
const { validateSequenceId, validateSequenceRequest, readSequenceStore, listSequences, saveSequence, loadSequence, deleteSequence } = require('../src/sequences.cjs');

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'stillframe-sequences-'));
  t.after(async () => {
    const relative = path.relative(path.resolve(os.tmpdir()), path.resolve(directory));
    assert.ok(relative.startsWith('stillframe-sequences-') && !relative.includes(path.sep) && !path.isAbsolute(relative));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const sources = path.join(directory, 'originals');
  await fs.mkdir(sources);
  const files = ['a.png', 'b.jpg', 'c.webp'].map((name) => path.join(sources, name));
  await Promise.all(files.map((filename) => fs.writeFile(filename, `original ${path.basename(filename)}`)));
  const imported = await addImageFiles(files);
  const filename = path.join(directory, 'preferences', 'saved-sequences.json');
  return { directory, sources, files, filename, ...imported };
}

function request(library, name = 'Summer', options = {}) {
  return { name, options: { orderedIds: [...library.orderedIds], durationSeconds: 3.5, loop: false, thumbnailSize: 297, ...options } };
}

async function snapshot(directory) {
  const result = [];
  for (const name of (await fs.readdir(directory)).sort()) {
    const filename = path.join(directory, name);
    result.push({ name, contents: (await fs.readFile(filename)).toString('base64'), modified: (await fs.stat(filename)).mtimeMs });
  }
  return result;
}

test('multiple named snapshots survive rereading and retain only selected originals in playback order', async (t) => {
  const data = await fixture(t);
  assert.deepEqual(await listSequences(data.filename), []);
  await assert.rejects(fs.stat(data.filename), { code: 'ENOENT' }, 'Listing must not create a settings file');
  const before = await snapshot(data.sources);
  const priorLibrary = structuredClone(data.library);
  const priorPaths = [...data.imagePaths];
  const [a, b, c] = data.library.orderedIds;
  const first = await saveSequence(data.filename, request(data.library, '  Summer  ', { orderedIds: [c, a] }), data.library, data.imagePaths);
  const second = await saveSequence(data.filename, request(data.library, 'Winter', { orderedIds: [b], durationSeconds: 10, loop: true, thumbnailSize: 220 }), data.library, data.imagePaths);
  assert.equal(first.name, 'Summer');
  assert.equal(first.imageCount, 2);
  assert.notEqual(first.id, second.id);
  assert.equal(validateSequenceId(first.id), first.id);
  assert.deepEqual(Object.keys(first).sort(), ['createdAt', 'durationSeconds', 'id', 'imageCount', 'loop', 'name', 'thumbnailSize', 'updatedAt']);
  assert.deepEqual(await listSequences(data.filename), [first, second]);
  const stored = await readSequenceStore(data.filename);
  assert.equal(stored.version, 1);
  assert.deepEqual(stored.sequences[0].filePaths, [data.imagePaths.get(c), data.imagePaths.get(a)]);
  assert.deepEqual(stored.sequences[1].filePaths, [data.imagePaths.get(b)]);
  const loaded = await loadSequence(data.filename, first.id);
  assert.deepEqual(loaded.library.orderedIds, [c, a]);
  assert.deepEqual(loaded.library.images.map((image) => image.id), [c, a]);
  assert.equal(loaded.library.durationSeconds, 3.5);
  assert.equal(loaded.library.loop, false);
  assert.equal(loaded.library.thumbnailSize, 297);
  assert.equal(loaded.missingCount, 0);
  assert.deepEqual(loaded.sequence, first);
  stored.sequences.length = 0;
  assert.deepEqual(await listSequences(data.filename), [first, second], 'Returned data must not mutate later disk reads');
  assert.deepEqual(data.library, priorLibrary);
  assert.deepEqual([...data.imagePaths], priorPaths);
  assert.deepEqual(await snapshot(data.sources), before, 'Saving/loading must never write originals or generate thumbnails');
  assert.deepEqual(await fs.readdir(path.dirname(data.filename)), ['saved-sequences.json']);
});

test('explicit updates preserve identity/creation time and deletion affects only the requested snapshot', async (t) => {
  const data = await fixture(t);
  const first = await saveSequence(data.filename, request(data.library), data.library, data.imagePaths);
  const second = await saveSequence(data.filename, request(data.library, 'Winter'), data.library, data.imagePaths);
  const updated = await saveSequence(data.filename, { ...request(data.library, 'Autumn', {
    orderedIds: [data.library.orderedIds[1]], durationSeconds: 9, loop: true, thumbnailSize: 180,
  }), id: first.id }, data.library, data.imagePaths);
  assert.equal(updated.id, first.id);
  assert.equal(updated.createdAt, first.createdAt);
  assert.ok(updated.updatedAt >= first.updatedAt);
  assert.equal(updated.name, 'Autumn');
  assert.equal(updated.imageCount, 1);
  assert.deepEqual(await listSequences(data.filename), [updated, second]);
  assert.equal((await loadSequence(data.filename, first.id)).library.durationSeconds, 9);
  assert.deepEqual(await deleteSequence(data.filename, first.id), { ok: true });
  assert.deepEqual(await listSequences(data.filename), [second]);
  await assert.rejects(loadSequence(data.filename, first.id), /no longer exists/);
  await assert.rejects(deleteSequence(data.filename, first.id), /no longer exists/);
  await deleteSequence(data.filename, second.id);
  assert.deepEqual(await listSequences(data.filename), []);
  assert.deepEqual(await readSequenceStore(data.filename), { version: 1, sequences: [] });
});

test('case-insensitive name collisions and unknown update IDs cannot silently overwrite saved sequences', async (t) => {
  const data = await fixture(t);
  const first = await saveSequence(data.filename, request(data.library), data.library, data.imagePaths);
  const second = await saveSequence(data.filename, request(data.library, 'Winter'), data.library, data.imagePaths);
  const before = await fs.readFile(data.filename, 'utf8');
  await assert.rejects(saveSequence(data.filename, request(data.library, ' summer '), data.library, data.imagePaths), /already exists/);
  await assert.rejects(saveSequence(data.filename, { ...request(data.library, 'SUMMER'), id: second.id }, data.library, data.imagePaths), /already exists/);
  await assert.rejects(saveSequence(data.filename, { ...request(data.library, 'Missing'), id: crypto.randomUUID() }, data.library, data.imagePaths), /no longer exists/);
  assert.equal(await fs.readFile(data.filename, 'utf8'), before);
  const renamed = await saveSequence(data.filename, { ...request(data.library, 'SUMMER'), id: first.id }, data.library, data.imagePaths);
  assert.equal(renamed.name, 'SUMMER', 'An explicit update may change its own name casing');
});

test('sequence requests strictly validate names, IDs, image selection, settings, and narrow payload shapes', async (t) => {
  const data = await fixture(t);
  const valid = request(data.library);
  const normalized = validateSequenceRequest(valid);
  assert.notEqual(normalized.options.orderedIds, valid.options.orderedIds);
  for (const name of ['', '   ', 'x'.repeat(81), 'line\nbreak', '\tSummer', 'bad\u007f', 42, null]) {
    assert.throws(() => validateSequenceRequest({ ...valid, name }), /name/);
  }
  assert.equal(validateSequenceRequest({ ...valid, name: 'x'.repeat(80) }).name.length, 80);
  for (const id of [null, '', 42, 'not-an-id', firstInvalidId()]) {
    assert.throws(() => validateSequenceRequest({ ...valid, id }), /saved sequence/);
    assert.throws(() => validateSequenceId(id), /saved sequence/);
  }
  for (const malformed of [null, [], { ...valid, extra: true }, { ...valid, options: { ...valid.options, filePaths: [] } }]) {
    assert.throws(() => validateSequenceRequest(malformed), /settings/);
  }
  for (const options of [{ orderedIds: [] }, { orderedIds: ['unknown'] }, { orderedIds: [data.library.orderedIds[0], data.library.orderedIds[0]] },
    { durationSeconds: 0 }, { durationSeconds: NaN }, { loop: 'yes' }, { thumbnailSize: 100 }]) {
    await assert.rejects(saveSequence(data.filename, request(data.library, 'Invalid', options), data.library, data.imagePaths));
  }
  await assert.rejects(fs.stat(data.filename), { code: 'ENOENT' });
  const missingMap = new Map(data.imagePaths);
  missingMap.delete(data.library.orderedIds[0]);
  await assert.rejects(saveSequence(data.filename, valid, data.library, missingMap), /original file path/);
  data.library.thumbnailSize = 310;
  const withoutSize = request(data.library);
  delete withoutSize.options.thumbnailSize;
  assert.equal((await saveSequence(data.filename, withoutSize, data.library, data.imagePaths)).thumbnailSize, 310);
});

function firstInvalidId() {
  return '00000000-0000-0000-0000-000000000000';
}

test('partial missing loads preserve saved references and repaired originals restore the full chosen order', async (t) => {
  const data = await fixture(t);
  const order = [...data.library.orderedIds].reverse();
  const originalSources = await snapshot(data.sources);
  const saved = await saveSequence(data.filename, request(data.library, 'Travel', { orderedIds: order }), data.library, data.imagePaths);
  const before = await fs.readFile(data.filename, 'utf8');
  await fs.rename(data.files[1], data.files[1] + '.offline');
  const partial = await loadSequence(data.filename, saved.id);
  assert.deepEqual(partial.library.orderedIds, [order[0], order[2]]);
  assert.equal(partial.missingCount, 1);
  assert.equal(partial.sequence.imageCount, 3);
  assert.equal(await fs.readFile(data.filename, 'utf8'), before, 'A missing file load must not rewrite the saved snapshot');
  await fs.rename(data.files[1] + '.offline', data.files[1]);
  assert.deepEqual((await loadSequence(data.filename, saved.id)).library.orderedIds, order);
  assert.deepEqual(await snapshot(data.sources), originalSources);
  await Promise.all(data.files.map((filename) => fs.rename(filename, filename + '.offline')));
  await assert.rejects(loadSequence(data.filename, saved.id), /None of the images/);
  assert.equal(await fs.readFile(data.filename, 'utf8'), before);
  await Promise.all(data.files.map((filename) => fs.rename(filename + '.offline', filename)));
  assert.equal((await loadSequence(data.filename, saved.id)).missingCount, 0);
});

test('corrupt or unsupported stores block every operation without overwriting their existing bytes', async (t) => {
  const data = await fixture(t);
  const saved = await saveSequence(data.filename, request(data.library), data.library, data.imagePaths);
  const validStore = await readSequenceStore(data.filename);
  const invalidStores = [
    'not json', JSON.stringify({ ...validStore, version: 99 }),
    JSON.stringify({ ...validStore, sequences: [...validStore.sequences, validStore.sequences[0]] }),
    JSON.stringify({ ...validStore, sequences: [{ ...validStore.sequences[0], filePaths: ['relative.png'] }] }),
    JSON.stringify({ ...validStore, sequences: [{ ...validStore.sequences[0], thumbnailSize: 500 }] }),
    JSON.stringify({ ...validStore, sequences: [{ ...validStore.sequences[0], extra: 'unexpected' }] }),
  ];
  for (const contents of invalidStores) {
    await fs.writeFile(data.filename, contents);
    for (const operation of [() => listSequences(data.filename),
      () => saveSequence(data.filename, request(data.library, 'Another'), data.library, data.imagePaths),
      () => loadSequence(data.filename, saved.id), () => deleteSequence(data.filename, saved.id)]) {
      await assert.rejects(operation(), /damaged or unsupported/);
      assert.equal(await fs.readFile(data.filename, 'utf8'), contents);
    }
  }
});

test('failed atomic writes retain prior snapshots and do not commit a requested update or deletion', async (t) => {
  const data = await fixture(t);
  const saved = await saveSequence(data.filename, request(data.library), data.library, data.imagePaths);
  const before = await fs.readFile(data.filename, 'utf8');
  const blockedTemporaryFile = `${data.filename}.${process.pid}.tmp`;
  await fs.mkdir(blockedTemporaryFile);
  await assert.rejects(saveSequence(data.filename, { ...request(data.library, 'Changed'), id: saved.id }, data.library, data.imagePaths), /Could not save your sequences/);
  await assert.rejects(deleteSequence(data.filename, saved.id), /Could not save your sequences/);
  assert.equal(await fs.readFile(data.filename, 'utf8'), before);
  assert.deepEqual(await listSequences(data.filename), [saved]);
  await fs.rmdir(blockedTemporaryFile);
  await deleteSequence(data.filename, saved.id);
  assert.deepEqual(await listSequences(data.filename), []);
  assert.deepEqual(await fs.readdir(path.dirname(data.filename)), ['saved-sequences.json']);
});
