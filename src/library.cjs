'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const SUPPORTED_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.avif']);
const DEFAULT_SETTINGS = Object.freeze({ durationSeconds: 5, loop: true });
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

function normalizeStoredSettings(settings = {}) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) settings = {};
  return {
    durationSeconds: typeof settings.durationSeconds === 'number'
      && Number.isFinite(settings.durationSeconds)
      && settings.durationSeconds >= 1
      && settings.durationSeconds <= 3600
      ? settings.durationSeconds : DEFAULT_SETTINGS.durationSeconds,
    loop: typeof settings.loop === 'boolean' ? settings.loop : DEFAULT_SETTINGS.loop,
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

  const knownIds = new Set(images.map((image) => image.id));
  const seen = new Set();
  for (const id of orderedIds) {
    if (typeof id !== 'string' || !knownIds.has(id)) {
      throw new Error('The image order contains an unknown image. Choose the folder again.');
    }
    if (seen.has(id)) {
      throw new Error('Each image can appear only once in the slideshow.');
    }
    seen.add(id);
  }
  return { orderedIds: [...orderedIds], durationSeconds, loop };
}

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
      folderPath: canonicalFolder,
      folderName: path.basename(canonicalFolder) || canonicalFolder,
      images,
      orderedIds: reconcileOrder(images, saved.orderedIds, saved.imageIds),
      ...normalizeStoredSettings(saved),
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
  normalizeStoredSettings,
  reconcileOrder,
  validatePlaybackOptions,
  scanImageFolder,
};
