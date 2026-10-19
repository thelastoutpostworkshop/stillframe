'use strict';

const { app, BrowserWindow, dialog, ipcMain, Menu, net, powerSaveBlocker, protocol, screen, session } = require('electron');
const fs = require('node:fs/promises');
const { mkdirSync } = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { addImageFiles, createSession, emptyLibrary, normalizeStoredSettings, restoreImageFiles, scanImageFolder, validateImportPlacement, validatePlaybackOptions } = require('./library.cjs');
const { MIN_WINDOW_SIZE, readWindowState, writeWindowState } = require('./window-state.cjs');
const { validateSequenceId, validateSequenceRequest, validateCreateSequenceRequest, listSequences, saveSequence,
  createSequence, findSequence, autosaveSequence, loadSequence, deleteSequence, withSequenceRollback } = require('./sequences.cjs');

// Integration runs can keep their temporary preferences separate from the desktop app.
if (!app.isPackaged && process.env.STILLFRAME_USER_DATA) {
  const isolatedDirectory = path.resolve(process.env.STILLFRAME_USER_DATA);
  mkdirSync(isolatedDirectory, { recursive: true });
  app.setPath('userData', isolatedDirectory);
}

protocol.registerSchemesAsPrivileged([
  { scheme: 'slideshow-media', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

let organizerWindow = null;
let flushOrganizerWindowState = null;
let playerWindow = null;
let activeLibrary = null;
let activeSequenceId = null;
let activeSequenceMetadata = null;
let activeImagePaths = new Map();
let deferredUnavailableSession = null;
let playback = null;
let playbackImagePaths = new Map();
let mutationQueue = Promise.resolve();
let pendingMutations = 0;
let quitDrain = null;

const organizerFile = path.join(__dirname, 'index.html');
const playerFile = path.join(__dirname, 'player.html');
const organizerUrl = pathToFileURL(organizerFile).toString();
const playerUrl = pathToFileURL(playerFile).toString();

function enqueueMutation(action) {
  pendingMutations += 1;
  const operation = mutationQueue.then(action);
  mutationQueue = operation.catch(() => {}).finally(() => { pendingMutations -= 1; });
  return operation;
}

function sessionFile() {
  return path.join(app.getPath('userData'), 'slideshow-session.json');
}

function sequencesFile() {
  return path.join(app.getPath('userData'), 'saved-sequences.json');
}

async function readSession() {
  try {
    const saved = JSON.parse(await fs.readFile(sessionFile(), 'utf8'));
    return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : null;
  } catch {
    return null;
  }
}

async function persistLibrary(library, imagePaths = activeImagePaths, unavailableSession = deferredUnavailableSession) {
  if (!library) throw new Error('Add image files first.');
  // Keep an unavailable collection recoverable while changing only preferences.
  const saved = unavailableSession && library.images.length === 0
    ? { ...unavailableSession, version: unavailableSession.version === 2 ? 2 : 1, ...normalizeStoredSettings(library) }
    : createSession(library, imagePaths);
  if (saved.version === 2) saved.activeSequenceId = library.activeSequenceId || null;
  const filename = sessionFile();
  const temporaryFile = `${filename}.${process.pid}.tmp`;
  await fs.mkdir(path.dirname(filename), { recursive: true });
  try {
    await fs.writeFile(temporaryFile, JSON.stringify(saved, null, 2), 'utf8');
    await fs.rename(temporaryFile, filename);
  } catch (error) {
    await fs.unlink(temporaryFile).catch(() => {});
    throw new Error(`Could not save your slideshow settings: ${error.message}`);
  }
}

async function loadStoredLibrary({ migrateLegacy = true } = {}) {
  const saved = await readSession();
  if (saved?.version === 2 && Array.isArray(saved.filePaths)) {
    const restored = await restoreImageFiles(saved);
    return restoreSequenceBinding({
      ...restored,
      deferredUnavailableSession: saved.filePaths.length > 0 && restored.library.images.length === 0 ? saved : null,
    }, saved);
  }
  if (saved && (saved.version === 1 || saved.version === undefined) && typeof saved.folderPath === 'string') {
    let restored;
    try {
      restored = await scanImageFolder(saved.folderPath, saved);
    } catch {
      return restoreSequenceBinding({ library: emptyLibrary(saved), imagePaths: new Map(), deferredUnavailableSession: saved }, saved);
    }
    if (migrateLegacy) await persistLibrary(restored.library, restored.imagePaths, null);
    return restoreSequenceBinding({ ...restored, deferredUnavailableSession: null }, saved);
  }
  return restoreSequenceBinding({ library: emptyLibrary(saved), imagePaths: new Map(), deferredUnavailableSession: null }, saved);
}

async function restoreSequenceBinding(restored, saved) {
  let id = null;
  let sequence = null;
  try { if (saved?.version === 2 && saved.activeSequenceId) id = validateSequenceId(saved.activeSequenceId); }
  catch {}
  if (id) {
    try {
      sequence = await findSequence(sequencesFile(), id);
      if (!sequence) id = null;
    } catch {
      // Retain a syntactically valid binding on catalog read failure so autosaving reports that failure.
    }
  }
  return { ...restored, activeSequenceId: id, activeSequence: sequence };
}

function sequenceLibrary(library, id = activeSequenceId, sequence = activeSequenceMetadata) {
  return { ...library, activeSequenceId: id, activeSequence: sequence };
}

function commitLibraryState(restored) {
  activeSequenceId = restored.activeSequenceId ?? restored.library.activeSequenceId ?? null;
  activeSequenceMetadata = restored.activeSequence ?? restored.library.activeSequence ?? null;
  activeLibrary = sequenceLibrary(restored.library);
  activeImagePaths = restored.imagePaths;
  deferredUnavailableSession = restored.deferredUnavailableSession || null;
}

async function persistWorkspace(library, imagePaths = activeImagePaths) {
  const commit = async () => {
    const sequence = activeSequenceId
      ? await autosaveSequence(sequencesFile(), activeSequenceId, library, imagePaths, activeLibrary) : null;
    const candidate = sequenceLibrary(library, sequence?.id || null, sequence);
    const deferred = library.images.length ? null : deferredUnavailableSession;
    await persistLibrary(candidate, imagePaths, deferred);
    commitLibraryState({ library: candidate, imagePaths, deferredUnavailableSession: deferred });
    return activeLibrary;
  };
  return activeSequenceId ? withSequenceRollback(sequencesFile(), commit) : commit();
}

async function ensureLibraryInitialized(options) {
  if (!activeLibrary) commitLibraryState(await loadStoredLibrary(options));
}

function authorize(event, window, expectedUrl) {
  if (!window || window.isDestroyed() || event.sender !== window.webContents
    || !event.senderFrame || event.senderFrame !== window.webContents.mainFrame
    || event.senderFrame.url.split('#')[0] !== expectedUrl) {
    throw new Error('This request is not allowed from the current window.');
  }
}

function secureWindow(window, expectedUrl) {
  window.setMenu(null);
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, destination) => {
    if (destination.split('#')[0] !== expectedUrl) event.preventDefault();
  });
  window.webContents.on('will-attach-webview', (event) => event.preventDefault());
}

function webPreferences({ player = false } = {}) {
  return {
    preload: path.join(__dirname, 'preload.cjs'),
    nodeIntegration: false,
    contextIsolation: true,
    sandbox: true,
    webSecurity: true,
    backgroundThrottling: !player,
  };
}

async function createOrganizerWindow() {
  const stateFile = path.join(app.getPath('userData'), 'window-state.json');
  const savedState = readWindowState(stateFile, screen.getPrimaryDisplay().workAreaSize);
  const window = new BrowserWindow({
    title: 'Stillframe',
    icon: path.join(__dirname, '..', 'assets', 'icon.ico'),
    width: savedState.width,
    height: savedState.height,
    minWidth: MIN_WINDOW_SIZE.width,
    minHeight: MIN_WINDOW_SIZE.height,
    backgroundColor: '#101210',
    show: false,
    autoHideMenuBar: true,
    webPreferences: webPreferences(),
  });
  organizerWindow = window;
  let currentState = { ...savedState };
  let restoreCompleted = false;
  let saveTimer = null;
  function captureWindowState() {
    if (window.isDestroyed()) return;
    const minimized = window.isMinimized();
    const maximized = window.isMaximized();
    const fullscreen = window.isFullScreen();
    // Normal bounds can lag a resize on Windows; visible bounds are current in normal mode.
    const normalBounds = minimized || maximized || fullscreen ? window.getNormalBounds() : window.getBounds();
    currentState.width = normalBounds.width;
    currentState.height = normalBounds.height;
    // Minimized windows can report false for isMaximized; keep their previous mode.
    if (restoreCompleted && !minimized && !fullscreen) {
      currentState.maximized = maximized;
    }
  }
  function flushWindowState() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = null;
    captureWindowState();
    try {
      // A close/quit may finish before an asynchronous write could complete.
      writeWindowState(stateFile, currentState);
    } catch (error) {
      console.error('Could not save the app window size:', error.message);
    }
  }
  function scheduleWindowState() {
    captureWindowState();
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(flushWindowState, 250);
  }
  flushOrganizerWindowState = flushWindowState;
  secureWindow(window, organizerUrl);
  window.on('resize', scheduleWindowState);
  window.on('maximize', () => {
    currentState.maximized = true;
    scheduleWindowState();
  });
  window.on('unmaximize', scheduleWindowState);
  window.on('minimize', scheduleWindowState);
  window.on('restore', scheduleWindowState);
  window.once('ready-to-show', () => {
    if (window.isDestroyed()) return;
    if (savedState.maximized) window.maximize();
    window.show();
    restoreCompleted = true;
    scheduleWindowState();
  });
  window.on('close', flushWindowState);
  window.on('closed', () => {
    // Renderer window.close() can bypass 'close'; persist the captured state before clearing it.
    flushWindowState();
    if (flushOrganizerWindowState === flushWindowState) flushOrganizerWindowState = null;
    if (organizerWindow === window) organizerWindow = null;
    if (playerWindow && !playerWindow.isDestroyed()) playerWindow.close();
  });
  await window.loadFile(organizerFile);
}

