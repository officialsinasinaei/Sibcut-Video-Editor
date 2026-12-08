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
  ffmpegExport: Object.freeze({
    getCapabilities: () => ipcRenderer.invoke('sibcut:ffmpeg-capabilities'),
    showSaveDialog: (options) => ipcRenderer.invoke('sibcut:ffmpeg-save-dialog', options),
    start: (options) => ipcRenderer.invoke('sibcut:ffmpeg-start', options),
    writeVideo: (sessionId, chunk, progress) => ipcRenderer.invoke('sibcut:ffmpeg-write-video', { sessionId, chunk, progress }),
    writeAudio: (sessionId, chunk, progress) => ipcRenderer.invoke('sibcut:ffmpeg-write-audio', { sessionId, chunk, progress }),
    finish: (sessionId) => ipcRenderer.invoke('sibcut:ffmpeg-finish', { sessionId }),
    cancel: (sessionId) => ipcRenderer.invoke('sibcut:ffmpeg-cancel', { sessionId }),
  }),
}));
