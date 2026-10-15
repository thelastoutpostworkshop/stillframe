'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createImageId, isSupportedImage, normalizeStoredSettings, restoreImageFiles, validatePlaybackOptions } = require('./library.cjs');

const SEQUENCE_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const RECORD_KEYS = ['id', 'name', 'filePaths', 'durationSeconds', 'loop', 'thumbnailSize', 'createdAt', 'updatedAt'];

function hasShape(value, required, optional = []) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  const allowed = new Set([...required, ...optional]);
  return (prototype === Object.prototype || prototype === null)
    && required.every((key) => Object.hasOwn(value, key))
    && Object.keys(value).every((key) => allowed.has(key));
}

function normalizeSequenceName(name) {
  if (typeof name !== 'string' || /[\u0000-\u001f\u007f-\u009f]/u.test(name)) {
    throw new Error('Choose a sequence name without control characters.');
  }
  const trimmed = name.trim();
  if (!trimmed.length || trimmed.length > 80) throw new Error('Choose a sequence name between 1 and 80 characters.');
  return trimmed;
}

function validateSequenceId(id) {
  if (typeof id !== 'string' || !SEQUENCE_ID.test(id)) throw new Error('Choose a valid saved sequence.');
  return id;
}

function validateSequenceRequest(request) {
  if (!hasShape(request, ['name', 'options'], ['id'])
    || !hasShape(request.options, ['orderedIds', 'durationSeconds', 'loop'], ['thumbnailSize'])) {
    throw new Error('Provide a sequence name and its slideshow settings.');
  }
  const name = normalizeSequenceName(request.name);
  const id = request.id === undefined ? undefined : validateSequenceId(request.id);
  const candidateImages = Array.isArray(request.options.orderedIds)
    ? request.options.orderedIds.map((imageId) => ({ id: imageId })) : [];
  const options = validatePlaybackOptions(request.options, candidateImages, { allowEmpty: true });
  return { name, ...(id === undefined ? {} : { id }), options };
}

function validateCreateSequenceRequest(request) {
  if (!hasShape(request, ['name', 'settings'])
    || !hasShape(request.settings, ['durationSeconds', 'loop'], ['thumbnailSize'])) {
    throw new Error('Provide a sequence name and its slideshow settings.');
  }
  const validated = validateSequenceRequest({ name: request.name, options: { ...request.settings, orderedIds: [] } });
  const { orderedIds, ...settings } = validated.options;
  return { name: validated.name, settings };
}

function metadata(sequence) {
  return {
    id: sequence.id, name: sequence.name, imageCount: sequence.filePaths.length,
    durationSeconds: sequence.durationSeconds, loop: sequence.loop, thumbnailSize: sequence.thumbnailSize,
    createdAt: sequence.createdAt, updatedAt: sequence.updatedAt,
  };
}

