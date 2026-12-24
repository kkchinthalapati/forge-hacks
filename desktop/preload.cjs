const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('forgeSetup', {
  status: () => ipcRenderer.invoke('setup:status'),
  folder: () => ipcRenderer.invoke('setup:folder'),
  start: (dir) => ipcRenderer.invoke('setup:start', dir),
  onStartupError: (callback) => ipcRenderer.on('setup:startup-error', (_event, message) => callback(message)),
});
