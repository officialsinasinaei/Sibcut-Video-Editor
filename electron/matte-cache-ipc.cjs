const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { promisify } = require('node:util');
const { atomicWriteFile } = require('./ipc-utils.cjs');

const deflateAsync = promisify(zlib.deflate);
const inflateAsync = promisify(zlib.inflate);

const MAGIC_0 = 0x53; // 'S'
const MAGIC_1 = 0x4d; // 'M'
const FORMAT_VERSION = 1;
const HEADER_BYTES = 8;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB
const LOW_WATERMARK_RATIO = 0.85;
const SAFE_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const FRAME_FILE_RE = /^(\d+)\.bin$/;

function isValidKey(key) {
  if (typeof key !== 'string' || !SAFE_KEY_RE.test(key)) return false;
  if (key.includes('..') || key.includes('/') || key.includes('\\') || key.includes('\0')) return false;
  return true;
}

function isValidFrameIdx(frameIdx) {
  return Number.isInteger(frameIdx) && frameIdx >= 0 && frameIdx < 10_000_000;
}

function resolveInside(baseDir, ...segments) {
  const root = path.resolve(baseDir);
  const target = path.resolve(root, ...segments);
  if (target !== root && !target.startsWith(root + path.sep)) {
    return null;
  }
  return target;
}

function encodeFrame(bytes, width, height, compressed) {
  const out = Buffer.allocUnsafe(HEADER_BYTES + compressed.byteLength);
  out[0] = MAGIC_0;
  out[1] = MAGIC_1;
  out[2] = FORMAT_VERSION;
  out[3] = 0;
  out.writeUInt16LE(width, 4);
  out.writeUInt16LE(height, 6);
  out.set(compressed, HEADER_BYTES);
  return out;
}

async function decodeFrame(buf) {
  if (!buf || buf.byteLength <= HEADER_BYTES) return null;
  if (buf[0] !== MAGIC_0 || buf[1] !== MAGIC_1 || buf[2] !== FORMAT_VERSION) return null;
  const width = buf.readUInt16LE(4);
  const height = buf.readUInt16LE(6);
  if (width <= 0 || height <= 0) return null;
  const payload = buf.subarray(HEADER_BYTES);
  const raw = await inflateAsync(payload);
  const expected = width * height;
  if (raw.byteLength < expected) return null;
  return {
    bytes: new Uint8Array(raw.buffer, raw.byteOffset, expected),
    width,
    height,
  };
}

function normalizeBytes(input) {
  if (!input) return null;
  if (input instanceof Uint8Array) return input;
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  return null;
}

