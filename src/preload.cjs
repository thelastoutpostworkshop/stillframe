'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('slideshow', {
  addFiles: (files) => {
    if (!Array.isArray(files)) return Promise.reject(new Error('Drop or choose image files to add them.'));
    const filePaths = files.map((file) => {
      try { return webUtils.getPathForFile(file); }
      catch { return ''; }
    });
    return ipcRenderer.invoke('slideshow:add-images', filePaths);
  },
  restoreSession: () => ipcRenderer.invoke('slideshow:restore-session'),
  saveSession: (options) => ipcRenderer.invoke('slideshow:save-session', options),
  launch: (options) => ipcRenderer.invoke('slideshow:launch', options),
  getPlayback: () => ipcRenderer.invoke('slideshow:get-playback'),
  closePlayback: () => ipcRenderer.invoke('slideshow:close-playback'),
});
