const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { resolveFfmpegPath } = require('./ffmpeg-export.cjs');
const { isSafeAbsolutePath } = require('./thumbnail-ipc.cjs');

const DEFAULT_PEAKS_RATE = 100;
const MIN_PEAKS_RATE = 1;
const MAX_PEAKS_RATE = 1000;
const DEFAULT_PCM_SAMPLE_RATE = 8000;
const DEFAULT_PEAKS_MAX_CONCURRENCY = 2;
const DEFAULT_PEAKS_TIMEOUT_MS = 120_000;
const MAX_PEAKS_BUCKETS = 2_000_000;
const MAX_STDERR_BYTES = 4096;
const NO_AUDIO_STREAM_RE = /does not contain any stream|matches no streams|no audio stream|Stream map .* matches no streams/i;

function emptyPeaksResult(rate = DEFAULT_PEAKS_RATE) {
  return {
    rate,
    data: new Float32Array(0),
    rms: new Float32Array(0),
    duration: 0,
  };
}

function clampRate(value, fallback = DEFAULT_PEAKS_RATE) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(MIN_PEAKS_RATE, Math.min(MAX_PEAKS_RATE, n));
}

function normalizePeaksRequest(opts = {}) {
  const sourcePath = opts?.sourcePath;
  if (!isSafeAbsolutePath(sourcePath)) return null;
  return {
    sourcePath: path.resolve(sourcePath),
    rate: clampRate(opts?.rate, DEFAULT_PEAKS_RATE),
  };
}

function buildFfmpegPeaksArgs(resolvedSource, sampleRate = DEFAULT_PCM_SAMPLE_RATE) {
  return [
    '-hide_banner',
    '-loglevel', 'error',
    '-nostdin',
    '-i', resolvedSource,
    '-vn',
    '-sn',
    '-dn',
    '-map', '0:a:0',
    '-ac', '1',
    '-ar', String(sampleRate),
    '-f', 's16le',
    'pipe:1',
  ];
}

function isNoAudioStreamError(stderr) {
  return NO_AUDIO_STREAM_RE.test(String(stderr || ''));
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

/**
 * Streaming s16le mono PCM -> { rate, data (Float32Array 2*N min/max), rms (Float32Array N), duration }.
 * Keeps RAM bounded regardless of media duration by folding samples directly into buckets.
 */
function createStreamingPeaksAccumulator({
  rate = DEFAULT_PEAKS_RATE,
  sampleRate = DEFAULT_PCM_SAMPLE_RATE,
  maxBuckets = MAX_PEAKS_BUCKETS,
} = {}) {
  const safeRate = clampRate(rate, DEFAULT_PEAKS_RATE);
  const safeSampleRate = Math.max(1, Math.round(Number(sampleRate) || DEFAULT_PCM_SAMPLE_RATE));
  const samplesPerBucket = safeSampleRate / safeRate;
  const capLimit = Math.max(1, Math.floor(maxBuckets));

  let cap = Math.min(4096, capLimit);
  let data = new Float32Array(cap * 2);
  let rms = new Float32Array(cap);
  let bucketCount = 0;

  let lo = Infinity;
  let hi = -Infinity;
  let sumSq = 0;
  let count = 0;
  let totalSamples = 0;
  let nextBoundary = Math.max(1, Math.round(samplesPerBucket));
  let hasCarry = false;
  let carryByte = 0;
  let capped = false;

  function ensureCapacity(needed) {
    if (needed <= cap) return true;
    if (cap >= capLimit) return false;
    const nextCap = Math.min(capLimit, Math.max(needed, cap * 2));
    const nextData = new Float32Array(nextCap * 2);
    nextData.set(data.subarray(0, bucketCount * 2));
    const nextRms = new Float32Array(nextCap);
    nextRms.set(rms.subarray(0, bucketCount));
    data = nextData;
    rms = nextRms;
    cap = nextCap;
    return true;
  }

  function flushBucket() {
    if (count <= 0) return;
    if (!ensureCapacity(bucketCount + 1)) {
      capped = true;
      lo = Infinity;
      hi = -Infinity;
      sumSq = 0;
      count = 0;
      return;
    }
    data[bucketCount * 2] = lo;
    data[bucketCount * 2 + 1] = hi;
    const val = Math.sqrt(sumSq / count);
    rms[bucketCount] = val > 1 ? 1 : val > 0 ? val : 0;
    bucketCount++;
    lo = Infinity;
    hi = -Infinity;
    sumSq = 0;
    count = 0;
    nextBoundary = Math.max(totalSamples + 1, Math.round((bucketCount + 1) * samplesPerBucket));
  }

  function pushSampleInt16(int16) {
    if (capped) return;
    const s = int16 / 32768;
    if (s < lo) lo = s;
    if (s > hi) hi = s;
    sumSq += s * s;
    count++;
    totalSamples++;
    if (totalSamples >= nextBoundary) flushBucket();
  }

  function push(chunk) {
    if (capped || !chunk || !chunk.length) return;
    let i = 0;
    const len = chunk.length;
    if (hasCarry) {
      hasCarry = false;
      const u16 = carryByte | (chunk[0] << 8);
      pushSampleInt16(u16 >= 0x8000 ? u16 - 0x10000 : u16);
      i = 1;
    }
    const end = len - ((len - i) & 1);
    for (; i < end; i += 2) {
      const u16 = chunk[i] | (chunk[i + 1] << 8);
      pushSampleInt16(u16 >= 0x8000 ? u16 - 0x10000 : u16);
    }
    if (i < len) {
      hasCarry = true;
      carryByte = chunk[i];
    }
  }

  function finish() {
    if (count > 0 && !capped) flushBucket();
    if (bucketCount === 0) return emptyPeaksResult(safeRate);
    return {
      rate: safeRate,
      data: data.slice(0, bucketCount * 2),
      rms: rms.slice(0, bucketCount),
      duration: totalSamples / safeSampleRate,
    };
  }

  return { push, finish };
}

function runFfmpegPeaks(ffmpegBin, resolvedSource, {
  rate = DEFAULT_PEAKS_RATE,
  sampleRate = DEFAULT_PCM_SAMPLE_RATE,
  timeoutMs = DEFAULT_PEAKS_TIMEOUT_MS,
  spawnFn = spawn,
  logger = console,
} = {}) {
  const args = buildFfmpegPeaksArgs(resolvedSource, sampleRate);
  const acc = createStreamingPeaksAccumulator({ rate, sampleRate });

  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let stderrBuf = '';
    let child;
    let timer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };

    try {
      child = spawnFn(ffmpegBin, args, {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      logger?.warn?.(`[peaks-ipc] ffmpeg spawn failed (${path.basename(resolvedSource)}):`, err?.message || String(err));
      finish(emptyPeaksResult(rate));
      return;
    }

    timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (chunk) => {
      acc.push(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      if (stderrBuf.length >= MAX_STDERR_BYTES) return;
      stderrBuf += chunk.toString('utf8').slice(0, MAX_STDERR_BYTES - stderrBuf.length);
    });
    child.on('error', (err) => {
      logger?.warn?.(`[peaks-ipc] ffmpeg error (${path.basename(resolvedSource)}):`, err?.message || String(err));
      finish(emptyPeaksResult(rate));
    });
    child.on('close', (code) => {
      const result = acc.finish();
      if (code === 0) {
        finish(result);
        return;
      }
      if (result.data.length === 0 && isNoAudioStreamError(stderrBuf)) {
        finish(emptyPeaksResult(rate));
        return;
      }
      if (timedOut) {
        logger?.warn?.(`[peaks-ipc] ffmpeg peaks timed out (${path.basename(resolvedSource)})`);
        finish(emptyPeaksResult(rate));
        return;
      }
      if (result.data.length === 0) {
        const msg = stderrBuf.trim().split(/\r?\n/)[0] || `exit code ${code}`;
        logger?.warn?.(`[peaks-ipc] ffmpeg peaks failed (${path.basename(resolvedSource)}): ${msg}`);
      }
      finish(result);
    });
  });
}