function registerMatteCacheIpc({
  ipcMain,
  app: appArg = null,
  cacheRoot: cacheRootOverride = null,
  maxBytes = DEFAULT_MAX_BYTES,
  logger = console,
} = {}) {
  const getRootDir = () => {
    if (cacheRootOverride) return path.resolve(cacheRootOverride);
    const electronApp = appArg || (() => { try { return require('electron').app; } catch { return null; } })();
    if (!electronApp?.getPath) throw new Error('Electron app path unavailable for matte cache.');
    return path.join(electronApp.getPath('userData'), 'cache', 'mattes');
  };

  // In-memory LRU index keyed by cacheKey -> { bytes, lastAccess }.
  // Lazily populated via async directory scan so startup stays zero-cost.
  const index = new Map();
  // Lazy per-key frame index (key -> Set<frameIdx>) so repeated hasFrames() calls stay O(n) in-memory.
  const frameSets = new Map();
  // Serialize concurrent writes to the same frame file so Windows NTFS renames cannot collide with EPERM.
  const activeWrites = new Map();
  let totalBytes = 0;
  let scanPromise = null;
  let pruneRunning = false;
  let pruneRequested = false;

  async function ensureIndexed() {
    if (scanPromise) return scanPromise;
    scanPromise = (async () => {
      const root = getRootDir();
      let entries;
      try {
        entries = await fs.promises.readdir(root, { withFileTypes: true });
      } catch (err) {
        if (err?.code === 'ENOENT') return;
        throw err;
      }
      for (const ent of entries) {
        if (!ent.isDirectory() || !isValidKey(ent.name)) continue;
        const dir = resolveInside(root, ent.name);
        if (!dir) continue;
        let dirBytes = 0;
        let lastAccess = 0;
        try {
          const files = await fs.promises.readdir(dir);
          for (const f of files) {
            if (!FRAME_FILE_RE.test(f)) continue;
            try {
              const st = await fs.promises.stat(path.join(dir, f));
              if (st.isFile()) {
                dirBytes += st.size;
                if (st.mtimeMs > lastAccess) lastAccess = st.mtimeMs;
              }
            } catch {
              // ignore vanishing temp/file
            }
          }
        } catch {
          continue;
        }
        if (dirBytes > 0) {
          index.set(ent.name, { bytes: dirBytes, lastAccess: lastAccess || Date.now() });
          totalBytes += dirBytes;
        }
      }
    })().catch((err) => {
      scanPromise = null;
      logger?.warn?.(`[matte-cache] index scan failed: ${err?.message || String(err)}`);
    });
    return scanPromise;
  }

  function schedulePrune() {
    if (totalBytes <= maxBytes) return;
    if (pruneRunning) {
      pruneRequested = true;
      return;
    }
    pruneRunning = true;
    setImmediate(async () => {
      try {
        await ensureIndexed();
        const targetBytes = Math.floor(maxBytes * LOW_WATERMARK_RATIO);
        const root = getRootDir();
        while (totalBytes > maxBytes || (pruneRequested && totalBytes > targetBytes)) {
          pruneRequested = false;
          if (index.size === 0) break;
          // Evict oldest least-recently-accessed cacheKey directory first.
          let victimKey = null;
          let victimTime = Infinity;
          for (const [k, meta] of index.entries()) {
            if (meta.lastAccess < victimTime) {
              victimTime = meta.lastAccess;
              victimKey = k;
            }
          }
          if (!victimKey) break;
          const meta = index.get(victimKey);
          index.delete(victimKey);
          frameSets.delete(victimKey);
          totalBytes = Math.max(0, totalBytes - (meta?.bytes || 0));
          const victimDir = resolveInside(root, victimKey);
          if (victimDir) {
            await fs.promises.rm(victimDir, { recursive: true, force: true }).catch(() => {});
          }
          if (totalBytes <= targetBytes) break;
        }
      } catch (err) {
        logger?.warn?.(`[matte-cache] LRU prune failed: ${err?.message || String(err)}`);
      } finally {
        pruneRunning = false;
        if (pruneRequested && totalBytes > maxBytes) {
          pruneRequested = false;
          schedulePrune();
        }
      }
    });
  }

  async function readFrame(key, frameIdx) {
    if (!isValidKey(key) || !isValidFrameIdx(frameIdx)) return null;
    const root = getRootDir();
    const filePath = resolveInside(root, key, `${frameIdx}.bin`);
    if (!filePath) return null;
    try {
      const buf = await fs.promises.readFile(filePath);
      const decoded = await decodeFrame(buf);
      if (!decoded) return null;
      const meta = index.get(key);
      if (meta) meta.lastAccess = Date.now();
      return decoded;
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return null;
      logger?.warn?.(`[matte-cache] read failed for ${key}/${frameIdx}: ${err?.message || String(err)}`);
      return null;
    }
  }

  async function writeFrame(key, frameIdx, rawInput, width, height) {
    if (!isValidKey(key) || !isValidFrameIdx(frameIdx)) {
      return { ok: false, error: 'Invalid cache key or frame index.' };
    }
    if (!Number.isInteger(width) || width <= 0 || width > 4096 || !Number.isInteger(height) || height <= 0 || height > 4096) {
      return { ok: false, error: 'Invalid matte dimensions.' };
    }
    const bytes = normalizeBytes(rawInput);
    const expected = width * height;
    if (!bytes || bytes.byteLength < expected) {
      return { ok: false, error: 'Invalid matte buffer length.' };
    }

    await ensureIndexed();
    const root = getRootDir();
    const dir = resolveInside(root, key);
    const filePath = resolveInside(root, key, `${frameIdx}.bin`);
    if (!dir || !filePath) return { ok: false, error: 'Path traversal rejected.' };

    const view = bytes.byteLength === expected ? bytes : bytes.subarray(0, expected);
    const compressed = await deflateAsync(view, { level: 1 });
    const packet = encodeFrame(view, width, height, compressed);

    const runWrite = async () => {
      let oldSize = 0;
      try {
        const st = await fs.promises.stat(filePath);
        if (st.isFile()) oldSize = st.size;
      } catch {
        // new frame
      }

      await atomicWriteFile(filePath, packet);

      const delta = packet.byteLength - oldSize;
      const prev = index.get(key) || { bytes: 0, lastAccess: 0 };
      prev.bytes = Math.max(0, prev.bytes + delta);
      prev.lastAccess = Date.now();
      index.set(key, prev);
      const knownSet = frameSets.get(key);
      if (knownSet) knownSet.add(frameIdx);
      totalBytes = Math.max(0, totalBytes + delta);

      if (totalBytes > maxBytes) schedulePrune();

      return { ok: true, compressedBytes: packet.byteLength, rawBytes: expected };
    };

    const prevWrite = activeWrites.get(filePath) || Promise.resolve();
    const nextWrite = prevWrite.then(runWrite, runWrite);
    const settled = nextWrite.catch(() => {});
    activeWrites.set(filePath, settled);
    try {
      return await nextWrite;
    } finally {
      if (activeWrites.get(filePath) === settled) {
        activeWrites.delete(filePath);
      }
    }
  }

  async function hasFrames(key) {
    if (!isValidKey(key)) return { count: 0, frames: [] };
    const cached = frameSets.get(key);
    if (cached) {
      const frames = Array.from(cached);
      frames.sort((a, b) => a - b);
      const meta = index.get(key);
      if (meta) meta.lastAccess = Date.now();
      return { count: frames.length, frames };
    }
    const root = getRootDir();
    const dir = resolveInside(root, key);
    if (!dir) return { count: 0, frames: [] };
    try {
      const files = await fs.promises.readdir(dir);
      const set = new Set();
      for (const f of files) {
        const m = FRAME_FILE_RE.exec(f);
        if (m) set.add(Number(m[1]));
      }
      frameSets.set(key, set);
      const frames = Array.from(set);
      frames.sort((a, b) => a - b);
      const meta = index.get(key);
      if (meta) meta.lastAccess = Date.now();
      return { count: frames.length, frames };
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        frameSets.set(key, new Set());
        return { count: 0, frames: [] };
      }
      return { count: 0, frames: [] };
    }
  }

  async function clearCache(key = null) {
    await ensureIndexed();
    const root = getRootDir();
    if (key !== null && key !== undefined) {
      if (!isValidKey(key)) return { ok: false, error: 'Invalid cache key.', removed: 0 };
      const dir = resolveInside(root, key);
      if (!dir) return { ok: false, error: 'Path traversal rejected.', removed: 0 };
      const meta = index.get(key);
      index.delete(key);
      frameSets.delete(key);
      totalBytes = Math.max(0, totalBytes - (meta?.bytes || 0));
      await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
      return { ok: true, removed: meta?.bytes || 0 };
    }
    const removed = totalBytes;
    index.clear();
    frameSets.clear();
    totalBytes = 0;
    await fs.promises.rm(root, { recursive: true, force: true }).catch(() => {});
    return { ok: true, removed };
  }

  async function getStats() {
    await ensureIndexed();
    return { totalBytes, entryCount: index.size, maxBytes };
  }

  if (ipcMain?.handle) {
    ipcMain.handle('sibcut:matte-cache-read', (_event, key, frameIdx) => readFrame(key, frameIdx));
    ipcMain.handle('sibcut:matte-cache-write', (_event, key, frameIdx, bytes, width, height) => writeFrame(key, frameIdx, bytes, width, height));
    ipcMain.handle('sibcut:matte-cache-has-frames', (_event, key) => hasFrames(key));
    ipcMain.handle('sibcut:matte-cache-clear', (_event, key) => clearCache(key));
    ipcMain.handle('sibcut:matte-cache-stats', () => getStats());
  }

  return {
    readFrame,
    writeFrame,
    hasFrames,
    clearCache,
    getStats,
    getRootDir,
    isValidKey,
    pruneNow: async () => {
      await ensureIndexed();
      if (totalBytes <= maxBytes) return;
      const root = getRootDir();
      const targetBytes = Math.floor(maxBytes * LOW_WATERMARK_RATIO);
      while (totalBytes > targetBytes && index.size > 0) {
        let victimKey = null;
        let victimTime = Infinity;
        for (const [k, meta] of index.entries()) {
          if (meta.lastAccess < victimTime) {
            victimTime = meta.lastAccess;
            victimKey = k;
          }
        }
        if (!victimKey) break;
        const meta = index.get(victimKey);
        index.delete(victimKey);
        frameSets.delete(victimKey);
        totalBytes = Math.max(0, totalBytes - (meta?.bytes || 0));
        const victimDir = resolveInside(root, victimKey);
        if (victimDir) {
          await fs.promises.rm(victimDir, { recursive: true, force: true }).catch(() => {});
        }
      }
    },
  };
}

module.exports = {
  registerMatteCacheIpc,
  isValidKey,
  isValidFrameIdx,
  DEFAULT_MAX_BYTES,
};
