const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { resolveFfmpegPath } = require('./ffmpeg-export.cjs');
const { atomicWriteFile, isNotFound } = require('./ipc-utils.cjs');

const DEFAULT_THUMB_MAX_CONCURRENCY = 2;
const DEFAULT_THUMB_TIMEOUT_MS = 8000;
const DEFAULT_THUMB_MAX_OUTPUT_BYTES = 8 * 1024 * 1024; // 8 MB safety cap
const DEFAULT_DISK_CACHE_MAX_BYTES = 64 * 1024 * 1024; // 64 MB
const DEFAULT_DISK_CACHE_MAX_ENTRIES = 500;
const DEFAULT_MEM_CACHE_MAX_BYTES = 4 * 1024 * 1024; // 4 MB
const DEFAULT_MEM_CACHE_MAX_ENTRIES = 64;
const DEFAULT_THUMB_WIDTH = 320;
const DEFAULT_THUMB_HEIGHT = 180;
const MIN_THUMB_DIM = 16;
const MAX_THUMB_DIM = 1920;
const MAX_SEEK_SEC = 7 * 24 * 3600;
const DEVICE_PATH_RE = /^\\\\[.?]\\/;
const THUMB_FILE_RE = /^[a-f0-9]{64}\.jpg$/;

function getDefaultCacheDir(appArg = null) {
  if (process.env.LOCALAPPDATA) {
    return path.join(process.env.LOCALAPPDATA, 'Sibcut', 'Cache');
  }
  if (process.platform === 'win32') {
    return path.join(os.homedir(), 'AppData', 'Local', 'Sibcut', 'Cache');
  }
  const userData = appArg?.getPath?.('userData');
  if (userData) return path.join(userData, 'Sibcut', 'Cache');
  return path.join(os.tmpdir(), 'Sibcut', 'Cache');
}

function isSafeAbsolutePath(p) {
  if (typeof p !== 'string' || !p || p.includes('\0')) return false;
  if (DEVICE_PATH_RE.test(p)) return false;
  return path.isAbsolute(p);
}

function isInsideRoot(targetPath, rootPath) {
  const norm = (s) => (process.platform === 'win32' ? s.toLowerCase() : s);
  const t = norm(path.resolve(targetPath));
  const r = norm(path.resolve(rootPath));
  const sep = path.sep;
  return t === r || t.startsWith(r.endsWith(sep) ? r : r + sep);
}

function isValidJpeg(buf) {
  return Boolean(buf && buf.byteLength >= 4 && buf[0] === 0xff && buf[1] === 0xd8);
}

function clampDim(value, fallback) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(MIN_THUMB_DIM, Math.min(MAX_THUMB_DIM, n));
}

function normalizeThumbRequest(opts = {}) {
  const sourcePath = opts?.sourcePath;
  if (!isSafeAbsolutePath(sourcePath)) return null;
  const rawTime = Number(opts?.timeSec);
  const timeSec = Number.isFinite(rawTime) && rawTime > 0
    ? Math.min(MAX_SEEK_SEC, rawTime)
    : 0;
  return {
    sourcePath: path.resolve(sourcePath),
    timeSec,
    width: clampDim(opts?.width, DEFAULT_THUMB_WIDTH),
    height: clampDim(opts?.height, DEFAULT_THUMB_HEIGHT),
  };
}

function buildFfmpegThumbArgs(resolvedSource, { timeSec, width, height }) {
  return [
    '-hide_banner',
    '-loglevel', 'error',
    '-nostdin',
    '-ss', timeSec.toFixed(3),
    '-i', resolvedSource,
    '-map', '0:v:0',
    '-frames:v', '1',
    '-vf', `scale=${width}:${height}:force_original_aspect_ratio=decrease`,
    '-pix_fmt', 'yuvj420p',
    '-q:v', '4',
    '-f', 'image2pipe',
    '-vcodec', 'mjpeg',
    'pipe:1',
  ];
}

function runExecFile(cmd, args, options) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, options, (err, stdout) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(stdout);
    });
  });
}

