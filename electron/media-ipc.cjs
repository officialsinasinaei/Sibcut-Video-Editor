const fs = require('node:fs');
const path = require('node:path');
const { dialog, BrowserWindow } = require('electron');

const VIDEO_EXTS = ['mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v', 'mts', 'm2ts'];
const AUDIO_EXTS = ['mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac', 'opus', 'wma'];
const IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg', 'avif'];
const ALL_MEDIA_EXTS = [...VIDEO_EXTS, ...AUDIO_EXTS, ...IMAGE_EXTS];

function filtersForKind(kind) {
  if (kind === 'video') {
    return [
      { name: 'Video Files', extensions: VIDEO_EXTS },
      { name: 'Image Files', extensions: IMAGE_EXTS },
      { name: 'All Files', extensions: ['*'] },
    ];
  }
  if (kind === 'audio') {
    return [
      { name: 'Audio Files', extensions: AUDIO_EXTS },
      { name: 'Video Files', extensions: VIDEO_EXTS },
      { name: 'All Files', extensions: ['*'] },
    ];
  }
  if (kind === 'image') {
    return [
      { name: 'Image Files', extensions: IMAGE_EXTS },
      { name: 'All Files', extensions: ['*'] },
    ];
  }
  return [
    { name: 'Media Files', extensions: ALL_MEDIA_EXTS },
    { name: 'Video Files', extensions: VIDEO_EXTS },
    { name: 'Audio Files', extensions: AUDIO_EXTS },
    { name: 'Image Files', extensions: IMAGE_EXTS },
    { name: 'All Files', extensions: ['*'] },
  ];
}

function isNotFound(err) {
  return err?.code === 'ENOENT' || err?.code === 'ENOTDIR';
}

async function statOne(filePath) {
  if (!filePath || typeof filePath !== 'string' || !path.isAbsolute(filePath)) {
    return { path: String(filePath || ''), exists: false };
  }
  try {
    const st = await fs.promises.stat(filePath);
    if (!st.isFile()) {
      return { path: filePath, exists: false, isFile: false };
    }
    return {
      path: filePath,
      exists: true,
      isFile: true,
      size: st.size,
      lastModified: Math.round(st.mtimeMs),
      name: path.basename(filePath),
    };
  } catch (err) {
    if (isNotFound(err)) return { path: filePath, exists: false };
    throw err;
  }
}

function createMediaHandlers(deps = {}) {
  const dlg = deps.dialog || dialog;
  const getWindow = deps.getWindow || ((event) => (event?.sender ? BrowserWindow.fromWebContents(event.sender) : null));

  return {
    async pickFiles(event, opts = {}) {
      const win = getWindow(event);
      const multiple = opts?.multiple !== false;
      const properties = multiple ? ['openFile', 'multiSelections'] : ['openFile'];
      const res = await dlg.showOpenDialog(win, {
        title: opts?.title || (multiple ? 'Import Media' : 'Select Media File'),
        ...(opts?.defaultPath ? { defaultPath: opts.defaultPath } : {}),
        filters: Array.isArray(opts?.filters) ? opts.filters : filtersForKind(opts?.kind),
        properties,
      });
      if (res.canceled || !res.filePaths?.length) {
        return { canceled: true, files: [] };
      }
      const files = await Promise.all(res.filePaths.map((p) => statOne(p)));
      return { canceled: false, files: files.filter((f) => f.exists) };
    },

    async statPaths(_event, filePaths) {
      const list = Array.isArray(filePaths) ? filePaths : [filePaths];
      return Promise.all(list.map((p) => statOne(p)));
    },

    async readFile(_event, filePath, opts) {
      if (!filePath || typeof filePath !== 'string' || !path.isAbsolute(filePath)) {
        throw new Error('Media file path must be an absolute path.');
      }
      try {
        if (opts && Number.isFinite(opts.start) && Number.isFinite(opts.end)) {
          const start = Math.max(0, Math.floor(opts.start));
          const end = Math.max(start, Math.floor(opts.end));
          const len = end - start;
          if (len === 0) return new Uint8Array(0);
          const fh = await fs.promises.open(filePath, 'r');
          try {
            const buf = Buffer.allocUnsafe(len);
            const { bytesRead } = await fh.read(buf, 0, len, start);
            return new Uint8Array(buf.buffer, buf.byteOffset, bytesRead);
          } finally {
            await fh.close();
          }
        }
        const buf = await fs.promises.readFile(filePath);
        return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      } catch (err) {
        if (isNotFound(err) || err?.code === 'EISDIR') return null;
        throw err;
      }
    },
  };
}

function registerMediaIpc(ipcMain, deps = {}) {
  const h = createMediaHandlers(deps);
  ipcMain.handle('sibcut:media-pick-files', h.pickFiles);
  ipcMain.handle('sibcut:media-stat', h.statPaths);
  ipcMain.handle('sibcut:media-read', h.readFile);
  return h;
}

module.exports = {
  VIDEO_EXTS,
  AUDIO_EXTS,
  IMAGE_EXTS,
  ALL_MEDIA_EXTS,
  filtersForKind,
  createMediaHandlers,
  registerMediaIpc,
};
