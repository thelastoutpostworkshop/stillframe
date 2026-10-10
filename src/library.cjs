'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const SUPPORTED_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.avif']);
const DEFAULT_SETTINGS = Object.freeze({ durationSeconds: 5, loop: true, thumbnailSize: 220 });
const filenameCollator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

function isSupportedImage(filename) {
  return SUPPORTED_EXTENSIONS.has(path.extname(filename).toLowerCase());
}

function compareImageNames(a, b) {
  return filenameCollator.compare(a, b) || a.localeCompare(b, 'en');
}

function createImageId(filePath, platform = process.platform) {
  const normalizedPath = path.resolve(filePath);
  const stablePath = platform === 'win32' ? normalizedPath.toLowerCase() : normalizedPath;
  return crypto.createHash('sha256').update(stablePath).digest('hex');
}

function imageRecord(filePath) {
  const id = createImageId(filePath);
  return { id, name: path.basename(filePath), src: `slideshow-media://image/${id}` };
}

function emptyLibrary(settings = {}) {
  return { images: [], orderedIds: [], ...normalizeStoredSettings(settings), addedCount: 0, skippedCount: 0 };
}

async function resolveImagePaths(filePaths) {
  if (!Array.isArray(filePaths)) throw new Error('The image files must be a list.');
  return Promise.all(filePaths.map(async (filePath) => {
    if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || !isSupportedImage(filePath)) return null;
    try {
      const canonicalPath = await fs.realpath(filePath);
      if (!isSupportedImage(canonicalPath) || !(await fs.stat(canonicalPath)).isFile()) return null;
      return { filePath: canonicalPath, image: imageRecord(canonicalPath) };
    } catch {
      return null;
    }
  }));
}

function validateImportPlacement(placement) {
  if (placement === undefined) return undefined;
  if (!placement || typeof placement !== 'object' || Array.isArray(placement)
    || Object.keys(placement).length !== 1 || Object.keys(placement)[0] !== 'beforeId'
    || (placement.beforeId !== null && typeof placement.beforeId !== 'string')) {
    throw new Error('Choose a valid image insertion position.');
  }
  return { beforeId: placement.beforeId };
}

/** Import original files in supplied order without copying or generating previews. */
async function addImageFiles(filePaths, currentLibrary = null, currentImagePaths = new Map(), placement) {
  const insertion = validateImportPlacement(placement);
  const current = currentLibrary || emptyLibrary();
  const images = current.images.map((image) => ({ ...image }));
  const orderedIds = [...current.orderedIds];
  const addedIds = [];
  const imagePaths = new Map(currentImagePaths);
  const positions = new Map(images.map((image, index) => [image.id, index]));
  const selected = new Set(orderedIds);
  let addedCount = 0;
  let skippedCount = 0;
  const resolved = await resolveImagePaths(filePaths);
  for (const result of resolved) {
    if (!result) { skippedCount += 1; continue; }
    const { image, filePath } = result;
    imagePaths.set(image.id, filePath);
    if (positions.has(image.id)) images[positions.get(image.id)] = image;
    else {
      positions.set(image.id, images.length);
      images.push(image);
    }
    if (selected.has(image.id)) { skippedCount += 1; continue; }
    selected.add(image.id);
    addedIds.push(image.id);
    addedCount += 1;
  }
  const anchorIndex = typeof insertion?.beforeId === 'string' ? orderedIds.indexOf(insertion.beforeId) : -1;
  const insertionIndex = anchorIndex >= 0 ? anchorIndex : orderedIds.length;
  const placedOrder = orderedIds.slice(0, insertionIndex).concat(addedIds, orderedIds.slice(insertionIndex));
  return {
    library: { images, orderedIds: placedOrder, ...normalizeStoredSettings(current), addedCount, skippedCount },
    imagePaths,
  };
}

/** Restore only the saved individual paths; never discover other files nearby. */
async function restoreImageFiles(saved) {
  const resolved = await resolveImagePaths(saved.filePaths);
  const images = [];
  const imagePaths = new Map();
  for (const result of resolved) {
    if (!result || imagePaths.has(result.image.id)) continue;
    images.push(result.image);
    imagePaths.set(result.image.id, result.filePath);
  }
  return {
    library: {
      images,
      orderedIds: reconcileOrder(images, saved.orderedIds, images.map((image) => image.id)),
      ...normalizeStoredSettings(saved),
      addedCount: 0,
      skippedCount: 0,
    },
    imagePaths,
  };
}

function createSession(library, imagePaths) {
  return {
    version: 2,
    filePaths: library.images.map((image) => {
      const filePath = imagePaths.get(image.id);
      if (!filePath) throw new Error('An image is missing its original file path.');
      return filePath;
    }),
    orderedIds: [...library.orderedIds],
    ...normalizeStoredSettings(library),
  };
}

