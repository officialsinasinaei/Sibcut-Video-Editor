const { contextBridge, ipcRenderer, webUtils } = require('electron');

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
    setCloseGuard: (active) => ipcRenderer.invoke('sibcut:window-set-close-guard', Boolean(active)),
    onCloseCheck: (callback) => {
      if (typeof callback !== 'function') return () => {};
      const listener = async (_event, requestId) => {
        let state = { dirty: false, unsavedMedia: 0, importing: false, activeWork: null };
        try {
          const res = await callback();
          if (res && typeof res === 'object') state = { ...state, ...res };
        } catch {
          // Fall back to default state on guard errors so closing never hangs.
        }
        ipcRenderer.send('sibcut:window-close-check-reply', { requestId, ...state });
      };
      ipcRenderer.on('sibcut:window-close-check', listener);
      return () => ipcRenderer.removeListener('sibcut:window-close-check', listener);
    },
    onSaveBeforeClose: (callback) => {
      if (typeof callback !== 'function') return () => {};
      const listener = async (_event, requestId) => {
        let result = { ok: false, error: 'Save handler failed.' };
        try {
          const res = await callback();
          if (res && typeof res === 'object') {
            result = { ok: Boolean(res.ok), ...(res.error ? { error: String(res.error) } : {}) };
          } else {
            result = { ok: Boolean(res) };
          }
        } catch (err) {
          result = { ok: false, error: err?.message || String(err) };
        }
        ipcRenderer.send('sibcut:window-save-before-close-reply', { requestId, ...result });
      };
      ipcRenderer.on('sibcut:window-save-before-close', listener);
      return () => ipcRenderer.removeListener('sibcut:window-save-before-close', listener);
    },
  }),
  app: Object.freeze({
    getInfo: () => ipcRenderer.invoke('sibcut:app-info'),
  }),
  shell: Object.freeze({
    showItemInFolder: (filePath) => ipcRenderer.invoke('sibcut:shell-show-item-in-folder', filePath),
    openPath: (filePath) => ipcRenderer.invoke('sibcut:shell-open-path', filePath),
  }),
  clipboard: Object.freeze({
    copyFile: (opts) => ipcRenderer.invoke('sibcut:clipboard-copy-file', opts),
  }),
  launch: Object.freeze({
    consumePending: () => ipcRenderer.invoke('sibcut:launch-consume-pending'),
    readMediaFile: (filePath) => ipcRenderer.invoke('sibcut:launch-read-media', filePath),
    onOpenRequest: (callback) => {
      if (typeof callback !== 'function') return () => {};
      const listener = (_event, request) => callback(request);
      ipcRenderer.on('sibcut:launch-open', listener);
      return () => ipcRenderer.removeListener('sibcut:launch-open', listener);
    },
  }),
  storage: Object.freeze({
    readText: (scope, relPath) => ipcRenderer.invoke('sibcut:storage-read-text', scope, relPath),
    writeText: (scope, relPath, text) => ipcRenderer.invoke('sibcut:storage-write-text', scope, relPath, text),
    readBytes: (scope, relPath) => ipcRenderer.invoke('sibcut:storage-read-bytes', scope, relPath),
    writeBytes: (scope, relPath, bytes) => ipcRenderer.invoke('sibcut:storage-write-bytes', scope, relPath, bytes),
    openStream: (scope, relPath) => ipcRenderer.invoke('sibcut:storage-stream-open', scope, relPath),
    writeStream: (streamId, data, position) => ipcRenderer.invoke('sibcut:storage-stream-write', { streamId, data, position }),
    closeStream: (streamId) => ipcRenderer.invoke('sibcut:storage-stream-close', { streamId }),
    abortStream: (streamId) => ipcRenderer.invoke('sibcut:storage-stream-abort', { streamId }),
    urlFor: (scope, relPath) => ipcRenderer.invoke('sibcut:storage-url', scope, relPath),
    remove: (scope, relPath) => ipcRenderer.invoke('sibcut:storage-remove', scope, relPath),
    list: (scope, relDir) => ipcRenderer.invoke('sibcut:storage-list', scope, relDir),
    getPaths: () => ipcRenderer.invoke('sibcut:storage-paths'),
  }),
  projectFiles: Object.freeze({
    openDialog: () => ipcRenderer.invoke('sibcut:project-open-dialog'),
    saveDialog: (opts) => ipcRenderer.invoke('sibcut:project-save-dialog', opts),
    writeFile: (filePath, content) => ipcRenderer.invoke('sibcut:project-write-file', filePath, content),
    readFile: (filePath) => ipcRenderer.invoke('sibcut:project-read-file', filePath),
  }),
  media: Object.freeze({
    pickFiles: (opts) => ipcRenderer.invoke('sibcut:media-pick-files', opts),
    statPaths: (filePaths) => ipcRenderer.invoke('sibcut:media-stat', filePaths),
    readFile: (filePath, opts) => ipcRenderer.invoke('sibcut:media-read', filePath, opts),
    fingerprintPath: (filePath) => ipcRenderer.invoke('sibcut:media-fingerprint', filePath),
    urlForPath: (filePath) => ipcRenderer.invoke('sibcut:media-url', filePath),
    getPathForFile: (file) => {
      try {
        const filePath = webUtils?.getPathForFile?.(file) || '';
        if (!filePath) return null;
        return ipcRenderer.sendSync('sibcut:media-allow-dropped', filePath) ? filePath : null;
      } catch {
        return null;
      }
    },
    getPathForFileAsync: async (file) => {
      try {
        const filePath = webUtils?.getPathForFile?.(file) || '';
        if (!filePath) return null;
        return (await ipcRenderer.invoke('sibcut:media-allow-dropped-async', filePath)) ? filePath : null;
      } catch {
        return null;
      }
    },
  }),
  ffmpegExport: Object.freeze({
    getCapabilities: () => ipcRenderer.invoke('sibcut:ffmpeg-capabilities'),
    showSaveDialog: (options) => ipcRenderer.invoke('sibcut:ffmpeg-save-dialog', options),
    proxyTempPath: (fileName) => ipcRenderer.invoke('sibcut:ffmpeg-proxy-temp-path', fileName),
    start: (options) => ipcRenderer.invoke('sibcut:ffmpeg-start', options),
    writeVideo: (sessionId, chunk, progress) => ipcRenderer.invoke('sibcut:ffmpeg-write-video', { sessionId, chunk, progress }),
    writeAudio: (sessionId, chunk, progress) => ipcRenderer.invoke('sibcut:ffmpeg-write-audio', { sessionId, chunk, progress }),
    finish: (sessionId) => ipcRenderer.invoke('sibcut:ffmpeg-finish', { sessionId }),
    cancel: (sessionId) => ipcRenderer.invoke('sibcut:ffmpeg-cancel', { sessionId }),
  }),
  exportStream: Object.freeze({
    open: (options) => ipcRenderer.invoke('sibcut:export-stream-open', options),
    write: (streamId, data, position) => ipcRenderer.invoke('sibcut:export-stream-write', { streamId, data, position }),
    close: (streamId) => ipcRenderer.invoke('sibcut:export-stream-close', { streamId }),
    abort: (streamId) => ipcRenderer.invoke('sibcut:export-stream-abort', { streamId }),
  }),
  updater: Object.freeze({
    getStatus: () => ipcRenderer.invoke('sibcut:updater-status'),
    checkForUpdates: () => ipcRenderer.invoke('sibcut:updater-check'),
    installUpdate: () => ipcRenderer.invoke('sibcut:updater-install'),
    onStatusChange: (callback) => {
      if (typeof callback !== 'function') return () => {};
      const listener = (_event, status) => callback(status);
      ipcRenderer.on('sibcut:updater-status', listener);
      return () => ipcRenderer.removeListener('sibcut:updater-status', listener);
    },
  }),
  cutout: Object.freeze({
    ready: () => ipcRenderer.invoke('sibcut:cutout-ready'),
    warm: () => ipcRenderer.invoke('sibcut:cutout-warm'),
    reset: (sessionId) => ipcRenderer.invoke('sibcut:cutout-reset', sessionId),
    run: (payload) => ipcRenderer.invoke('sibcut:cutout-run', payload),
  }),
  faceParse: Object.freeze({
    info: () => ipcRenderer.invoke('sibcut:face-parse-info'),
    detect: (payload) => ipcRenderer.invoke('sibcut:face-parse-detect', payload),
    run: (payload) => ipcRenderer.invoke('sibcut:face-parse-run', payload),
  }),
  denoise: Object.freeze({
    status: () => ipcRenderer.invoke('sibcut:denoise-status'),
    getCached: (cacheKey) => ipcRenderer.invoke('sibcut:denoise-get-cached', cacheKey),
    process: (payload) => ipcRenderer.invoke('sibcut:denoise-process', payload),
    cancel: (jobId) => ipcRenderer.invoke('sibcut:denoise-cancel', jobId),
    onProgress: (callback) => {
      if (typeof callback !== 'function') return () => {};
      const listener = (_event, info) => callback(info);
      ipcRenderer.on('sibcut:denoise-progress', listener);
      return () => ipcRenderer.removeListener('sibcut:denoise-progress', listener);
    },
  }),
  matteCache: Object.freeze({
    read: (key, frameIdx) => ipcRenderer.invoke('sibcut:matte-cache-read', key, frameIdx),
    write: (key, frameIdx, bytes, width, height) => ipcRenderer.invoke('sibcut:matte-cache-write', key, frameIdx, bytes, width, height),
    hasFrames: (key) => ipcRenderer.invoke('sibcut:matte-cache-has-frames', key),
    clear: (key) => ipcRenderer.invoke('sibcut:matte-cache-clear', key),
    stats: () => ipcRenderer.invoke('sibcut:matte-cache-stats'),
  }),
  models: Object.freeze({
    status: () => ipcRenderer.invoke('sibcut:models-status'),
    read: (name) => ipcRenderer.invoke('sibcut:models-read', name),
  }),
  peaks: Object.freeze({
    extract: (opts) => ipcRenderer.invoke('sibcut:peaks-extract', opts),
  }),
  diskFree: (dirPath) => ipcRenderer.invoke('sibcut:disk-free', dirPath),
  ffmpegThumb: (opts) => ipcRenderer.invoke('sibcut:ffmpeg-thumb', opts),
  cutoutWarmUp: () => ipcRenderer.invoke('sibcut:cutout-warmup'),
}));
