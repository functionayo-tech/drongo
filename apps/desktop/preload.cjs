const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('drongoDesktop', {
  isDesktopApp: true,
  platform: process.platform,
  pickFolder: () => ipcRenderer.invoke('drongo:pick-folder'),
  setTheme: (theme) => ipcRenderer.send('drongo:set-theme', theme),
});
