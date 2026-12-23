/**
 * Renderer-side client for fast-dpdfnet AI speech noise reduction.
 *
 * Uses the Electron preload bridge (`window.sibcutDesktop.denoise` or
 * `window.sibcut.denoise`) to run inference once per asset, cache the
 * denoised interleaved Float32Array PCM in memory and on disk, and blend
 * wet (denoised) and dry (original) audio instantaneously for 0-100% Strength.
 */
import { getDesktopBridge } from '../desktop/bridge.js';

export const DPDFNET_MODEL_VERSION = 'dpdfnet-v1';
export const MEM_CACHE_MAX_BYTES = 192 * 1024 * 1024; // 192 MB
export const MEM_CACHE_MAX_ENTRIES = 12;

const memCache = new Map(); // cacheKey -> { pcm, sampleRate, channels, cached, cacheKey, byteLength }
let memCacheBytes = 0;
const inFlight = new Map(); // cacheKey -> Promise<entry>
let nextJobId = 1;

function evictMemCache() {
  for (const [k, v] of memCache) {
    if (memCache.size <= MEM_CACHE_MAX_ENTRIES && memCacheBytes <= MEM_CACHE_MAX_BYTES) break;
    // Keep the most-recently-used single entry if it alone exceeds the byte cap
    // so playback does not re-read disk on every frame.
    if (memCache.size <= 1) break;
    memCache.delete(k);
    memCacheBytes -= v.byteLength || 0;
  }
  if (memCacheBytes < 0) memCacheBytes = 0;
}

/** Resolve the denoise IPC bridge when running in Electron (or tests). */
export function getDenoiseBridge() {
  if (typeof window === 'undefined') return null;
  return getDesktopBridge()?.denoise || null;
}