function validTimestamp(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

function validateStore(store) {
  if (!hasShape(store, ['version', 'sequences']) || store.version !== 1 || !Array.isArray(store.sequences)) {
    throw new Error('Unsupported sequence store.');
  }
  const ids = new Set();
  const names = new Set();
  for (const sequence of store.sequences) {
    if (!hasShape(sequence, RECORD_KEYS)) throw new Error('Invalid saved sequence.');
    validateSequenceId(sequence.id);
    if (normalizeSequenceName(sequence.name) !== sequence.name || ids.has(sequence.id) || names.has(sequence.name.toLowerCase())) {
      throw new Error('Invalid or duplicate saved sequence name.');
    }
    if (!validTimestamp(sequence.createdAt) || !validTimestamp(sequence.updatedAt)
      || Date.parse(sequence.updatedAt) < Date.parse(sequence.createdAt) || !Array.isArray(sequence.filePaths)) {
      throw new Error('Invalid saved sequence contents.');
    }
    const fileIds = new Set();
    for (const filePath of sequence.filePaths) {
      if (typeof filePath !== 'string' || filePath.includes('\0') || !path.isAbsolute(filePath) || !isSupportedImage(filePath)) {
        throw new Error('Invalid original image path.');
      }
      const imageId = createImageId(filePath);
      if (fileIds.has(imageId)) throw new Error('Duplicate original image path.');
      fileIds.add(imageId);
    }
    validatePlaybackOptions({ orderedIds: [], durationSeconds: sequence.durationSeconds, loop: sequence.loop,
      thumbnailSize: sequence.thumbnailSize }, [], { allowEmpty: true });
    ids.add(sequence.id);
    names.add(sequence.name.toLowerCase());
  }
  return store;
}

async function readSequenceStore(filename) {
  let contents;
  try {
    contents = await fs.readFile(filename, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { version: 1, sequences: [] };
    throw new Error(`Could not read your saved sequences: ${error.message}`);
  }
  try {
    return validateStore(JSON.parse(contents));
  } catch {
    throw new Error('Your saved sequences file is damaged or unsupported. It has been left unchanged.');
  }
}

async function writeSequenceStore(filename, store) {
  validateStore(store);
  await writeStoreContents(filename, JSON.stringify(store, null, 2));
}

async function writeStoreContents(filename, contents) {
  const temporaryFile = `${filename}.${process.pid}.tmp`;
  try {
    await fs.mkdir(path.dirname(filename), { recursive: true });
    await fs.writeFile(temporaryFile, contents, 'utf8');
    await fs.rename(temporaryFile, filename);
  } catch (error) {
    await fs.unlink(temporaryFile).catch(() => {});
    throw new Error(`Could not save your sequences: ${error.message}`);
  }
}

async function readStoreContents(filename) {
  try { return await fs.readFile(filename, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

// Main serializes this operation, allowing a failed autosession commit to undo its catalog change.
async function withSequenceRollback(filename, action) {
  const original = await readStoreContents(filename);
  try {
    return await action();
  } catch (error) {
    try {
      if (await readStoreContents(filename) !== original) {
        if (original === null) await fs.unlink(filename);
        else await writeStoreContents(filename, original);
      }
    } catch (rollbackError) {
      throw new Error(`${error.message} The saved sequence could not be restored: ${rollbackError.message}`);
    }
    throw error;
  }
}

async function listSequences(filename) {
  return (await readSequenceStore(filename)).sequences.map(metadata);
}

async function saveSequence(filename, request, library, imagePaths) {
  const validated = validateSequenceRequest(request);
  const options = validatePlaybackOptions(validated.options, library?.images || [], { allowEmpty: true });
  const store = await readSequenceStore(filename);
  const existingIndex = validated.id === undefined ? -1 : store.sequences.findIndex((item) => item.id === validated.id);
  if (validated.id !== undefined && existingIndex < 0) throw new Error('That saved sequence no longer exists.');
  if (store.sequences.some((item) => item.id !== validated.id && item.name.toLowerCase() === validated.name.toLowerCase())) {
    throw new Error('A sequence with that name already exists. Choose another name.');
  }
  const filePaths = options.orderedIds.map((id) => {
    const originalPath = imagePaths.get(id);
    if (typeof originalPath !== 'string' || !path.isAbsolute(originalPath) || createImageId(originalPath) !== id) {
      throw new Error('An image is missing its original file path. Add the image again before saving.');
    }
    return originalPath;
  });
  const existing = existingIndex < 0 ? null : store.sequences[existingIndex];
  const settings = normalizeStoredSettings({ ...library, ...options });
  if (existing && existing.name === validated.name && sameSnapshot(existing, filePaths, settings)) return metadata(existing);
  const now = new Date(Math.max(Date.now(), existing ? Date.parse(existing.updatedAt) : 0)).toISOString();
  const sequence = {
    id: existing?.id || crypto.randomUUID(), name: validated.name, filePaths,
    ...settings,
    createdAt: existing?.createdAt || now, updatedAt: now,
  };
  const sequences = [...store.sequences];
  if (existingIndex < 0) sequences.push(sequence);
  else sequences[existingIndex] = sequence;
  await writeSequenceStore(filename, { version: 1, sequences });
  return metadata(sequence);
}

function sameSnapshot(sequence, filePaths, settings) {
  return sequence.filePaths.length === filePaths.length && sequence.filePaths.every((item, index) => item === filePaths[index])
    && sequence.durationSeconds === settings.durationSeconds && sequence.loop === settings.loop
    && sequence.thumbnailSize === settings.thumbnailSize;
}

async function createSequence(filename, request, currentSettings = {}) {
  const validated = validateCreateSequenceRequest(request);
  return saveSequence(filename, { name: validated.name, options: { orderedIds: [],
    ...normalizeStoredSettings({ ...currentSettings, ...validated.settings }) } }, { images: [] }, new Map());
}

async function findSequence(filename, id) {
  validateSequenceId(id);
  const sequence = (await readSequenceStore(filename)).sequences.find((item) => item.id === id);
  return sequence ? metadata(sequence) : null;
}

/** Preserve unseen originals before their next surviving saved anchor while editing visible images. */
function mergeUnseenPaths(savedPaths, selectedPaths, knownImageIds) {
  const selectedIds = new Set(selectedPaths.map((filePath) => createImageId(filePath)));
  const anchors = new Map();
  let pending = [];
  for (const filePath of savedPaths) {
    const id = createImageId(filePath);
    if (selectedIds.has(id)) {
      if (pending.length) anchors.set(id, pending);
      pending = [];
    } else if (!knownImageIds.has(id)) pending.push(filePath);
  }
  const merged = [];
  for (const filePath of selectedPaths) {
    const before = anchors.get(createImageId(filePath));
    if (before) for (const missing of before) merged.push(missing);
    merged.push(filePath);
  }
  return merged.concat(pending);
}

async function autosaveSequence(filename, id, library, imagePaths, previousLibrary = library) {
  validateSequenceId(id);
  const options = validatePlaybackOptions(library, library.images, { allowEmpty: true });
  const store = await readSequenceStore(filename);
  const index = store.sequences.findIndex((item) => item.id === id);
  if (index < 0) return null;
  const existing = store.sequences[index];
  const selectedPaths = options.orderedIds.map((imageId) => {
    const filePath = imagePaths.get(imageId);
    if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || createImageId(filePath) !== imageId) {
      throw new Error('An image is missing its original file path. Add the image again before saving.');
    }
    return filePath;
  });
  const known = new Set((previousLibrary?.images || []).map((image) => image.id));
  const filePaths = mergeUnseenPaths(existing.filePaths, selectedPaths, known);
  const settings = normalizeStoredSettings(library);
  if (sameSnapshot(existing, filePaths, settings)) return metadata(existing);
  const sequence = { ...existing, filePaths, ...settings,
    updatedAt: new Date(Math.max(Date.now(), Date.parse(existing.updatedAt))).toISOString() };
  const sequences = [...store.sequences];
  sequences[index] = sequence;
  await writeSequenceStore(filename, { version: 1, sequences });
  return metadata(sequence);
}

async function loadSequence(filename, id) {
  validateSequenceId(id);
  const sequence = (await readSequenceStore(filename)).sequences.find((item) => item.id === id);
  if (!sequence) throw new Error('That saved sequence no longer exists.');
  const restored = await restoreImageFiles({ ...sequence, orderedIds: sequence.filePaths.map((filePath) => createImageId(filePath)) });
  if (sequence.filePaths.length && !restored.library.orderedIds.length) {
    throw new Error('None of the images in this saved sequence are currently available. Reconnect the originals and try again.');
  }
  return { ...restored, sequence: metadata(sequence), missingCount: sequence.filePaths.length - restored.library.orderedIds.length };
}

async function deleteSequence(filename, id) {
  validateSequenceId(id);
  const store = await readSequenceStore(filename);
  if (!store.sequences.some((item) => item.id === id)) throw new Error('That saved sequence no longer exists.');
  await writeSequenceStore(filename, { version: 1, sequences: store.sequences.filter((item) => item.id !== id) });
  return { ok: true };
}

module.exports = { validateSequenceId, validateSequenceRequest, validateCreateSequenceRequest, readSequenceStore,
  listSequences, saveSequence, createSequence, findSequence, autosaveSequence, loadSequence, deleteSequence, withSequenceRollback };
