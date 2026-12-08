const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('sibcutDesktop', Object.freeze({
  isDesktop: true,
  platform: process.platform,
  arch: process.arch,
  versions: Object.freeze({
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
  }),
  window: Object.freeze({
    minimize: () => ipcRenderer.invoke('sibcut:window-minimize'),
    toggleMaximize: () => ipcRenderer.invoke('sibcut:window-toggle-maximize'),
    close: () => ipcRenderer.invoke('sibcut:window-close'),
    isMaximized: () => ipcRenderer.invoke('sibcut:window-is-maximized'),
    onMaximizedChange: (callback) => {
      if (typeof callback !== 'function') return () => {};
      const listener = (_event, maximized) => callback(Boolean(maximized));
      ipcRenderer.on('sibcut:window-maximized', listener);
      return () => ipcRenderer.removeListener('sibcut:window-maximized', listener);
    },
  }),
  app: Object.freeze({
    getInfo: () => ipcRenderer.invoke('sibcut:app-info'),
  }),
}));
