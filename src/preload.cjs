'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('slideshow', {
  chooseFolder: () => ipcRenderer.invoke('slideshow:choose-folder'),
  restoreSession: () => ipcRenderer.invoke('slideshow:restore-session'),
  saveSession: (options) => ipcRenderer.invoke('slideshow:save-session', options),
  launch: (options) => ipcRenderer.invoke('slideshow:launch', options),
  getPlayback: () => ipcRenderer.invoke('slideshow:get-playback'),
  closePlayback: () => ipcRenderer.invoke('slideshow:close-playback'),
});
