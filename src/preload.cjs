'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('slideshow', {
  addFiles: (files, placement) => {
    if (!Array.isArray(files)) return Promise.reject(new Error('Drop or choose image files to add them.'));
    if (placement !== undefined && (!placement || typeof placement !== 'object' || Array.isArray(placement)
      || Object.keys(placement).length !== 1 || Object.keys(placement)[0] !== 'beforeId'
      || (placement.beforeId !== null && typeof placement.beforeId !== 'string'))) {
      return Promise.reject(new Error('Choose a valid image insertion position.'));
    }
    const insertion = placement === undefined ? undefined : { beforeId: placement.beforeId };
    const filePaths = files.map((file) => {
      try { return webUtils.getPathForFile(file); }
      catch { return ''; }
    });
    return ipcRenderer.invoke('slideshow:add-images', filePaths, insertion);
  },
  restoreSession: () => ipcRenderer.invoke('slideshow:restore-session'),
  listSequences: () => ipcRenderer.invoke('slideshow:list-sequences'),
  saveSequence: (request) => ipcRenderer.invoke('slideshow:save-sequence', request),
  createSequence: (request) => ipcRenderer.invoke('slideshow:create-sequence', request),
  loadSequence: (id) => ipcRenderer.invoke('slideshow:load-sequence', id),
  deleteSequence: (id) => ipcRenderer.invoke('slideshow:delete-sequence', id),
  saveSession: (options) => ipcRenderer.invoke('slideshow:save-session', options),
  launch: (options) => ipcRenderer.invoke('slideshow:launch', options),
  previewImage: (id) => ipcRenderer.invoke('slideshow:preview-image', id),
  getPlayback: () => ipcRenderer.invoke('slideshow:get-playback'),
  closePlayback: () => ipcRenderer.invoke('slideshow:close-playback'),
});