async function resolveNearestExistingDir(targetPath, statFn = fs.promises.stat) {
  let cur = path.resolve(targetPath);
  for (let i = 0; i < 32; i++) {
    try {
      const st = await statFn(cur);
      return st.isDirectory() ? cur : path.dirname(cur);
    } catch (err) {
      if (!isNotFound(err)) return null;
    }
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
  return null;
}

async function getDiskFree(dirPath, {
  defaultDir = getDefaultCacheDir(),
  allowedRoots = null,
  statfs = fs.promises.statfs,
  stat = fs.promises.stat,
} = {}) {
  if (typeof statfs !== 'function') return null;

  let targetDir;
  if (dirPath === undefined || dirPath === null || dirPath === '') {
    targetDir = path.resolve(defaultDir);
  } else {
    if (!isSafeAbsolutePath(dirPath)) return null;
    targetDir = path.resolve(dirPath);
    if (Array.isArray(allowedRoots) && allowedRoots.length > 0) {
      if (!allowedRoots.some((root) => root && isInsideRoot(targetDir, root))) {
        return null;
      }
    }
  }

  try {
    const probeDir = await resolveNearestExistingDir(targetDir, stat);
    if (!probeDir) return null;
    const stats = await statfs(probeDir);
    if (!stats) return null;
    const freeBytes = Number(stats.bavail) * Number(stats.bsize);
    const totalBytes = Number(stats.blocks) * Number(stats.bsize);
    if (!Number.isFinite(freeBytes) || !Number.isFinite(totalBytes) || freeBytes < 0 || totalBytes < 0) {
      return null;
    }
    return { freeBytes, totalBytes };
  } catch {
    return null;
  }
}

function createConcurrencyLimiter(maxConcurrency) {
  const limit = Math.max(1, Math.floor(maxConcurrency));
  let active = 0;
  const waiters = [];
  return async function run(fn) {
    if (active >= limit) {
      await new Promise((resolve) => waiters.push(resolve));
    }
    active++;
    try {
      return await fn();
    } finally {
      active--;
      const next = waiters.shift();
      if (next) next();
    }
  };
}

function createThumbnailHandlers(deps = {}) {
  const appArg = deps.app || null;
  const getCacheDir = typeof deps.getCacheDir === 'function'
    ? () => path.resolve(deps.getCacheDir() || getDefaultCacheDir(appArg))
    : () => path.resolve(deps.cacheDir || getDefaultCacheDir(appArg));
  const getAllowedRoots = typeof deps.getAllowedRoots === 'function'
    ? deps.getAllowedRoots
    : () => {
        if (Array.isArray(deps.allowedRoots)) return deps.allowedRoots;
        const roots = [getCacheDir()];
        try {
          const userData = appArg?.getPath?.('userData');
          if (userData) roots.push(userData);
        } catch { /* ignore */ }
        try {
          const temp = appArg?.getPath?.('temp');
          if (temp) roots.push(temp);
        } catch { /* ignore */ }
        return roots;
      };
  const isPathAllowed = typeof deps.isPathAllowed === 'function' ? deps.isPathAllowed : null;
  const resolveFfmpeg = typeof deps.resolveFfmpegPath === 'function'
    ? deps.resolveFfmpegPath
    : () => resolveFfmpegPath({
        isPackaged: Boolean(appArg?.isPackaged),
        resourcesPath: process.resourcesPath,
      });
  const execFileFn = typeof deps.execFile === 'function' ? deps.execFile : runExecFile;
  const statFn = deps.stat || fs.promises.stat;
  const statfsFn = deps.statfs || fs.promises.statfs;
  const maxConcurrency = Number.isInteger(deps.maxConcurrency) && deps.maxConcurrency > 0
    ? deps.maxConcurrency
    : DEFAULT_THUMB_MAX_CONCURRENCY;
  const timeoutMs = Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0
    ? deps.timeoutMs
    : DEFAULT_THUMB_TIMEOUT_MS;
  const diskMaxBytes = Number.isFinite(deps.diskMaxBytes) && deps.diskMaxBytes > 0
    ? deps.diskMaxBytes
    : DEFAULT_DISK_CACHE_MAX_BYTES;
  const diskMaxEntries = Number.isInteger(deps.diskMaxEntries) && deps.diskMaxEntries > 0
    ? deps.diskMaxEntries
    : DEFAULT_DISK_CACHE_MAX_ENTRIES;
  const memMaxBytes = Number.isFinite(deps.memMaxBytes) && deps.memMaxBytes > 0
    ? deps.memMaxBytes
    : DEFAULT_MEM_CACHE_MAX_BYTES;
  const memMaxEntries = Number.isInteger(deps.memMaxEntries) && deps.memMaxEntries > 0
    ? deps.memMaxEntries
    : DEFAULT_MEM_CACHE_MAX_ENTRIES;
  const logger = deps.logger || console;

  const limit = createConcurrencyLimiter(maxConcurrency);
  const inFlight = new Map(); // cacheKey -> Promise<Buffer | null>
  const memCache = new Map(); // cacheKey -> Buffer (insertion order = LRU)
  let memBytes = 0;

  const diskIndex = new Map(); // fileName -> { size, mtimeMs }
  let diskBytes = 0;
  let diskScanPromise = null;
  let pruneRunning = false;
  let pruneRequested = false;

  const getThumbDir = () => path.join(getCacheDir(), 'thumbs');

  function touchMem(key, buf) {
    if (memCache.has(key)) {
      const prev = memCache.get(key);
      memBytes -= prev.byteLength;
      memCache.delete(key);
    }
    if (buf.byteLength > memMaxBytes) return;
    memCache.set(key, buf);
    memBytes += buf.byteLength;
    while (memCache.size > memMaxEntries || memBytes > memMaxBytes) {
      const oldestKey = memCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = memCache.get(oldestKey);
      memCache.delete(oldestKey);
      memBytes -= oldest.byteLength;
    }
  }

  function ensureDiskIndex() {
    if (diskScanPromise) return diskScanPromise;
    diskScanPromise = (async () => {
      const dir = getThumbDir();
      let names;
      try {
        names = await fs.promises.readdir(dir);
      } catch (err) {
        if (isNotFound(err)) return;
        logger?.warn?.('[thumbnail-ipc] disk cache scan failed:', err?.message || String(err));
        return;
      }
      const entries = [];
      for (const name of names) {
        if (!THUMB_FILE_RE.test(name)) continue;
        try {
          const st = await fs.promises.stat(path.join(dir, name));
          if (st.isFile()) {
            entries.push({ name, size: st.size, mtimeMs: st.mtimeMs });
          }
        } catch {
          // ignore vanished entries
        }
      }
      entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const e of entries) {
        if (!diskIndex.has(e.name)) {
          diskIndex.set(e.name, { size: e.size, mtimeMs: e.mtimeMs });
          diskBytes += e.size;
        }
      }
    })();
    return diskScanPromise;
  }

  function touchDisk(fileName, size) {
    const prev = diskIndex.get(fileName);
    if (prev) {
      diskBytes -= prev.size;
      diskIndex.delete(fileName);
    }
    diskIndex.set(fileName, { size, mtimeMs: Date.now() });
    diskBytes += size;
  }

  function schedulePrune() {
    if (diskIndex.size <= diskMaxEntries && diskBytes <= diskMaxBytes) return;
    if (pruneRunning) {
      pruneRequested = true;
      return;
    }
    pruneRunning = true;
    void (async () => {
      try {
        const dir = getThumbDir();
        do {
          pruneRequested = false;
          while (diskIndex.size > diskMaxEntries || diskBytes > diskMaxBytes) {
            const oldestName = diskIndex.keys().next().value;
            if (!oldestName) break;
            const entry = diskIndex.get(oldestName);
            diskIndex.delete(oldestName);
            diskBytes = Math.max(0, diskBytes - (entry?.size || 0));
            await fs.promises.rm(path.join(dir, oldestName), { force: true }).catch(() => {});
          }
        } while (pruneRequested);
      } finally {
        pruneRunning = false;
      }
    })();
  }

  function toCopyUint8(buf) {
    if (!buf) return null;
    const copy = new Uint8Array(buf.byteLength);
    copy.set(buf);
    return copy;
  }

  async function diskFree(_event, dirPath) {
    return getDiskFree(dirPath, {
      defaultDir: getCacheDir(),
      allowedRoots: getAllowedRoots(),
      statfs: statfsFn,
      stat: statFn,
    });
  }

  async function ffmpegThumb(_event, opts) {
    const req = normalizeThumbRequest(opts);
    if (!req) return null;
    if (isPathAllowed && !isPathAllowed(req.sourcePath)) return null;

    let st;
    try {
      st = await statFn(req.sourcePath);
      if (!st?.isFile?.()) return null;
    } catch {
      return null;
    }

    const key = crypto
      .createHash('sha256')
      .update(`${req.sourcePath}|${st.size}|${Math.round(st.mtimeMs)}|${req.timeSec.toFixed(3)}|${req.width}x${req.height}`)
      .digest('hex');

    const memHit = memCache.get(key);
    if (memHit) {
      touchMem(key, memHit);
      return toCopyUint8(memHit);
    }

    let pending = inFlight.get(key);
    if (!pending) {
      pending = (async () => {
        await ensureDiskIndex();
        const fileName = `${key}.jpg`;
        const filePath = path.join(getThumbDir(), fileName);

        try {
          const cached = await fs.promises.readFile(filePath);
          if (isValidJpeg(cached)) {
            touchDisk(fileName, cached.byteLength);
            touchMem(key, cached);
            return cached;
          }
          await fs.promises.rm(filePath, { force: true }).catch(() => {});
        } catch (err) {
          if (!isNotFound(err)) {
            logger?.warn?.('[thumbnail-ipc] disk cache read failed:', err?.message || String(err));
          }
        }

        const buf = await limit(async () => {
          const ffmpegBin = resolveFfmpeg();
          const args = buildFfmpegThumbArgs(req.sourcePath, req);
          try {
            const stdout = await execFileFn(ffmpegBin, args, {
              shell: false,
              windowsHide: true,
              encoding: 'buffer',
              maxBuffer: DEFAULT_THUMB_MAX_OUTPUT_BYTES,
              timeout: timeoutMs,
            });
            const out = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout || []);
            if (!isValidJpeg(out)) return null;
            return out;
          } catch (err) {
            logger?.warn?.(`[thumbnail-ipc] ffmpeg thumb failed (${path.basename(req.sourcePath)}):`, err?.message || String(err));
            return null;
          }
        });

        if (!buf) return null;
        touchMem(key, buf);
        try {
          await atomicWriteFile(filePath, buf);
          touchDisk(fileName, buf.byteLength);
          schedulePrune();
        } catch (err) {
          logger?.warn?.('[thumbnail-ipc] disk cache write failed:', err?.message || String(err));
        }
        return buf;
      })().finally(() => {
        inFlight.delete(key);
      });
      inFlight.set(key, pending);
    }

    const result = await pending;
    return toCopyUint8(result);
  }

  return {
    diskFree,
    ffmpegThumb,
    getStats: () => ({
      memEntries: memCache.size,
      memBytes,
      diskEntries: diskIndex.size,
      diskBytes,
      inFlight: inFlight.size,
    }),
  };
}

function registerThumbnailIpc({ ipcMain, ...deps } = {}) {
  const handlers = createThumbnailHandlers(deps);
  ipcMain.handle('sibcut:disk-free', handlers.diskFree);
  ipcMain.handle('sibcut:ffmpeg-thumb', handlers.ffmpegThumb);
  return handlers;
}

module.exports = {
  DEFAULT_THUMB_MAX_CONCURRENCY,
  DEFAULT_THUMB_TIMEOUT_MS,
  DEFAULT_DISK_CACHE_MAX_BYTES,
  DEFAULT_DISK_CACHE_MAX_ENTRIES,
  DEFAULT_MEM_CACHE_MAX_BYTES,
  DEFAULT_MEM_CACHE_MAX_ENTRIES,
  getDefaultCacheDir,
  isSafeAbsolutePath,
  isValidJpeg,
  normalizeThumbRequest,
  buildFfmpegThumbArgs,
  getDiskFree,
  createThumbnailHandlers,
  registerThumbnailIpc,
};
