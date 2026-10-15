'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { addImageFiles, restoreImageFiles } = require('../src/library.cjs');
const { validateSequenceId, validateSequenceRequest, validateCreateSequenceRequest, readSequenceStore, listSequences,
  saveSequence, createSequence, findSequence, autosaveSequence, loadSequence, deleteSequence, withSequenceRollback } = require('../src/sequences.cjs');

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
  for (const options of [{ orderedIds: ['unknown'] }, { orderedIds: [data.library.orderedIds[0], data.library.orderedIds[0]] },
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

test('new empty sequences and empty copies load successfully while retaining their valid preferences', async (t) => {
  const data = await fixture(t);
  const before = await snapshot(data.sources);
  const originalLibrary = structuredClone(data.library);
  const created = await createSequence(data.filename, { name: '  Empty  ', settings: { durationSeconds: 11, loop: false } }, { thumbnailSize: 310 });
  assert.equal(created.name, 'Empty');
  assert.equal(created.imageCount, 0);
  const loaded = await loadSequence(data.filename, created.id);
  assert.deepEqual(loaded.library.images, []);
  assert.deepEqual(loaded.library.orderedIds, []);
  assert.equal(loaded.library.durationSeconds, 11);
  assert.equal(loaded.library.loop, false);
  assert.equal(loaded.library.thumbnailSize, 310);
  assert.equal(loaded.missingCount, 0);
  const copied = await saveSequence(data.filename, request(data.library, 'Empty copy', { orderedIds: [] }), data.library, data.imagePaths);
  assert.equal(copied.imageCount, 0);
  assert.deepEqual((await loadSequence(data.filename, copied.id)).library.orderedIds, []);
  for (const malformed of [null, [], { name: 'X', settings: {} }, { name: 'X', settings: { durationSeconds: 1, loop: true, orderedIds: [] } },
    { name: 'X', settings: { durationSeconds: 1, loop: true }, id: created.id },
    { name: 'X', settings: { durationSeconds: 0, loop: true } }]) {
    assert.throws(() => validateCreateSequenceRequest(malformed));
  }
  await assert.rejects(createSequence(data.filename, { name: 'empty', settings: { durationSeconds: 5, loop: true } }), /already exists/);
  assert.deepEqual(data.library, originalLibrary);
  assert.deepEqual(await snapshot(data.sources), before);
});

test('autosaving changes only the authoritative ID through settings, reorder, import and intentional emptying', async (t) => {
  const data = await fixture(t);
  const first = await saveSequence(data.filename, request(data.library, 'Active'), data.library, data.imagePaths);
  const other = await saveSequence(data.filename, request(data.library, 'Selected elsewhere', { orderedIds: [data.library.orderedIds[1]] }), data.library, data.imagePaths);
  const otherBefore = (await readSequenceStore(data.filename)).sequences.find((item) => item.id === other.id);
  const active = await loadSequence(data.filename, first.id);
  const [a, , c] = active.library.orderedIds;
  const edited = { ...active.library, orderedIds: [c, a], durationSeconds: 8, loop: true, thumbnailSize: 260 };
  const metadata = await autosaveSequence(data.filename, first.id, edited, active.imagePaths, active.library);
  assert.equal(metadata.id, first.id);
  assert.equal(metadata.imageCount, 2);
  assert.equal(metadata.durationSeconds, 8);
  assert.equal(metadata.loop, true);
  assert.equal(metadata.thumbnailSize, 260);
  assert.deepEqual((await loadSequence(data.filename, first.id)).library.orderedIds, [c, a]);
  const newPath = path.join(data.sources, 'new.png');
  await fs.writeFile(newPath, 'original new');
  const imported = await addImageFiles([newPath], edited, active.imagePaths, { beforeId: a });
  await autosaveSequence(data.filename, first.id, imported.library, imported.imagePaths, edited);
  assert.deepEqual((await loadSequence(data.filename, first.id)).library.orderedIds, imported.library.orderedIds);
  await autosaveSequence(data.filename, first.id, { ...imported.library, orderedIds: [] }, imported.imagePaths, imported.library);
  assert.deepEqual((await loadSequence(data.filename, first.id)).library.orderedIds, []);
  assert.deepEqual((await readSequenceStore(data.filename)).sequences.find((item) => item.id === other.id), otherBefore);
});

test('no-op autosaves and explicit identical saves preserve catalog bytes, timestamps and file modification time', async (t) => {
  const data = await fixture(t);
  const saved = await saveSequence(data.filename, request(data.library), data.library, data.imagePaths);
  const active = await loadSequence(data.filename, saved.id);
  const before = await fs.readFile(data.filename, 'utf8');
  const modified = (await fs.stat(data.filename)).mtimeMs;
  const blockedTemporaryFile = `${data.filename}.${process.pid}.tmp`;
  await fs.mkdir(blockedTemporaryFile);
  assert.deepEqual(await autosaveSequence(data.filename, saved.id, active.library, active.imagePaths), saved);
  assert.deepEqual(await saveSequence(data.filename, { ...request(active.library), id: saved.id }, active.library, active.imagePaths), saved);
  assert.equal(await fs.readFile(data.filename, 'utf8'), before);
  assert.equal((await fs.stat(data.filename)).mtimeMs, modified);
  assert.ok((await fs.stat(blockedTemporaryFile)).isDirectory(), 'No-op saves must not attempt a catalog replacement');
});

test('missing references follow surviving anchors during active preference, reorder, removal and import saves', async (t) => {
  const data = await fixture(t);
  const saved = await saveSequence(data.filename, request(data.library), data.library, data.imagePaths);
  const [a, b, c] = data.library.orderedIds;
  await fs.rename(data.files[1], data.files[1] + '.offline');
  const active = await loadSequence(data.filename, saved.id);
  const before = await fs.readFile(data.filename, 'utf8');
  await autosaveSequence(data.filename, saved.id, active.library, active.imagePaths);
  assert.equal(await fs.readFile(data.filename, 'utf8'), before, 'A passive missing-image save must remain a no-op');
  const edited = { ...active.library, orderedIds: [c, a], durationSeconds: 12 };
  await autosaveSequence(data.filename, saved.id, edited, active.imagePaths, active.library);
  let record = (await readSequenceStore(data.filename)).sequences[0];
  assert.deepEqual(record.filePaths, [data.imagePaths.get(b), data.imagePaths.get(c), data.imagePaths.get(a)]);
  const removed = { ...edited, orderedIds: [a] };
  await autosaveSequence(data.filename, saved.id, removed, active.imagePaths, edited);
  record = (await readSequenceStore(data.filename)).sequences[0];
  assert.deepEqual(record.filePaths, [data.imagePaths.get(b), data.imagePaths.get(a)], 'Known visible removals drop while unseen originals survive');
  const newPath = path.join(data.sources, 'new.png');
  await fs.writeFile(newPath, 'original new');
  const imported = await addImageFiles([newPath], removed, active.imagePaths);
  await autosaveSequence(data.filename, saved.id, imported.library, imported.imagePaths, removed);
  record = (await readSequenceStore(data.filename)).sequences[0];
  assert.deepEqual(record.filePaths, [data.imagePaths.get(b), data.imagePaths.get(a), await fs.realpath(newPath)]);
  await fs.rename(data.files[1] + '.offline', data.files[1]);
  const repaired = await loadSequence(data.filename, saved.id);
  assert.deepEqual(repaired.library.orderedIds, [b, a, imported.library.orderedIds[1]]);
  assert.equal(repaired.library.durationSeconds, 12);
});

test('all-unavailable active sequences preserve references on preference saves and still reject explicit loading', async (t) => {
  const data = await fixture(t);
  const saved = await saveSequence(data.filename, request(data.library), data.library, data.imagePaths);
  const record = (await readSequenceStore(data.filename)).sequences[0];
  await Promise.all(data.files.map((filename) => fs.rename(filename, filename + '.offline')));
  const emptyRestore = await restoreImageFiles({ ...record, orderedIds: data.library.orderedIds });
  assert.deepEqual(emptyRestore.library.images, []);
  const changed = { ...emptyRestore.library, durationSeconds: 15, thumbnailSize: 300 };
  await autosaveSequence(data.filename, saved.id, changed, emptyRestore.imagePaths, emptyRestore.library);
  const retained = (await readSequenceStore(data.filename)).sequences[0];
  assert.deepEqual(retained.filePaths, record.filePaths);
  assert.equal(retained.durationSeconds, 15);
  assert.equal(retained.thumbnailSize, 300);
  await assert.rejects(loadSequence(data.filename, saved.id), /None of the images/);
  await Promise.all(data.files.map((filename) => fs.rename(filename + '.offline', filename)));
  assert.deepEqual((await loadSequence(data.filename, saved.id)).library.orderedIds, data.library.orderedIds);
});

test('stale autosave bindings detach without updating another sequence and corrupt active stores reject writes', async (t) => {
  const data = await fixture(t);
  const saved = await saveSequence(data.filename, request(data.library), data.library, data.imagePaths);
  const before = await fs.readFile(data.filename, 'utf8');
  const unknown = crypto.randomUUID();
  assert.equal(await findSequence(data.filename, unknown), null);
  assert.equal(await autosaveSequence(data.filename, unknown, data.library, data.imagePaths), null);
  assert.equal(await fs.readFile(data.filename, 'utf8'), before);
  await assert.rejects(autosaveSequence(data.filename, 'invalid', data.library, data.imagePaths), /valid saved sequence/);
  await fs.writeFile(data.filename, 'corrupt');
  await assert.rejects(autosaveSequence(data.filename, saved.id, data.library, data.imagePaths), /damaged or unsupported/);
  assert.equal(await fs.readFile(data.filename, 'utf8'), 'corrupt');
});

test('an autosession failure rolls back create, autosave and delete catalog changes without changing current inputs', async (t) => {
  const data = await fixture(t);
  const create = { name: 'New empty', settings: { durationSeconds: 5, loop: true } };
  await assert.rejects(withSequenceRollback(data.filename, async () => {
    await createSequence(data.filename, create);
    throw new Error('Autosession write failed');
  }), /Autosession write failed/);
  await assert.rejects(fs.stat(data.filename), { code: 'ENOENT' }, 'A failed New must not leave an orphan saved name');
  const saved = await saveSequence(data.filename, request(data.library), data.library, data.imagePaths);
  const active = await loadSequence(data.filename, saved.id);
  const originalLibrary = structuredClone(active.library);
  const before = await fs.readFile(data.filename, 'utf8');
  for (const change of [
    () => autosaveSequence(data.filename, saved.id, { ...active.library, orderedIds: [active.library.orderedIds[2]] }, active.imagePaths, active.library),
    () => saveSequence(data.filename, request(active.library, 'Save as copy'), active.library, active.imagePaths),
    () => deleteSequence(data.filename, saved.id),
  ]) {
    await assert.rejects(withSequenceRollback(data.filename, async () => {
      await change();
      throw new Error('Autosession write failed');
    }), /Autosession write failed/);
    assert.equal(await fs.readFile(data.filename, 'utf8'), before);
    assert.deepEqual(active.library, originalLibrary);
  }
});