function createPeaksHandlers(deps = {}) {
  const appArg = deps.app || null;
  const isPathAllowed = typeof deps.isPathAllowed === 'function' ? deps.isPathAllowed : null;
  const resolveFfmpeg = typeof deps.resolveFfmpegPath === 'function'
    ? deps.resolveFfmpegPath
    : () => resolveFfmpegPath({
        isPackaged: Boolean(appArg?.isPackaged),
        resourcesPath: process.resourcesPath,
      });
  const spawnFn = typeof deps.spawn === 'function' ? deps.spawn : spawn;
  const statFn = deps.stat || fs.promises.stat;
  const sampleRate = Number.isFinite(deps.sampleRate) && deps.sampleRate > 0
    ? Math.round(deps.sampleRate)
    : DEFAULT_PCM_SAMPLE_RATE;
  const maxConcurrency = Number.isInteger(deps.maxConcurrency) && deps.maxConcurrency > 0
    ? deps.maxConcurrency
    : DEFAULT_PEAKS_MAX_CONCURRENCY;
  const timeoutMs = Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0
    ? deps.timeoutMs
    : DEFAULT_PEAKS_TIMEOUT_MS;
  const logger = deps.logger || console;

  const limit = createConcurrencyLimiter(maxConcurrency);
  const inFlight = new Map();

  async function extractPeaks(_event, opts) {
    const req = normalizePeaksRequest(opts);
    if (!req) return emptyPeaksResult(clampRate(opts?.rate, DEFAULT_PEAKS_RATE));
    if (isPathAllowed && !isPathAllowed(req.sourcePath)) {
      return emptyPeaksResult(req.rate);
    }

    let st;
    try {
      st = await statFn(req.sourcePath);
      if (!st?.isFile?.()) return emptyPeaksResult(req.rate);
    } catch {
      return emptyPeaksResult(req.rate);
    }

    const key = `${req.sourcePath}|${st.size}|${Math.round(st.mtimeMs)}|${req.rate}`;
    let pending = inFlight.get(key);
    if (!pending) {
      pending = limit(() => runFfmpegPeaks(resolveFfmpeg(), req.sourcePath, {
        rate: req.rate,
        sampleRate,
        timeoutMs,
        spawnFn,
        logger,
      })).finally(() => {
        inFlight.delete(key);
      });
      inFlight.set(key, pending);
    }

    const result = await pending;
    return {
      rate: result.rate,
      data: result.data.slice(),
      rms: result.rms.slice(),
      duration: result.duration,
    };
  }

  return {
    extractPeaks,
    getStats: () => ({ inFlight: inFlight.size }),
  };
}

function registerPeaksIpc({ ipcMain, ...deps } = {}) {
  const handlers = createPeaksHandlers(deps);
  ipcMain.handle('sibcut:peaks-extract', handlers.extractPeaks);
  return handlers;
}

module.exports = {
  DEFAULT_PEAKS_RATE,
  DEFAULT_PCM_SAMPLE_RATE,
  DEFAULT_PEAKS_MAX_CONCURRENCY,
  DEFAULT_PEAKS_TIMEOUT_MS,
  MAX_PEAKS_BUCKETS,
  emptyPeaksResult,
  normalizePeaksRequest,
  buildFfmpegPeaksArgs,
  isNoAudioStreamError,
  createStreamingPeaksAccumulator,
  createPeaksHandlers,
  registerPeaksIpc,
};