function closePlayer() {
  if (playerWindow && !playerWindow.isDestroyed()) playerWindow.close();
}

async function createPlayerWindow(options) {
  if (playerWindow && !playerWindow.isDestroyed()) playerWindow.destroy();
  const preview = options.mode === 'preview';
  const imageById = new Map(activeLibrary.images.map((image) => [image.id, image]));
  playback = {
    ...(preview ? { mode: 'preview', startIndex: options.startIndex } : {}),
    images: options.orderedIds.map((id) => ({ ...imageById.get(id) })),
    ...(!preview ? { durationSeconds: options.durationSeconds, loop: options.loop } : {}),
  };
  playbackImagePaths = new Map(options.orderedIds.map((id) => [id, activeImagePaths.get(id)]));
  const display = organizerWindow && !organizerWindow.isDestroyed()
    ? screen.getDisplayMatching(organizerWindow.getBounds()) : screen.getPrimaryDisplay();
  const window = new BrowserWindow({
    title: preview ? 'Stillframe — Image preview' : 'Stillframe — Slideshow',
    icon: path.join(__dirname, '..', 'assets', 'icon.ico'),
    ...display.bounds,
    backgroundColor: '#080a09',
    frame: false,
    fullscreen: true,
    show: false,
    autoHideMenuBar: true,
    webPreferences: webPreferences({ player: true }),
  });
  playerWindow = window;
  const sleepBlocker = powerSaveBlocker.start('prevent-display-sleep');
  secureWindow(window, playerUrl);
  window.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.key === 'Escape') {
      event.preventDefault();
      window.close();
    }
  });
  window.once('ready-to-show', () => {
    if (!window.isDestroyed()) {
      window.setFullScreen(true);
      window.show();
      window.focus();
    }
  });
  window.on('closed', () => {
    powerSaveBlocker.stop(sleepBlocker);
    if (playerWindow === window) {
      playerWindow = null;
      playback = null;
      playbackImagePaths = new Map();
      if (organizerWindow && !organizerWindow.isDestroyed()) organizerWindow.focus();
    }
  });
  try {
    await window.loadFile(playerFile);
  } catch (error) {
    if (!window.isDestroyed()) window.destroy();
    throw error;
  }
}