function normalizeStoredSettings(settings = {}) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) settings = {};
  return {
    durationSeconds: typeof settings.durationSeconds === 'number'
      && Number.isFinite(settings.durationSeconds)
      && settings.durationSeconds >= 1
      && settings.durationSeconds <= 3600
      ? settings.durationSeconds : DEFAULT_SETTINGS.durationSeconds,
    loop: typeof settings.loop === 'boolean' ? settings.loop : DEFAULT_SETTINGS.loop,
    thumbnailSize: Number.isInteger(settings.thumbnailSize)
      && settings.thumbnailSize >= 160
      && settings.thumbnailSize <= 360
      ? settings.thumbnailSize : DEFAULT_SETTINGS.thumbnailSize,
  };
}

/** Keep the user's surviving order, then append newly discovered files. */
function reconcileOrder(images, orderedIds, previousImageIds) {
  const currentIds = images.map((image) => image.id);
  const available = new Set(currentIds);
  const seen = new Set();
  const order = [];

  if (Array.isArray(orderedIds)) {
    for (const id of orderedIds) {
      if (available.has(id) && !seen.has(id)) {
        seen.add(id);
        order.push(id);
      }
    }
  }

  // Remember the prior folder inventory so deliberately excluded images stay excluded.
  const previous = Array.isArray(orderedIds) && Array.isArray(previousImageIds)
    ? new Set(previousImageIds) : null;
  for (const id of currentIds) {
    if (!seen.has(id) && (!previous || !previous.has(id))) {
      seen.add(id);
      order.push(id);
    }
  }
  return order;
}

function validatePlaybackOptions(options, images, { allowEmpty = false } = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('Slideshow settings are required.');
  }
  const { orderedIds, durationSeconds, loop } = options;
  if (!Array.isArray(orderedIds)) {
    throw new Error('The image order must be a list.');
  }
  if (!allowEmpty && orderedIds.length === 0) {
    throw new Error('Add at least one image before launching the slideshow.');
  }
  if (typeof durationSeconds !== 'number' || !Number.isFinite(durationSeconds)
    || durationSeconds < 1 || durationSeconds > 3600) {
    throw new Error('Choose a duration between 1 and 3600 seconds.');
  }
  if (typeof loop !== 'boolean') {
    throw new Error('The repeat setting must be true or false.');
  }
  if (options.thumbnailSize !== undefined && (!Number.isInteger(options.thumbnailSize)
    || options.thumbnailSize < 160 || options.thumbnailSize > 360)) {
    throw new Error('Choose a whole-number thumbnail size between 160 and 360 pixels.');
  }

  const knownIds = new Set(images.map((image) => image.id));
  const seen = new Set();
  for (const id of orderedIds) {
    if (typeof id !== 'string' || !knownIds.has(id)) {
      throw new Error('The image order contains an unknown image. Add the image files again.');
    }
    if (seen.has(id)) {
      throw new Error('Each image can appear only once in the slideshow.');
    }
    seen.add(id);
  }
  return {
    orderedIds: [...orderedIds], durationSeconds, loop,
    ...(options.thumbnailSize !== undefined ? { thumbnailSize: options.thumbnailSize } : {}),
  };
}

// Retained only to migrate an existing version 1 folder session once.
async function scanImageFolder(folderPath, saved = {}) {
  const canonicalFolder = await fs.realpath(folderPath);
  if (!(await fs.stat(canonicalFolder)).isDirectory()) {
    throw new Error('Choose a folder containing images.');
  }
  const entries = await fs.readdir(canonicalFolder, { withFileTypes: true });
  const filenames = entries
    .filter((entry) => entry.isFile() && isSupportedImage(entry.name))
    .map((entry) => entry.name)
    .sort(compareImageNames);
  const imagePaths = new Map();
  const images = filenames.map((name) => {
    const filePath = path.join(canonicalFolder, name);
    const id = createImageId(filePath);
    imagePaths.set(id, filePath);
    return { id, name, src: `slideshow-media://image/${id}` };
  });
  return {
    library: {
      images,
      orderedIds: reconcileOrder(images, saved.orderedIds, saved.imageIds),
      ...normalizeStoredSettings(saved),
      addedCount: 0,
      skippedCount: 0,
    },
    imagePaths,
  };
}

module.exports = {
  SUPPORTED_EXTENSIONS,
  DEFAULT_SETTINGS,
  isSupportedImage,
  compareImageNames,
  createImageId,
  emptyLibrary,
  validateImportPlacement,
  addImageFiles,
  restoreImageFiles,
  createSession,
  normalizeStoredSettings,
  reconcileOrder,
  validatePlaybackOptions,
  scanImageFolder,
};
