const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { dialog, BrowserWindow } = require('electron');
const { isNotFound, windowFrom } = require('./ipc-utils.cjs');
const mediaFormats = require('./media-formats.json');

const VIDEO_EXTS = [...mediaFormats.video];
const AUDIO_EXTS = [...mediaFormats.audio];
const IMAGE_EXTS = [...mediaFormats.image];
const ALL_MEDIA_EXTS = [...VIDEO_EXTS, ...AUDIO_EXTS, ...IMAGE_EXTS];
const MB = 1 << 20;
const DEFAULT_MAX_HANDLES = 12;
const DEFAULT_IDLE_MS = 30_000;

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

/** Re-allow persisted asset sourcePaths from a trusted main-process project read. */
function allowProjectMediaPaths(mediaHandlers, raw) {
  if (!mediaHandlers?.allowPath || !raw) return 0;
  let obj = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      return 0;
    }
  }
  if (!obj || typeof obj !== 'object' || !obj.assets || typeof obj.assets !== 'object') return 0;
  let count = 0;
  for (const asset of Object.values(obj.assets)) {
    const sp = asset?.sourcePath;
    if (typeof sp === 'string' && sp && path.isAbsolute(sp)) {
      mediaHandlers.allowPath(sp);
      count++;
    }
  }
  return count;
}