function registerIpc() {
  ipcMain.handle('slideshow:list-sequences', (event) => {
    authorize(event, organizerWindow, organizerUrl);
    return enqueueMutation(() => listSequences(sequencesFile()));
  });

  ipcMain.handle('slideshow:save-sequence', (event, request) => {
    authorize(event, organizerWindow, organizerUrl);
    const validated = validateSequenceRequest(request);
    return enqueueMutation(async () => {
      await ensureLibraryInitialized();
      return withSequenceRollback(sequencesFile(), async () => {
        const sequence = await saveSequence(sequencesFile(), validated, activeLibrary, activeImagePaths);
        const candidate = sequenceLibrary({ ...activeLibrary, ...validated.options }, sequence.id, sequence);
        await persistLibrary(candidate, activeImagePaths, null);
        commitLibraryState({ library: candidate, imagePaths: activeImagePaths, deferredUnavailableSession: null });
        return sequence;
      });
    });
  });

  ipcMain.handle('slideshow:create-sequence', (event, request) => {
    authorize(event, organizerWindow, organizerUrl);
    const validated = validateCreateSequenceRequest(request);
    return enqueueMutation(async () => {
      await ensureLibraryInitialized();
      return withSequenceRollback(sequencesFile(), async () => {
        const sequence = await createSequence(sequencesFile(), validated, activeLibrary);
        const candidate = sequenceLibrary(emptyLibrary(sequence), sequence.id, sequence);
        const imagePaths = new Map();
        await persistLibrary(candidate, imagePaths, null);
        commitLibraryState({ library: candidate, imagePaths, deferredUnavailableSession: null });
        return { library: activeLibrary, sequence };
      });
    });
  });

  ipcMain.handle('slideshow:load-sequence', (event, id) => {
    authorize(event, organizerWindow, organizerUrl);
    validateSequenceId(id);
    return enqueueMutation(async () => {
      const loaded = await loadSequence(sequencesFile(), id);
      const candidate = sequenceLibrary(loaded.library, loaded.sequence.id, loaded.sequence);
      await persistLibrary(candidate, loaded.imagePaths, null);
      commitLibraryState({ ...loaded, library: candidate, deferredUnavailableSession: null });
      return { library: activeLibrary, sequence: loaded.sequence, missingCount: loaded.missingCount };
    });
  });

  ipcMain.handle('slideshow:delete-sequence', (event, id) => {
    authorize(event, organizerWindow, organizerUrl);
    validateSequenceId(id);
    return enqueueMutation(async () => {
      await ensureLibraryInitialized();
      return withSequenceRollback(sequencesFile(), async () => {
        await deleteSequence(sequencesFile(), id);
        if (id === activeSequenceId) {
          const candidate = sequenceLibrary(activeLibrary, null, null);
          await persistLibrary(candidate);
          commitLibraryState({ library: candidate, imagePaths: activeImagePaths, deferredUnavailableSession });
        }
        return { ok: true, activeSequenceId, sequence: activeSequenceMetadata };
      });
    });
  });

  ipcMain.handle('slideshow:add-images', (event, filePaths, placement) => {
    authorize(event, organizerWindow, organizerUrl);
    const insertion = validateImportPlacement(placement);
    return enqueueMutation(async () => {
      await ensureLibraryInitialized();
      const imported = await addImageFiles(filePaths, activeLibrary, activeImagePaths, insertion);
      return persistWorkspace(imported.library, imported.imagePaths);
    });
  });

  ipcMain.handle('slideshow:restore-session', (event) => {
    authorize(event, organizerWindow, organizerUrl);
    return enqueueMutation(async () => {
      commitLibraryState(await loadStoredLibrary());
      return activeLibrary;
    });
  });

  ipcMain.handle('slideshow:save-session', (event, options) => {
    authorize(event, organizerWindow, organizerUrl);
    return enqueueMutation(async () => {
      await ensureLibraryInitialized();
      const validated = validatePlaybackOptions(options, activeLibrary.images, { allowEmpty: true });
      const candidate = { ...activeLibrary, ...validated };
      await persistWorkspace(candidate);
      return { ok: true, activeSequenceId, sequence: activeSequenceMetadata };
    });
  });

  ipcMain.handle('slideshow:launch', (event, options) => {
    authorize(event, organizerWindow, organizerUrl);
    return enqueueMutation(async () => {
      await ensureLibraryInitialized();
      const validated = validatePlaybackOptions(options, activeLibrary.images);
      const candidate = { ...activeLibrary, ...validated };
      await persistWorkspace(candidate);
      await createPlayerWindow(validated);
      return { ok: true };
    });
  });

  ipcMain.handle('slideshow:preview-image', (event, id) => {
    authorize(event, organizerWindow, organizerUrl);
    return enqueueMutation(async () => {
      // Preview initialization must not migrate or write an existing autosession.
      await ensureLibraryInitialized({ migrateLegacy: false });
      if (typeof id !== 'string' || !activeLibrary.orderedIds.includes(id) || !activeImagePaths.has(id)
        || !activeLibrary.images.some((image) => image.id === id)) {
        throw new Error('Choose an image from the current sequence to preview.');
      }
      await createPlayerWindow({
        mode: 'preview',
        orderedIds: [...activeLibrary.orderedIds],
        startIndex: activeLibrary.orderedIds.indexOf(id),
      });
      return { ok: true };
    });
  });

  ipcMain.handle('slideshow:get-playback', (event) => {
    authorize(event, playerWindow, playerUrl);
    if (!playback) throw new Error('No slideshow is running.');
    return playback;
  });

  ipcMain.handle('slideshow:close-playback', (event) => {
    authorize(event, playerWindow, playerUrl);
    closePlayer();
  });
}

