// Preload script for Electron (contextIsolation enabled)
const { contextBridge } = require('electron');

contextBridge.exposeInMainWorld('livephotoRuntime', {
  platform: process.platform,
  isElectron: true,
});