function createMediaHandlers(deps = {}) {
  const dlg = deps.dialog || dialog;
  const getWindow = deps.getWindow || ((event) => windowFrom(event, BrowserWindow));
  const openFn = deps.open || ((p, flags) => fs.promises.open(p, flags));
  const maxHandles = Number.isInteger(deps.maxHandles) && deps.maxHandles > 0 ? deps.maxHandles : DEFAULT_MAX_HANDLES;
  const idleMs = Number.isFinite(deps.idleMs) && deps.idleMs >= 0 ? deps.idleMs : DEFAULT_IDLE_MS;

  const allowedPaths = new Set();
  const handleCache = new Map(); // resolved path -> { key, fh, inUse, closing, timer, closePromise }

  function allowPath(filePath) {
    if (filePath && typeof filePath === 'string' && path.isAbsolute(filePath)) {
      allowedPaths.add(path.resolve(filePath));
    }
  }

  function isPathAllowed(filePath) {
    if (!filePath || typeof filePath !== 'string' || !path.isAbsolute(filePath)) return false;
    return allowedPaths.has(path.resolve(filePath));
  }

  function clearEntryTimer(entry) {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
  }

  function closeEntryNow(entry) {
    clearEntryTimer(entry);
    entry.closing = true;
    if (handleCache.get(entry.key) === entry) handleCache.delete(entry.key);
    if (!entry.closePromise) {
      entry.closePromise = Promise.resolve(entry.fh.close()).catch(() => {});
    }
    return entry.closePromise;
  }

  function evictIfNeeded() {
    while (handleCache.size >= maxHandles) {
      // Prefer evicting the oldest idle handle; fall back to marking oldest handle closing.
      let victim = null;
      for (const entry of handleCache.values()) {
        if (entry.inUse === 0) {
          victim = entry;
          break;
        }
      }
      if (!victim) {
        const oldest = handleCache.values().next().value;
        if (!oldest) break;
        oldest.closing = true;
        handleCache.delete(oldest.key);
        clearEntryTimer(oldest);
        break;
      }
      void closeEntryNow(victim);
    }
  }

  async function acquireHandle(resolved) {
    const existing = handleCache.get(resolved);
    if (existing && !existing.closing) {
      handleCache.delete(resolved);
      handleCache.set(resolved, existing);
      clearEntryTimer(existing);
      existing.inUse++;
      return existing;
    }
    evictIfNeeded();
    const fh = await openFn(resolved, 'r');
    const entry = { key: resolved, fh, inUse: 1, closing: false, timer: null, closePromise: null };
    // Re-check in case another concurrent open populated the key while awaiting openFn.
    const race = handleCache.get(resolved);
    if (race && !race.closing) {
      void fh.close().catch(() => {});
      handleCache.delete(resolved);
      handleCache.set(resolved, race);
      clearEntryTimer(race);
      race.inUse++;
      return race;
    }
    handleCache.set(resolved, entry);
    return entry;
  }

  function releaseHandle(entry, { discard = false } = {}) {
    entry.inUse = Math.max(0, entry.inUse - 1);
    if (discard || entry.closing) {
      entry.closing = true;
      if (handleCache.get(entry.key) === entry) handleCache.delete(entry.key);
      clearEntryTimer(entry);
      if (entry.inUse === 0) void closeEntryNow(entry);
      return;
    }
    if (entry.inUse === 0 && idleMs > 0) {
      clearEntryTimer(entry);
      entry.timer = setTimeout(() => {
        if (entry.inUse === 0) void closeEntryNow(entry);
      }, idleMs);
      entry.timer.unref?.();
    }
  }

  async function closeAllHandles() {
    const entries = [...handleCache.values()];
    handleCache.clear();
    const pending = [];
    for (const entry of entries) {
      clearEntryTimer(entry);
      entry.closing = true;
      if (entry.inUse === 0) pending.push(closeEntryNow(entry));
    }
    await Promise.all(pending);
  }

  async function statOne(filePath) {
    if (!filePath || typeof filePath !== 'string' || !path.isAbsolute(filePath)) {
      return { path: String(filePath || ''), exists: false };
    }
    if (!isPathAllowed(filePath)) {
      return { path: filePath, exists: false, denied: true };
    }
    const resolved = path.resolve(filePath);
    try {
      const st = await fs.promises.stat(resolved);
      if (!st.isFile()) {
        return { path: filePath, exists: false, isFile: false };
      }
      return {
        path: filePath,
        exists: true,
        isFile: true,
        size: st.size,
        lastModified: Math.round(st.mtimeMs),
        name: path.basename(resolved),
      };
    } catch (err) {
      if (isNotFound(err)) return { path: filePath, exists: false };
      throw err;
    }
  }

  async function allowDropped(filePath) {
    if (!filePath || typeof filePath !== 'string' || !path.isAbsolute(filePath)) return false;
    const resolved = path.resolve(filePath);
    try {
      const st = await fs.promises.stat(resolved);
      if (!st.isFile()) return false;
      allowedPaths.add(resolved);
      return true;
    } catch {
      return false;
    }
  }

  return {
    allowPath,
    allowDropped,
    isPathAllowed,
    closeAllHandles,
    handleCacheSize: () => handleCache.size,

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
      for (const p of res.filePaths) allowPath(p);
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
      if (!isPathAllowed(filePath)) {
        throw new Error('Media file path is not allowed.');
      }
      const resolved = path.resolve(filePath);
      try {
        if (opts && Number.isFinite(opts.start) && Number.isFinite(opts.end)) {
          const start = Math.max(0, Math.floor(opts.start));
          const end = Math.max(start, Math.floor(opts.end));
          const len = end - start;
          if (len === 0) return new Uint8Array(0);
          const entry = await acquireHandle(resolved);
          let discard = false;
          try {
            const buf = await readRange(entry.fh, start, len);
            return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
          } catch (err) {
            discard = true;
            throw err;
          } finally {
            releaseHandle(entry, { discard });
          }
        }
        const buf = await fs.promises.readFile(resolved);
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
      if (!isPathAllowed(filePath)) {
        throw new Error('Media file path is not allowed.');
      }
      const resolved = path.resolve(filePath);
      try {
        return await fingerprintFile(resolved);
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
  ipcMain.handle('sibcut:media-allow-dropped-async', (_event, filePath) => h.allowDropped(filePath));
  if (typeof ipcMain.on === 'function') {
    ipcMain.on('sibcut:media-allow-dropped', (event, filePath) => {
      if (!filePath || typeof filePath !== 'string' || !path.isAbsolute(filePath)) {
        event.returnValue = false;
        return;
      }
      void h.allowDropped(filePath).then(
        (ok) => { event.returnValue = Boolean(ok); },
        () => { event.returnValue = false; },
      );
    });
  }
  return h;
}

module.exports = {
  VIDEO_EXTS,
  AUDIO_EXTS,
  IMAGE_EXTS,
  ALL_MEDIA_EXTS,
  DEFAULT_MAX_HANDLES,
  DEFAULT_IDLE_MS,
  filtersForKind,
  allowProjectMediaPaths,
  createMediaHandlers,
  registerMediaIpc,
};