async function serveImage(request) {
  try {
    const url = new URL(request.url);
    if (!['GET', 'HEAD'].includes(request.method) || url.hostname !== 'image'
      || url.port || url.username || url.password || url.search
      || !/^\/[a-f0-9]{64}$/.test(url.pathname)) {
      return new Response('Invalid image request.', { status: 400 });
    }
    const id = url.pathname.slice(1);
    const registeredPath = activeImagePaths.get(id) || playbackImagePaths.get(id);
    if (!registeredPath) return new Response('Image not found.', { status: 404 });
    const canonicalPath = await fs.realpath(registeredPath);
    if (canonicalPath !== registeredPath || !(await fs.stat(canonicalPath)).isFile()) {
      return new Response('Image is no longer available.', { status: 404 });
    }
    const original = await net.fetch(pathToFileURL(canonicalPath).toString(), { method: request.method, cache: 'no-store' });
    const headers = new Headers(original.headers);
    headers.set('Cache-Control', 'no-store');
    return new Response(original.body, { status: original.status, statusText: original.statusText, headers });
  } catch {
    return new Response('Image is no longer available.', { status: 404 });
  }
}

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  protocol.handle('slideshow-media', serveImage);
  registerIpc();
  await createOrganizerWindow();
  app.on('activate', () => {
    if (!organizerWindow) createOrganizerWindow().catch((error) => dialog.showErrorBox('Stillframe', error.message));
  });
}).catch((error) => {
  dialog.showErrorBox('Unable to open Stillframe', error.message);
  app.quit();
});

app.on('before-quit', (event) => {
  if (flushOrganizerWindowState) flushOrganizerWindowState();
  if (pendingMutations === 0) return;
  event.preventDefault();
  if (quitDrain) return;
  quitDrain = (async () => {
    while (pendingMutations > 0) await mutationQueue;
    quitDrain = null;
    app.quit();
  })();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
