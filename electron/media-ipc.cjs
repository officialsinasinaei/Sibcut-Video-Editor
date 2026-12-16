const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { dialog, BrowserWindow } = require('electron');
const { isNotFound, windowFrom } = require('./ipc-utils.cjs');

const VIDEO_EXTS = ['mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v', 'mts', 'm2ts'];
const AUDIO_EXTS = ['mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac', 'opus', 'wma'];
const IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg', 'avif'];
const ALL_MEDIA_EXTS = [...VIDEO_EXTS, ...AUDIO_EXTS, ...IMAGE_EXTS];
const MB = 1 << 20;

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

async function readRange(fh, start, len) {
  const buf = Buffer.allocUnsafe(len);
  let offset = 0;
  while (offset < len) {
    const { bytesRead } = await fh.read(buf, offset, len - offset, start + offset);
    if (bytesRead <= 0) break;
    offset += bytesRead;
  }
  return offset === len ? buf : buf.subarray(0, offset);
}

/** Match src/lib/ids.js fingerprint(blob) byte-for-byte without loading full media into RAM. */
async function fingerprintFile(filePath) {
  const fh = await fs.promises.open(filePath, 'r');
  try {
    const st = await fh.stat();
    const size = st.size;
    const hash = crypto.createHash('sha256');
    if (size <= 3 * MB) {
      const buf = Buffer.allocUnsafe(Math.min(256 * 1024, Math.max(1, size)));
      let pos = 0;
      while (pos < size) {
        const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, size - pos), pos);
        if (bytesRead <= 0) break;
        hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
        pos += bytesRead;
      }
      return hash.digest('hex');
    }
    hash.update(`${size}:`);
    const mid = Math.floor(size / 2);
    for (const start of [0, mid, size - MB]) {
      hash.update(await readRange(fh, start, MB));
    }
    return hash.digest('hex');
  } finally {
    await fh.close();
  }
}

function createMediaHandlers(deps = {}) {
  const dlg = deps.dialog || dialog;
  const getWindow = deps.getWindow || ((event) => windowFrom(event, BrowserWindow));
  const allowedPaths = new Set();

  function allowPath(filePath) {
    if (filePath && typeof filePath === 'string' && path.isAbsolute(filePath)) {
      allowedPaths.add(path.resolve(filePath));
    }
  }

  function isPathAllowed(filePath) {
    if (!filePath || typeof filePath !== 'string' || !path.isAbsolute(filePath)) return false;
    return allowedPaths.has(path.resolve(filePath));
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
      allowPath(filePath);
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

  return {
    allowPath,
    isPathAllowed,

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
      allowPath(filePath);
      try {
        if (opts && Number.isFinite(opts.start) && Number.isFinite(opts.end)) {
          const start = Math.max(0, Math.floor(opts.start));
          const end = Math.max(start, Math.floor(opts.end));
          const len = end - start;
          if (len === 0) return new Uint8Array(0);
          const fh = await fs.promises.open(filePath, 'r');
          try {
            const buf = await readRange(fh, start, len);
            return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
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

    async fingerprintPath(_event, filePath) {
      if (!filePath || typeof filePath !== 'string' || !path.isAbsolute(filePath)) {
        throw new Error('Media file path must be an absolute path.');
      }
      allowPath(filePath);
      try {
        return await fingerprintFile(filePath);
      } catch (err) {
        if (isNotFound(err) || err?.code === 'EISDIR') return null;
        throw err;
      }
    },

    async urlForPath(_event, filePath) {
      const st = await statOne(filePath);
      if (!st.exists) return null;
      return `sibcut-media://local/?p=${encodeURIComponent(path.resolve(filePath))}`;
    },
  };
}

function registerMediaIpc(ipcMain, deps = {}) {
  const h = createMediaHandlers(deps);
  ipcMain.handle('sibcut:media-pick-files', h.pickFiles);
  ipcMain.handle('sibcut:media-stat', h.statPaths);
  ipcMain.handle('sibcut:media-read', h.readFile);
  ipcMain.handle('sibcut:media-fingerprint', h.fingerprintPath);
  ipcMain.handle('sibcut:media-url', h.urlForPath);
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