/** Sanitize a string segment so cache keys are safe across filesystems and IPC. */
function safeSegment(value) {
  return String(value ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

/**
 * Compute a deterministic cache key for a clip asset and model version.
 * Uses `asset.hash || asset.id`, `asset.size`, `asset.duration`, and version tag.
 */
export function denoiseCacheKey(asset, modelVersion = DPDFNET_MODEL_VERSION) {
  if (!asset || typeof asset !== 'object') {
    throw new Error('Cannot compute denoise cache key without an asset.');
  }
  const identity = safeSegment(asset.hash || asset.id || 'unknown');
  const size = Number.isFinite(Number(asset.size)) ? Math.round(Number(asset.size)) : 0;
  const duration = Number.isFinite(Number(asset.duration)) ? Math.round(Number(asset.duration)) : 0;
  const version = safeSegment(modelVersion || DPDFNET_MODEL_VERSION);
  return `${version}_${identity}_${size}_${duration}`;
}

/** Look up a previously denoised asset in the renderer in-memory cache (LRU). */
export function getMemoryCachedDenoised(cacheKey) {
  if (!cacheKey) return null;
  const hit = memCache.get(cacheKey);
  if (!hit) return null;
  // Refresh LRU order.
  memCache.delete(cacheKey);
  memCache.set(cacheKey, hit);
  return hit;
}

/** Store a denoised PCM entry in the renderer in-memory cache with bounded LRU eviction. */
export function setMemoryCachedDenoised(cacheKey, entry) {
  if (!cacheKey || !entry?.pcm) return null;
  const prev = memCache.get(cacheKey);
  if (prev) {
    memCache.delete(cacheKey);
    memCacheBytes -= prev.byteLength || 0;
  }
  const pcm = entry.pcm instanceof Float32Array ? entry.pcm : new Float32Array(entry.pcm);
  const stored = {
    pcm,
    sampleRate: entry.sampleRate || 48000,
    channels: Math.max(1, entry.channels || 1),
    cached: Boolean(entry.cached),
    cacheKey,
    byteLength: pcm.byteLength,
  };
  memCache.set(cacheKey, stored);
  memCacheBytes += stored.byteLength;
  evictMemCache();
  return stored;
}

/** Current renderer in-memory denoise cache usage. */
export function getDenoisedCacheStats() {
  return { entries: memCache.size, bytes: memCacheBytes };
}

/** Clear one entry (or all entries) from the in-memory cache. */
export function clearDenoisedCache(cacheKey) {
  if (cacheKey) {
    const prev = memCache.get(cacheKey);
    if (prev) memCacheBytes = Math.max(0, memCacheBytes - (prev.byteLength || 0));
    memCache.delete(cacheKey);
    inFlight.delete(cacheKey);
  } else {
    memCache.clear();
    memCacheBytes = 0;
    inFlight.clear();
  }
}

/**
 * Interleave planar Float32Array channels into a single Float32Array of
 * length `frames * channels`.
 */
export function interleaveChannels(channels) {
  const nch = channels?.length || 0;
  if (!nch) return new Float32Array(0);
  const frames = channels[0].length;
  if (nch === 1) return channels[0].slice();
  const out = new Float32Array(frames * nch);
  for (let c = 0; c < nch; c++) {
    const src = channels[c];
    for (let i = 0, j = c; i < frames; i++, j += nch) {
      out[j] = src[i];
    }
  }
  return out;
}

/**
 * Deinterleave an interleaved Float32Array into planar Float32Array[] channels.
 */
export function deinterleaveChannels(pcm, channels = 1) {
  const nch = Math.max(1, channels | 0);
  if (!pcm?.length) return Array.from({ length: nch }, () => new Float32Array(0));
  if (nch === 1) return [pcm];
  const frames = Math.floor(pcm.length / nch);
  const out = Array.from({ length: nch }, () => new Float32Array(frames));
  for (let c = 0; c < nch; c++) {
    const dst = out[c];
    for (let i = 0, j = c; i < frames; i++, j += nch) {
      dst[i] = pcm[j];
    }
  }
  return out;
}

/**
 * Pure dry/wet linear mix helper for instant 0-100% Strength blending.
 *
 * @param {Float32Array} dry Original signal samples
 * @param {Float32Array} wet Denoised signal samples
 * @param {number} amount01 Mix ratio clamped to [0, 1] (0 = dry, 1 = wet)
 * @returns {Float32Array} Newly allocated blended buffer of length `dry.length`
 */
export function blendDryWet(dry, wet, amount01) {
  const len = dry?.length || 0;
  if (!len) return new Float32Array(0);
  const a = Number.isFinite(amount01) ? Math.min(1, Math.max(0, amount01)) : 0;
  if (a <= 0 || !wet?.length) return dry instanceof Float32Array ? dry.slice() : new Float32Array(dry);
  const out = new Float32Array(len);
  const dryGain = 1 - a;
  if (a >= 1) {
    const copyLen = Math.min(len, wet.length);
    out.set(wet.subarray(0, copyLen));
    if (copyLen < len) out.set(dry.subarray(copyLen), copyLen);
    return out;
  }
  const wetLen = wet.length;
  for (let i = 0; i < len; i++) {
    out[i] = i < wetLen ? dry[i] * dryGain + wet[i] * a : dry[i];
  }
  return out;
}

function abortError(message = 'Noise reduction canceled') {
  return new DOMException(message, 'AbortError');
}

function unavailableError() {
  return new Error(
    'AI noise reduction (DPDFNet) is unavailable. Run Sibcut desktop with the fast-dpdfnet model installed to use Reduce noise.',
  );
}

/** Query backend availability/status without throwing when bridge is missing. */
export async function denoiseStatus({ bridge } = {}) {
  const b = bridge ?? getDenoiseBridge();
  if (!b || typeof b.status !== 'function') {
    return { available: false, dir: '', model: null, sampleRate: 48000, missing: ['bridge'] };
  }
  return b.status();
}

/**
 * Try loading a cached denoised buffer from disk into the memory cache without
 * running inference. Returns null if unavailable or not cached.
 */
export async function loadCachedDenoised(cacheKey, { bridge } = {}) {
  if (!cacheKey) return null;
  const mem = getMemoryCachedDenoised(cacheKey);
  if (mem) return mem;
  const b = bridge ?? getDenoiseBridge();
  if (!b || typeof b.getCached !== 'function') return null;
  try {
    const res = await b.getCached(cacheKey);
    if (res?.found && res.pcm) {
      return setMemoryCachedDenoised(cacheKey, { ...res, cached: true });
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Ensure an asset's denoised PCM is available in memory cache.
 *
 * Resolution order:
 *   1. In-memory cache (unless `force` is true)
 *   2. Disk cache via `bridge.denoise.getCached(cacheKey)` (unless `force` is true)
 *   3. Decode asset audio via `decode({ signal })` and call `bridge.denoise.process(...)`
 *
 * Supports progress reporting and AbortSignal cancellation.
 */
export async function ensureDenoised(asset, { decode, force = false, signal, onProgress, bridge } = {}) {
  signal?.throwIfAborted?.();
  const cacheKey = denoiseCacheKey(asset);

  if (!force) {
    const mem = getMemoryCachedDenoised(cacheKey);
    if (mem) return mem;
  }

  const b = bridge ?? getDenoiseBridge();

  if (!force && b && typeof b.getCached === 'function') {
    const cached = await b.getCached(cacheKey);
    signal?.throwIfAborted?.();
    if (cached?.found && cached.pcm) {
      return setMemoryCachedDenoised(cacheKey, { ...cached, cached: true });
    }
  }

  if (!b || typeof b.process !== 'function') {
    throw unavailableError();
  }

  if (!force && inFlight.has(cacheKey) && !signal && !onProgress) {
    return inFlight.get(cacheKey);
  }

  if (typeof decode !== 'function') {
    throw new Error('Cannot run noise reduction without an audio decoder.');
  }

  const jobId = `dpdfnet-${Date.now()}-${nextJobId++}`;
  const run = (async () => {
    let offProgress = () => {};
    let onAbort = null;
    try {
      signal?.throwIfAborted?.();
      onProgress?.({ jobId, progress: 0, message: 'Decoding audio…' });
      const decoded = await decode({ signal });
      signal?.throwIfAborted?.();
      if (!decoded || !decoded.channels?.length || !decoded.channels[0]?.length) {
        throw new Error('No sound found in this clip.');
      }
      const channels = decoded.channels.length;
      const sampleRate = decoded.sampleRate || 48000;
      const pcm = interleaveChannels(decoded.channels);

      if (typeof b.onProgress === 'function') {
        offProgress = b.onProgress((ev) => {
          if (!ev || (ev.jobId && ev.jobId !== jobId)) return;
          onProgress?.({
            jobId,
            progress: Math.min(1, Math.max(0, Number(ev.progress) || 0)),
            message: ev.message || '',
          });
        }) || (() => {});
      }

      if (signal) {
        onAbort = () => {
          b.cancel?.(jobId)?.catch?.(() => {});
        };
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) {
          onAbort();
          throw abortError();
        }
      }

      const res = await b.process({ jobId, cacheKey, pcm, sampleRate, channels });
      if (signal?.aborted) throw abortError();
      if (!res?.pcm) throw new Error('DPDFNet returned no audio.');

      return setMemoryCachedDenoised(cacheKey, {
        pcm: res.pcm,
        sampleRate: res.sampleRate || sampleRate,
        channels: res.channels || channels,
        cached: Boolean(res.cached),
      });
    } finally {
      offProgress();
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }
  })();

  if (!force) {
    inFlight.set(cacheKey, run);
    run.finally(() => {
      if (inFlight.get(cacheKey) === run) inFlight.delete(cacheKey);
    }).catch(() => {});
  }

  return run;
}
