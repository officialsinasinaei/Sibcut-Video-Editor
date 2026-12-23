/**
 * Compositor side of automatic background removal (model/cutout.js) and
 * skin retouch (model/retouch.js): runs RVM ResNet50 FP32 via media/segmenter.js
 * and binds alpha mattes paired with FrameCache canvases for LAYER_FS.
 *
 * Alpha-only byte-budgeted cache architecture (<= 192 MB RAM sliding window):
 *  - `alphas`: immutable single-channel uint8 neural alpha mattes keyed by
 *    `(assetId, frameIdx)` at native aspect ratio (capped at 720p). Survives
 *    clip splits, trims, speed changes, copies, and undo/redo with 0 re-inference.
 *  - Video pixel frames live solely in `FrameCache` (no duplicate canvas tier).
 *
 * Per-clip temporal stabilization (`smooth`) and brush overrides (`strokes`)
 * are applied lazily per clip view so live slider edits update immediately and
 * Player preview + Export produce 1:1 identical mattes.
 */
import { computeMatteDims, createMatteSession, segmentFrame, ready, segmenterState, onSegmenterChange, hostMemoryInfo } from '../media/segmenter.js';
import { resolveHostMemoryMB, PlayheadIndex } from './playhead-cache.js';
import {
  matteWindow,
  stabilizeBytes,
  strokeOverride,
  quantizeMatte,
  cleanupLargestCC,
  CUTOUT_DEFAULT,
  MATTE_MAX_FPS,
  matteFpsFor,
  matteFrameIdx,
  matteFrameCount,
  clipMatteFrameRange,
} from '../model/cutout.js';

export { MATTE_MAX_FPS, matteFpsFor, matteFrameIdx, matteFrameCount, clipMatteFrameRange };
import { retouchAmounts } from '../model/retouch.js';
import { faceParseAvailable } from '../media/face-parser.js';
import { clipUsesBodyEffect } from '../model/body-effects.js';
import { allClipsDeep } from '../model/compound.js';
import { makeCanvas } from '../lib/canvas.js';
import { projectRevision } from '../model/revision.js';
import { frameOf, drawUpright, faceModelsIn, ensureFaceModels, onFaceModelsReady, bindFaceLayer, rawTexture } from './face-render.js';
import { bindBodyLayer } from './body-render.js';
import { getDesktopMatteCache } from '../desktop/bridge.js';

/** Texture unit of the matte (masks use 6). */
export const MATTE_UNIT = 7;

/** Model & preprocess version tags used to key the compact disk-backed matte cache. */
export const MATTE_MODEL_VERSION = 'rvm-rn50-1';
export const MATTE_PREPROCESS_VERSION = 'native-cc-1';

/** Compact sliding-window RAM byte budget (disk cache makes re-reads instant). */
export const MAX_CACHE_BYTES = 160 * 1024 * 1024;

const MAX_DISK_WRITE_QUEUE = 128;
const MAX_CONCURRENT_DISK_WRITES = 4;

/**
 * Derive a filesystem-safe disk cache key from `(assetFingerprint_or_id, modelVersion, preprocessVersion)`.
 * Never keyed by clip ID or color/speed/trim edits so splits/trims/re-edits reuse cached mattes.
 */
export function matteCacheKeyForAsset(assetOrId, modelVersion = MATTE_MODEL_VERSION, preprocessVersion = MATTE_PREPROCESS_VERSION) {
  const raw = typeof assetOrId === 'object' && assetOrId !== null
    ? (assetOrId.fingerprint || assetOrId.id || 'default')
    : (assetOrId || 'default');
  const safeId = String(raw).replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/\.{2,}/g, '_').replace(/^[^a-zA-Z0-9]+/, 'a').slice(0, 64) || 'default';
  const safeModel = String(modelVersion).replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 28);
  const safePre = String(preprocessVersion).replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 28);
  return `${safeId}__${safeModel}__${safePre}`;
}

/**
 * Compute adaptive alpha cache sliding-window budget from system memory and free RAM headroom.
 * Disk-backed matte caching lets RAM stay compact (128-192 MB) while keeping scrubbing instant.
 */
export function computeDynamicBudget({ totalMemMB = 0, freeMemMB = 0 } = {}) {
  const { total: tot, free } = resolveHostMemoryMB({ totalMemMB, freeMemMB }, hostMemoryInfo);
  let maxMB = 160;
  if (tot >= 14000 && free >= 3500) maxMB = 192;
  else if (tot < 8192 || free < 1800) maxMB = 128;
  return {
    maxBytes: maxMB * 1024 * 1024,
    maxFrameBytes: 0,
  };
}

const MAX_FRAME_STEP = 0.25;
const SHOT_CUT_THRESHOLD = 0.14;
const MAX_RECENT_COHERENT = 16;

let nextPacketVersion = 1;

function sampleThumb(rgba, w, h) {
  const thumb = new Uint8Array(64 * 3);
  let k = 0;
  for (let gy = 0; gy < 8; gy++) {
    const y = Math.min(h - 1, Math.floor(((gy + 0.5) / 8) * h));
    for (let gx = 0; gx < 8; gx++) {
      const x = Math.min(w - 1, Math.floor(((gx + 0.5) / 8) * w));
      const p = (y * w + x) * 4;
      thumb[k++] = rgba[p];
      thumb[k++] = rgba[p + 1];
      thumb[k++] = rgba[p + 2];
    }
  }
  return thumb;
}

function isShotCut(prevThumb, nextThumb) {
  if (!prevThumb || !nextThumb || prevThumb.length !== nextThumb.length) return true;
  let diff = 0;
  for (let i = 0; i < prevThumb.length; i++) diff += Math.abs(prevThumb[i] - nextThumb[i]);
  return diff / (prevThumb.length * 255) > SHOT_CUT_THRESHOLD;
}

const matteReadyListeners = new Set();
const notifyMatteReady = () => {
  for (const fn of matteReadyListeners) fn();
};

const cutoutProgressListeners = new Set();
const cutoutProgressByKey = new Map(); // cacheKey -> { status: 'pending'|'analyzing'|'ready', done, total, fraction, bakeState, fps, cachedFrames, fpsActual, etaSec, baking }
const cutoutRateByKey = new Map(); // cacheKey -> { done, atMs, emaFps }
let progressEmitQueued = false;

function nowMs() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function scheduleProgressEmit() {
  if (progressEmitQueued || !cutoutProgressListeners.size) return;
  progressEmitQueued = true;
  queueMicrotask(() => {
    progressEmitQueued = false;
    for (const fn of cutoutProgressListeners) fn(cutoutProgressByKey);
  });
}

function defaultCutoutProgress(fps = MATTE_MAX_FPS) {
  return {
    status: 'pending',
    done: 0,
    total: 0,
    fraction: 0,
    bakeState: 'idle',
    fps,
    cachedFrames: null,
    fpsActual: 0,
    etaSec: null,
    baking: false,
  };
}

function computeBakeTelemetry(key, done, total, bakeState, prev) {
  const baking = bakeState === 'baking' && !(total > 0 && done >= total);
  if (!baking) {
    cutoutRateByKey.delete(key);
    return { fpsActual: 0, etaSec: null, baking: false };
  }
  const t = nowMs();
  let r = cutoutRateByKey.get(key);
  let emaFps = prev?.bakeState === 'baking' ? (prev.fpsActual || 0) : 0;
  if (!r || done < r.done) {
    r = { done, atMs: t, emaFps };
    cutoutRateByKey.set(key, r);
  } else if (done > r.done) {
    const dt = (t - r.atMs) / 1000;
    if (dt >= 0.05) {
      const instFps = (done - r.done) / dt;
      if (Number.isFinite(instFps) && instFps > 0 && instFps < 1000) {
        r.emaFps = r.emaFps > 0 ? r.emaFps * 0.72 + instFps * 0.28 : instFps;
      }
      r.done = done;
      r.atMs = t;
    }
    emaFps = r.emaFps;
  } else {
    emaFps = r.emaFps;
  }
  const fpsActual = emaFps > 0 ? Math.round(emaFps * 10) / 10 : 0;
  const remaining = total > done ? total - done : 0;
  const etaSec = fpsActual > 0 && remaining > 0 ? Math.max(0, Math.round((remaining / fpsActual) * 10) / 10) : null;
  return { fpsActual, etaSec, baking: true };
}

/** Update per-asset cutout matte analysis progress and notify timeline subscribers. */
export function setCutoutProgress(
  assetOrKey,
  { done, total, status = null, bakeState = null, fps = null, cachedFrames = undefined, replaceFrames = false } = {},
) {
  const key = typeof assetOrKey === 'object' && assetOrKey !== null
    ? matteCacheKeyForAsset(assetOrKey)
    : String(assetOrKey || 'default');
  const prev = cutoutProgressByKey.get(key);
  let resolvedFrames = prev?.cachedFrames || null;
  if (cachedFrames !== undefined) {
    if (!replaceFrames && prev?.cachedFrames && cachedFrames && prev.cachedFrames !== cachedFrames && prev.cachedFrames.size > 0) {
      // Never let a secondary/partial frame set silently wipe already-known cached frames.
      if (cachedFrames.size < prev.cachedFrames.size) {
        for (const idx of cachedFrames) prev.cachedFrames.add(idx);
        resolvedFrames = prev.cachedFrames;
      } else {
        resolvedFrames = cachedFrames;
      }
    } else {
      resolvedFrames = cachedFrames;
    }
  }
  const incomingTotal = total !== undefined ? Math.max(0, Math.floor(total)) : undefined;
  const safeTotal = incomingTotal === 0 && !replaceFrames && (prev?.total || 0) > 0
    ? prev.total
    : (incomingTotal !== undefined ? incomingTotal : Math.max(0, Math.floor(prev?.total ?? 0)));
  let rawDone = done !== undefined ? done : (prev?.done ?? 0);
  if (resolvedFrames && !replaceFrames && cachedFrames !== undefined && resolvedFrames.size > rawDone) {
    rawDone = resolvedFrames.size;
  }
  const safeDone = Math.max(0, safeTotal > 0 ? Math.min(safeTotal, Math.floor(rawDone)) : Math.floor(rawDone));
  const fraction = safeTotal > 0 ? safeDone / safeTotal : 0;
  const resolvedStatus = status || (safeTotal > 0 && safeDone >= safeTotal ? 'ready' : safeDone > 0 ? 'analyzing' : 'pending');
  const resolvedBakeState = bakeState || (resolvedStatus === 'ready' ? 'ready' : (prev?.bakeState === 'canceled' ? 'canceled' : (prev?.bakeState || 'idle')));
  const resolvedFps = fps || (typeof assetOrKey === 'object' && assetOrKey !== null ? matteFpsFor(assetOrKey) : (prev?.fps || MATTE_MAX_FPS));
  const { fpsActual, etaSec, baking } = computeBakeTelemetry(key, safeDone, safeTotal, resolvedBakeState, prev);
  const next = {
    status: resolvedStatus,
    done: safeDone,
    total: safeTotal,
    fraction,
    bakeState: resolvedBakeState,
    fps: resolvedFps,
    cachedFrames: resolvedFrames,
    fpsActual,
    etaSec,
    baking,
  };
  cutoutProgressByKey.set(key, next);
  const pctChanged = !prev || Math.round(prev.fraction * 100) !== Math.round(next.fraction * 100);
  const doneChanged = !prev || prev.done !== next.done || prev.total !== next.total;
  const stateChanged = !prev || prev.status !== next.status || prev.bakeState !== next.bakeState || prev.baking !== next.baking;
  if (stateChanged || pctChanged || (doneChanged && (next.done === next.total || next.done === 1))) {
    scheduleProgressEmit();
  }
  return next;
}

/** Read current cutout matte progress for an asset (or cache key). */
export function getCutoutProgress(assetOrKey) {
  if (!assetOrKey) return defaultCutoutProgress(MATTE_MAX_FPS);
  const direct = typeof assetOrKey === 'string' ? cutoutProgressByKey.get(assetOrKey) : null;
  if (direct) return direct;
  return cutoutProgressByKey.get(matteCacheKeyForAsset(assetOrKey))
    || defaultCutoutProgress(typeof assetOrKey === 'object' ? matteFpsFor(assetOrKey) : MATTE_MAX_FPS);
}

/**
 * Read exact cutout bake progress scoped to a single clip's visible source range
 * `[inPoint..outPoint]` at canonical `matteFps`.
 */
export function getCutoutClipProgress(clip, asset = null, fallbackFps = 30) {
  const prog = getCutoutProgress(asset || clip?.assetId || clip?.id);
  const range = clip ? clipMatteFrameRange(clip, asset, fallbackFps) : null;
  const fps = range?.fps || prog.fps || matteFpsFor(asset, fallbackFps);
  if (!range || !prog.cachedFrames) {
    return { ...prog, fps, startIdx: range?.startIdx ?? 0, endIdx: range?.endIdx ?? 0 };
  }
  const set = prog.cachedFrames;
  let done = 0;
  if (range.startIdx === 0 && prog.total > 0 && range.total >= prog.total) {
    done = Math.min(range.total, set.size);
  } else {
    for (let i = range.startIdx; i <= range.endIdx; i++) {
      if (set.has(i)) done++;
    }
  }
  const fraction = range.total > 0 ? done / range.total : 0;
  const status = done >= range.total ? 'ready' : done > 0 ? 'analyzing' : 'pending';
  const bakeState = status === 'ready' ? 'ready' : (prog.bakeState === 'ready' ? 'idle' : prog.bakeState);
  const baking = bakeState === 'baking' && status !== 'ready';
  const remaining = range.total > done ? range.total - done : 0;
  const fpsActual = baking ? (prog.fpsActual || 0) : 0;
  const etaSec = baking && fpsActual > 0 && remaining > 0
    ? Math.max(0, Math.round((remaining / fpsActual) * 10) / 10)
    : null;
  return {
    status,
    done,
    total: range.total,
    fraction,
    bakeState,
    fps,
    fpsActual,
    etaSec,
    baking,
    startIdx: range.startIdx,
    endIdx: range.endIdx,
  };
}

/** Subscribe to per-asset cutout matte progress updates; returns an unsubscribe function. */
export function onCutoutProgress(fn) {
  cutoutProgressListeners.add(fn);
  return () => cutoutProgressListeners.delete(fn);
}

/** Test/reset helper to clear global progress entries. */
export function clearCutoutProgress() {
  cutoutProgressByKey.clear();
  cutoutRateByKey.clear();
  scheduleProgressEmit();
}

export const clipNeedsPersonMatte = (clip) => Boolean(
  clip && (clip.cutout || (retouchAmounts(clip.retouch) && !faceParseAvailable()) || clipUsesBodyEffect(clip) || clip.colorTarget),
);

const personMatteMemo = new WeakMap(); // project -> { rev, fp, value }

/** Whether a project has any clip that needs the person matte (background removal, retouch, body effects, person or background color). */
export function usesPersonMatte(project) {
  if (!project || typeof project !== 'object') return false;
  const rev = projectRevision(project);
  const fp = faceParseAvailable();
  if (rev > 0) {
    const cached = personMatteMemo.get(project);
    if (cached && cached.rev === rev && cached.fp === fp) return cached.value;
    const value = allClipsDeep({ tracks: project?.tracks || [] }, { includeDisabled: false }).some(clipNeedsPersonMatte);
    personMatteMemo.set(project, { rev, fp, value });
    return value;
  }
  return allClipsDeep({ tracks: project?.tracks || [] }, { includeDisabled: false }).some(clipNeedsPersonMatte);
}

/** Whether a project needs any of the people models (person matte, face or pose landmarks, hair matte). */
export function usesCutout(project) {
  if (usesPersonMatte(project)) return true;
  const n = faceModelsIn(project);
  return n.face || n.hair || n.pose;
}

/** Load the models a project needs. Resolves to whether its people tools can render. { retry: true } tries failed ones again. */
export async function ensureCutout(project, opts) {
  const ok = await Promise.all([usesPersonMatte(project) ? ready(opts) : true, ensureFaceModels(project, opts)]);
  return ok.every(Boolean);
}

/** Call fn whenever a people model finishes loading or an async matte completes (to redraw). */
export function onCutoutReady(fn) {
  const a = onSegmenterChange((s) => {
    if (s === 'ready') fn();
  });
  const b = onFaceModelsReady(fn);
  matteReadyListeners.add(fn);
  return () => {
    a();
    b();
    matteReadyListeners.delete(fn);
  };
}

/**
 * Alpha-only byte-budgeted LRU cache storing compact neural alpha mattes
 * (keyed by assetId + frameIdx) and lazy per-clip stabilized/stroked views.
 * Video pixel canvases live solely in `FrameCache`.
 */
export class MatteCache {
  constructor({ maxBytes = MAX_CACHE_BYTES, diskCache = undefined, reportProgress = true } = {}) {
    this.fixedBudget = arguments.length > 0 && maxBytes !== MAX_CACHE_BYTES;
    this.maxBytes = maxBytes;
    this.maxAlphaBytes = Math.max(1, this.maxBytes);
    this._diskCacheOverride = diskCache;
    this._reportProgress = Boolean(reportProgress);
    this._diskWriteQueue = [];
    this._diskWriteWaiters = [];
    this._diskWriteInFlight = 0;
    this._diskWriting = false;
    this._diskReadInFlight = new Map(); // `${assetId}|${frameIdx}` -> Promise<alpha|null>
    this._diskSyncedAssets = new Set(); // cacheKey already queried via hasFrames()
    this._diskSyncCompletedAssets = new Set(); // cacheKey whose hasFrames() finished populating _knownFramesByKey
    this._knownFramesByKey = new Map(); // cacheKey -> Set<frameIdx>
    this._totalFramesByKey = new Map(); // cacheKey -> totalFrames
    this._fpsByKey = new Map(); // cacheKey -> matteFps
    this._assetDiskKey = new Map(); // assetId -> cacheKey
    this.playheadAssetId = null;
    this.playheadFrameIdx = -1;
    this.protectedRadius = 60;
    this.alphaBytes = 0;
    this.viewBytes = 0;
    this.alphas = new Map(); // assetFrameKey -> { key, assetId, frameIdx, frameKey, sec, w, h, modelAlpha, thumb, inferenceMs, byteLength }
    this._alphaIndex = new PlayheadIndex();
    this._recentAlphaByAsset = new Map(); // assetId -> bounded recent keys (max MAX_RECENT_COHERENT)
    this.entries = new Map(); // clipId -> per-clip state & lazy stabilized/stroked view cache
    this.input = null;
    this.inputCtx = null;
    this.inputW = 0;
    this.inputH = 0;
    this.lastInferenceMs = 0;
  }

  _diskCache() {
    if (this._diskCacheOverride !== undefined) return this._diskCacheOverride;
    return getDesktopMatteCache();
  }

  _diskKeyFor(assetOrId, assetId = null) {
    if (assetOrId && typeof assetOrId === 'object') {
      const k = matteCacheKeyForAsset(assetOrId);
      if (assetId) this._assetDiskKey.set(assetId, k);
      if (assetOrId.id) this._assetDiskKey.set(assetOrId.id, k);
      return k;
    }
    const id = assetId || assetOrId || 'default';
    return this._assetDiskKey.get(id) || matteCacheKeyForAsset(id);
  }

  _forgetCachedFrame(diskKey, frameIdx) {
    if (!diskKey) return;
    const set = this._knownFramesByKey.get(diskKey);
    if (!set || !set.delete(frameIdx)) return;
    if (!this._reportProgress) return;
    const total = this._totalFramesByKey.get(diskKey) || 0;
    const resolvedFps = this._fpsByKey.get(diskKey) || MATTE_MAX_FPS;
    setCutoutProgress(diskKey, { done: set.size, total, fps: resolvedFps, cachedFrames: set, replaceFrames: true });
  }

  _recordCachedFrame(diskKey, frameIdx, totalFrames = 0, fps = 0) {
    if (!diskKey || !Number.isInteger(frameIdx) || frameIdx < 0) return;
    let set = this._knownFramesByKey.get(diskKey);
    if (!set) {
      set = new Set();
      this._knownFramesByKey.set(diskKey, set);
    }
    set.add(frameIdx);
    if (totalFrames > 0) this._totalFramesByKey.set(diskKey, totalFrames);
    if (fps > 0) this._fpsByKey.set(diskKey, fps);
    if (!this._reportProgress) return;
    const total = this._totalFramesByKey.get(diskKey) || 0;
    const resolvedFps = this._fpsByKey.get(diskKey) || MATTE_MAX_FPS;
    setCutoutProgress(diskKey, { done: set.size, ...(total > 0 ? { total } : {}), fps: resolvedFps, cachedFrames: set });
  }

  _notifyDiskQueueWaiters(maxPending) {
    if (!this._diskWriteWaiters.length) return;
    const pending = this._diskWriteQueue.length;
    for (let i = this._diskWriteWaiters.length - 1; i >= 0; i--) {
      const w = this._diskWriteWaiters[i];
      const drained = w.maxPending === 0
        ? (pending === 0 && this._diskWriteInFlight === 0)
        : (pending <= w.maxPending || !this._diskWriting);
      if (drained) {
        this._diskWriteWaiters.splice(i, 1);
        w.resolve();
      }
    }
    void maxPending;
  }

  /** Wait until pending disk writes drain to `<= maxPending` so background baking never drops frames. */
  waitForDiskQueue(maxPending = 32) {
    const drained = maxPending === 0
      ? (this._diskWriteQueue.length === 0 && this._diskWriteInFlight === 0)
      : (this._diskWriteQueue.length <= maxPending);
    if (drained) return Promise.resolve();
    return new Promise((resolve) => {
      this._diskWriteWaiters.push({ maxPending, resolve });
    });
  }

  _enqueueDiskWrite(diskKey, frameIdx, bytes, width, height) {
    const dc = this._diskCache();
    if (!dc?.write || !diskKey || !bytes || width <= 0 || height <= 0) return;
    if (this._diskWriteQueue.length >= MAX_DISK_WRITE_QUEUE) {
      const dropped = this._diskWriteQueue.shift();
      if (dropped) {
        const set = this._knownFramesByKey.get(dropped.diskKey);
        if (set) set.delete(dropped.frameIdx);
      }
    }
    this._diskWriteQueue.push({ diskKey, frameIdx, bytes, width, height });
    this._pumpDiskWrites();
  }

  _pumpDiskWrites() {
    while (this._diskWriteInFlight < MAX_CONCURRENT_DISK_WRITES && this._diskWriteQueue.length > 0) {
      const curDc = this._diskCache();
      if (!curDc?.write) break;
      const job = this._diskWriteQueue.shift();
      this._diskWriteInFlight++;
      this._diskWriting = true;
      this._notifyDiskQueueWaiters();
      Promise.resolve(curDc.write(job.diskKey, job.frameIdx, job.bytes, job.width, job.height))
        .catch(() => false)
        .then((ok) => {
          if (ok === false || ok?.ok === false) this._forgetCachedFrame(job.diskKey, job.frameIdx);
        })
        .finally(() => {
          this._diskWriteInFlight = Math.max(0, this._diskWriteInFlight - 1);
          this._diskWriting = this._diskWriteInFlight > 0 || this._diskWriteQueue.length > 0;
          this._notifyDiskQueueWaiters();
          if (this._diskWriteQueue.length > 0) this._pumpDiskWrites();
        });
    }
  }

  /** Whether `(asset, frameIdx)` is already known to exist on disk. */
  hasDiskFrame(assetOrId, frameIdx) {
    const diskKey = this._diskKeyFor(assetOrId);
    return Boolean(this._knownFramesByKey.get(diskKey)?.has(frameIdx));
  }

  /** Whether `(asset, frameIdx)` is available in RAM or already cached on disk. */
  isFrameCached(assetOrId, frameIdx) {
    const assetId = typeof assetOrId === 'object' && assetOrId !== null ? (assetOrId.id || 'default') : (assetOrId || 'default');
    return this.alphas.has(this.assetFrameKey(assetId, frameIdx)) || this.hasDiskFrame(assetOrId, frameIdx);
  }

  /** Whether disk cache frame listing has been synced for this asset. */
  hasSyncedDisk(assetOrId) {
    return this._diskSyncedAssets.has(this._diskKeyFor(assetOrId));
  }

  /** Read-only reference to the known cached frame Set for an asset. */
  getCachedFrameSet(assetOrId) {
    return this._knownFramesByKey.get(this._diskKeyFor(assetOrId)) || null;
  }

  /** Lazily query disk cache for an asset's already-cached frame indices and update progress. */
  async syncDiskFrames(assetOrId, totalFrames = 0, fps = 0) {
    const dc = this._diskCache();
    const diskKey = this._diskKeyFor(assetOrId);
    const resolvedFps = fps || (typeof assetOrId === 'object' && assetOrId !== null ? matteFpsFor(assetOrId) : (this._fpsByKey.get(diskKey) || MATTE_MAX_FPS));
    if (totalFrames > 0) this._totalFramesByKey.set(diskKey, totalFrames);
    if (resolvedFps > 0) this._fpsByKey.set(diskKey, resolvedFps);
    if (!dc?.hasFrames || this._diskSyncedAssets.has(diskKey)) {
      const set = this._knownFramesByKey.get(diskKey);
      return set ? set.size : 0;
    }
    this._diskSyncedAssets.add(diskKey);
    try {
      const info = await dc.hasFrames(diskKey);
      let set = this._knownFramesByKey.get(diskKey);
      if (!set) {
        set = new Set();
        this._knownFramesByKey.set(diskKey, set);
      }
      if (Array.isArray(info?.frames)) {
        for (const idx of info.frames) {
          if (Number.isInteger(idx) && idx >= 0) set.add(idx);
        }
      }
      this._diskSyncCompletedAssets.add(diskKey);
      if (this._reportProgress) {
        const total = this._totalFramesByKey.get(diskKey) || 0;
        setCutoutProgress(diskKey, { done: set.size, total, fps: resolvedFps, cachedFrames: set });
      }
      return set.size;
    } catch {
      // Allow retry if disk query failed transiently.
      this._diskSyncedAssets.delete(diskKey);
      this._diskSyncCompletedAssets.delete(diskKey);
    }
    return 0;
  }

  /**
   * Prefetch or load a single canonical matte frame from disk into RAM cache.
   * Deduplicates concurrent reads and returns null cleanly on disk miss.
   */
  loadFromDisk(assetOrId, frameIdx, { assetId = null, sec = 0, frameKey = null } = {}) {
    const aid = assetId || (typeof assetOrId === 'object' && assetOrId !== null ? (assetOrId.id || 'default') : (assetOrId || 'default'));
    const afKey = this.assetFrameKey(aid, frameIdx);
    const existing = this.alphas.get(afKey);
    if (existing) {
      this._touchAlpha(existing);
      return Promise.resolve(existing);
    }
    const inflight = this._diskReadInFlight.get(afKey);
    if (inflight) return inflight;
    const diskKey = this._diskKeyFor(assetOrId, aid);
    const promise = this._tryReadDiskAlpha(diskKey, aid, frameIdx, frameKey || afKey, sec)
      .finally(() => {
        if (this._diskReadInFlight.get(afKey) === promise) this._diskReadInFlight.delete(afKey);
      });
    this._diskReadInFlight.set(afKey, promise);
    return promise;
  }

  async _tryReadDiskAlpha(diskKey, assetId, frameIdx, frameKey, sec) {
    const dc = this._diskCache();
    if (!dc?.read || !diskKey) return null;
    try {
      const hit = await dc.read(diskKey, frameIdx);
      if (!hit?.bytes || !hit.width || !hit.height) {
        this._forgetCachedFrame(diskKey, frameIdx);
        return null;
      }
      const expected = hit.width * hit.height;
      const modelAlpha = new Uint8Array(expected);
      const src = hit.bytes instanceof Uint8Array ? hit.bytes : new Uint8Array(hit.bytes);
      if (src.byteLength < expected) {
        this._forgetCachedFrame(diskKey, frameIdx);
        return null;
      }
      modelAlpha.set(src.subarray(0, expected));
      const al = {
        key: this.assetFrameKey(assetId, frameIdx),
        assetId,
        frameIdx,
        frameKey: frameKey || `${assetId}|${frameIdx}`,
        sec,
        w: hit.width,
        h: hit.height,
        modelAlpha,
        thumb: null,
        fromDisk: true,
        version: ++nextPacketVersion,
        inferenceMs: 0,
        byteLength: 0,
      };
      this._storeAlpha(al);
      this._recordCachedFrame(diskKey, frameIdx);
      return al;
    } catch {
      this._forgetCachedFrame(diskKey, frameIdx);
      return null;
    }
  }

  /** Dynamically adjust cache limits for current host RAM. */
  configureBudget(opts = {}) {
    if (this.fixedBudget) return;
    const { maxBytes } = computeDynamicBudget(opts);
    this.maxBytes = maxBytes;
    this.maxAlphaBytes = Math.max(1, this.maxBytes);
    this._enforceBudget();
  }

  /** Inform eviction of the current playhead so near-playhead mattes are never evicted by background pre-analysis. */
  setPlayhead(assetId, frameIdx) {
    this.playheadAssetId = assetId || null;
    this.playheadFrameIdx = Number.isFinite(frameIdx) ? frameIdx : -1;
  }

  get totalBytes() {
    return this.alphaBytes + this.viewBytes;
  }

  assetFrameKey(assetId, frameIdx) {
    return `${assetId || 'default'}|${frameIdx}`;
  }

  /** Backward-compatible key helper. */
  packetKey(_clipId, assetId, frameIdx) {
    return this.assetFrameKey(assetId, frameIdx);
  }

  _entry(clipId) {
    let e = this.entries.get(clipId);
    if (!e) {
      e = {
        id: clipId,
        lastUsed: Date.now(),
        lastSec: -Infinity,
        lastW: 0,
        lastH: 0,
        lastThumb: null,
        lastAssetId: null,
        lastFrameIdx: null,
        lastCoherentByAsset: new Map(), // assetId -> assetFrameKey
        views: new Map(), // assetFrameKey -> { key, smooth, strokesRef, smoothed, stroked, bytes, version, prevSmoothedRef, byteLength }
        ov: null,
        ovFor: null,
        ovBytes: 0,
        session: createMatteSession(),
        inFlight: null,
        pending: null,
      };
      this.entries.set(clipId, e);
    }
    return e;
  }

  _input(w, h) {
    if (!this.input) {
      this.input = makeCanvas(w, h);
      this.inputCtx = this.input.getContext('2d', { willReadFrequently: true });
    } else if (this.inputW !== w || this.inputH !== h) {
      this.input.width = w;
      this.input.height = h;
    }
    this.inputW = w;
    this.inputH = h;
    return this.inputCtx;
  }

  _recordRecentAlpha(assetId, key) {
    const aid = assetId || 'default';
    let list = this._recentAlphaByAsset.get(aid);
    if (!list) {
      list = [];
      this._recentAlphaByAsset.set(aid, list);
    }
    const existing = list.indexOf(key);
    if (existing >= 0) list.splice(existing, 1);
    list.push(key);
    if (list.length > MAX_RECENT_COHERENT) list.shift();
  }

  _touchAlpha(entry) {
    if (!entry || !this.alphas.has(entry.key)) return;
    this.alphas.delete(entry.key);
    this.alphas.set(entry.key, entry);
    this._alphaIndex.touch(entry.key, entry.assetId);
    this._recordRecentAlpha(entry.assetId, entry.key);
  }

  _deleteView(e, key) {
    const v = e.views.get(key);
    if (!v) return;
    e.views.delete(key);
    this.viewBytes = Math.max(0, this.viewBytes - (v.byteLength || 0));
    v.smoothed = null;
    v.stroked = null;
    v.bytes = null;
    v.prevSmoothedRef = null;
  }

  _deleteAlphaKey(key) {
    const al = this.alphas.get(key);
    if (!al) return;
    this.alphas.delete(key);
    this._alphaIndex.delete(key, al.assetId);
    this.alphaBytes = Math.max(0, this.alphaBytes - (al.byteLength || 0));
    for (const e of this.entries.values()) {
      this._deleteView(e, key);
      if (e.lastCoherentByAsset.get(al.assetId) === key) e.lastCoherentByAsset.delete(al.assetId);
    }
    al.modelAlpha = null;
    al.thumb = null;
    al.byteLength = 0;
  }

  _pickEvictAlphaKey(keepKey = null) {
    return this._alphaIndex.pickEvictKey({
      keepKey,
      playheadId: this.playheadAssetId,
      playheadFrameIdx: this.playheadFrameIdx,
      protectedRadius: this.protectedRadius,
    });
  }

  _enforceBudget(keepKey = null) {
    const alphaHigh = this.maxAlphaBytes;
    const totalHigh = this.maxBytes;
    if (this.alphaBytes <= alphaHigh && this.totalBytes <= totalHigh) return;
    // First bring cache strictly within 100% budget.
    while ((this.alphaBytes > alphaHigh || this.totalBytes > totalHigh) && this.alphas.size > 1) {
      const evictKey = this._pickEvictAlphaKey(keepKey);
      if (!evictKey) break;
      this._deleteAlphaKey(evictKey);
    }
    // Evict down to an 85% low-watermark when entries are small relative to budget
    // to keep headroom clean and prevent 99.9% <-> 100% thrashing.
    const alphaLow = Math.floor(alphaHigh * 0.85);
    const totalLow = Math.floor(totalHigh * 0.85);
    const avgEntry = this.alphas.size ? this.alphaBytes / this.alphas.size : 0;
    const useLowWatermark = avgEntry > 0 && avgEntry <= totalHigh * 0.1;
    const targetAlpha = useLowWatermark ? alphaLow : alphaHigh;
    const targetTotal = useLowWatermark ? totalLow : totalHigh;
    while ((this.alphaBytes > targetAlpha || this.totalBytes > targetTotal) && this.alphas.size > 1) {
      const evictKey = this._pickEvictAlphaKey(keepKey);
      if (!evictKey) break;
      this._deleteAlphaKey(evictKey);
    }
    // If clip view buffers still overflow, prune oldest frame views across clips.
    while (this.totalBytes > targetTotal) {
      let pruned = false;
      for (const e of this.entries.values()) {
        for (const k of e.views.keys()) {
          if (k === keepKey) continue;
          this._deleteView(e, k);
          pruned = true;
          break;
        }
        if (this.totalBytes <= targetTotal) break;
      }
      if (!pruned) break;
    }
  }

  _storeAlpha(al) {
    if (this.alphas.has(al.key)) this._deleteAlphaKey(al.key);
    al.byteLength = (al.modelAlpha?.byteLength || 0) + (al.thumb?.byteLength || 0);
    this.alphas.set(al.key, al);
    this._alphaIndex.add(al.key, al.assetId, al.frameIdx);
    this._recordRecentAlpha(al.assetId, al.key);
    this.alphaBytes += al.byteLength;
    this._enforceBudget(al.key);
  }

  _disposeEntry(id, e) {
    e.session.dispose();
    for (const k of Array.from(e.views.keys())) this._deleteView(e, k);
    e.lastCoherentByAsset.clear();
    if (e.ovBytes) {
      this.viewBytes = Math.max(0, this.viewBytes - e.ovBytes);
      e.ovBytes = 0;
    }
    e.ov = null;
    e.ovFor = null;
    this.entries.delete(id);
  }

  /** Sweep idle clip entries (keeps compact asset alphas intact for reuse). */
  sweep(maxAgeMs = 30000) {
    const cutoff = Date.now() - maxAgeMs;
    for (const [id, e] of this.entries) {
      if (!e.inFlight && e.lastUsed < cutoff) this._disposeEntry(id, e);
    }
  }

  /**
   * Prune clip views for removed / cutout-disabled clips and prune assets no longer
   * referenced by the active project (media delete, relink/replace, project switch).
   */
  reconcile(project, { proxySuffix = '~proxy' } = {}) {
    if (!project) return;
    const liveClips = new Set();
    const collect = (proj) => {
      for (const c of allClipsDeep({ tracks: proj?.tracks || [] }, { includeDisabled: false })) {
        if (clipNeedsPersonMatte(c)) liveClips.add(c.id);
      }
    };
    collect(project);
    for (const tl of project.timelines || []) collect(tl);

    for (const [clipId, e] of Array.from(this.entries.entries())) {
      if (!e.inFlight && !liveClips.has(clipId)) this._disposeEntry(clipId, e);
    }

    const assets = project.assets || {};
    const validAssetIds = new Set();
    for (const id of Object.keys(assets)) {
      validAssetIds.add(id);
      validAssetIds.add(id + proxySuffix);
    }
    if (project.assets && typeof project.assets === 'object') {
      for (const al of Array.from(this.alphas.values())) {
        if (al.assetId !== 'default' && !al.assetId.startsWith('vid:') && !validAssetIds.has(al.assetId)) {
          this._deleteAlphaKey(al.key);
        }
      }
    }
  }

  _isSyntheticKey(assetId) {
    return !assetId || assetId === 'default';
  }

  /** Forget cached mattes for an asset when its media file or proxy changes. */
  invalidateAsset(assetId) {
    if (!assetId) return;
    this._recentAlphaByAsset.delete(assetId);
    const diskKey = this._assetDiskKey.get(assetId);
    if (diskKey) {
      this._diskSyncedAssets.delete(diskKey);
      this._diskSyncCompletedAssets.delete(diskKey);
      this._knownFramesByKey.delete(diskKey);
      this._totalFramesByKey.delete(diskKey);
      this._fpsByKey.delete(diskKey);
      this._assetDiskKey.delete(assetId);
    }
    const keys = this._alphaIndex.keysForSource(assetId);
    if (!keys) return;
    for (const k of Array.from(keys)) this._deleteAlphaKey(k);
  }

  _captureRgba(src, info) {
    const srcW = info?.width || src?.videoWidth || src?.naturalWidth || src?.width || 640;
    const srcH = info?.height || src?.videoHeight || src?.naturalHeight || src?.height || 360;
    const { width, height, downsampleRatio } = computeMatteDims(srcW, srcH);
    const ctx = this._input(width, height);
    if (!drawUpright(ctx, src, width, height)) return null;
    const rgba = ctx.getImageData(0, 0, width, height).data;
    return { rgba, width, height, downsampleRatio };
  }

  _resolveRequest(layer, info) {
    const { sec, key: frameKey } = frameOf(layer, info);
    const frameIdx = matteFrameIdx(layer.asset, sec, info?.fps || 30);
    const assetId = layer.asset?.id || info?.assetId || info?.key || layer.clip.id || 'default';
    const e = this._entry(layer.clip.id);
    e.lastUsed = Date.now();
    return {
      e,
      clipId: layer.clip.id,
      assetId,
      frameKey,
      key: this.assetFrameKey(assetId, frameIdx),
      frameIdx,
      sec,
      strokes: (layer.cutout || layer.clip?.cutout)?.strokes || null,
      smooth: (layer.cutout || layer.clip?.cutout)?.smooth ?? CUTOUT_DEFAULT.smooth,
    };
  }

  _resolveClipBytes(e, al, smooth, strokes, aw, ah, { scrubPreview = false } = {}) {
    const len = al.w * al.h;
    if (scrubPreview && !strokes?.length) {
      return { bytes: al.modelAlpha, version: al.version };
    }
    const prevKey = (!scrubPreview && al.frameIdx > 0) ? this.assetFrameKey(al.assetId, al.frameIdx - 1) : null;
    const prevAl = prevKey ? this.alphas.get(prevKey) : null;
    const canSmooth = !scrubPreview
      && smooth > 0
      && prevAl
      && prevAl.w === al.w
      && prevAl.h === al.h
      && ((prevAl.fromDisk && al.fromDisk) || !isShotCut(prevAl.thumb, al.thumb));
    const prevView = canSmooth ? e.views.get(prevKey) : null;
    const prevBytes = canSmooth ? (prevView?.smoothed || prevAl.modelAlpha) : null;

    let v = e.views.get(al.key);
    const needsSmoothed = Boolean(canSmooth && prevBytes);
    const needsStroked = Boolean(strokes?.length);

    if (!needsSmoothed && !needsStroked) {
      if (v && !scrubPreview) this._deleteView(e, al.key);
      return { bytes: al.modelAlpha, version: al.version };
    }

    const sameSmooth = v
      && v.smooth === smooth
      && v.prevSmoothedRef === prevBytes
      && (needsSmoothed ? Boolean(v.smoothed) : !v.smoothed);
    const sameStrokes = v && v.strokesRef === strokes && (needsStroked ? Boolean(v.stroked) : !v.stroked);

    if (sameSmooth && sameStrokes && v.bytes) {
      return { bytes: v.bytes, version: v.version };
    }

    if (!v) {
      v = { key: al.key, smooth: -1, strokesRef: null, smoothed: null, stroked: null, bytes: null, version: 0, prevSmoothedRef: null, byteLength: 0 };
      e.views.set(al.key, v);
    }

    const oldLen = v.byteLength || 0;
    let baseBytes = al.modelAlpha;

    if (needsSmoothed) {
      if (!sameSmooth) {
        if (!v.smoothed || v.smoothed.length !== len) v.smoothed = new Uint8Array(len);
        v.smoothed.set(al.modelAlpha);
        stabilizeBytes(v.smoothed, prevBytes, smooth, al.w, al.h);
        v.smooth = smooth;
        v.prevSmoothedRef = prevBytes;
      }
      baseBytes = v.smoothed;
    } else {
      v.smoothed = null;
      v.smooth = smooth;
      v.prevSmoothedRef = null;
    }

    if (needsStroked) {
      if (e.ovFor !== strokes || e.ov?.length !== len) {
        const oldOv = e.ovBytes || 0;
        e.ov = strokeOverride(strokes, al.w, al.h, aw / (ah || 1));
        e.ovFor = strokes;
        e.ovBytes = e.ov?.byteLength || 0;
        this.viewBytes = Math.max(0, this.viewBytes + (e.ovBytes - oldOv));
      }
      const ov = e.ov;
      const dst = v.stroked && v.stroked.length === len ? v.stroked : (v.stroked = new Uint8Array(len));
      dst.set(baseBytes);
      // ov is top-down while modelAlpha is stored bottom-up for WebGL (_rawUpload).
      for (let y = 0; y < al.h; y++) {
        const srcRow = y * al.w;
        const dstRow = (al.h - 1 - y) * al.w;
        for (let x = 0; x < al.w; x++) {
          const o = ov[srcRow + x];
          const di = dstRow + x;
          if (o > 0) dst[di] += Math.round((255 - dst[di]) * o);
          else if (o < 0) dst[di] = Math.round(dst[di] * (1 + o));
        }
      }
      v.bytes = dst;
    } else {
      v.stroked = null;
      v.bytes = baseBytes;
    }

    v.strokesRef = strokes;
    v.version = ++nextPacketVersion;
    v.byteLength = (v.smoothed?.byteLength || 0) + (v.stroked?.byteLength || 0);
    this.viewBytes += (v.byteLength - oldLen);
    // Keep clip view buffers bounded to recent active window (prevents unbounded growth on 30-min clips).
    e.views.delete(al.key);
    e.views.set(al.key, v);
    while (e.views.size > 32) {
      const oldestViewKey = e.views.keys().next().value;
      if (oldestViewKey === al.key) break;
      this._deleteView(e, oldestViewKey);
    }
    this._enforceBudget(al.key);
    return { bytes: v.bytes, version: v.version };
  }

  _buildPacket(e, layer, al, info) {
    const cutCfg = layer?.cutout || layer?.clip?.cutout;
    const smooth = cutCfg?.smooth ?? CUTOUT_DEFAULT.smooth;
    const strokes = cutCfg?.strokes || null;
    const aw = info?.width || info?.sourceCanvas?.width || al.w || 1;
    const ah = info?.height || info?.sourceCanvas?.height || al.h || 1;
    const scrubPreview = Boolean(info?.scrubPreview);
    const { bytes, version } = this._resolveClipBytes(e, al, smooth, strokes, aw, ah, { scrubPreview });
    return {
      key: al.key,
      clipId: layer?.clip?.id || e.id,
      assetId: al.assetId,
      frameIdx: al.frameIdx,
      frameKey: al.frameKey,
      sec: typeof info?.sec === 'number' ? info.sec : al.sec,
      w: al.w,
      h: al.h,
      sourceCanvas: info?.sourceCanvas || null,
      rawAlpha: al.modelAlpha,
      bytes,
      version,
      inferenceMs: al.inferenceMs,
    };
  }

  /** Whether compact raw neural alpha for `(assetId, frameIdx)` is already cached (0 ms ONNX). */
  hasAlpha(assetId, frameIdx) {
    return this.alphas.has(this.assetFrameKey(assetId, frameIdx));
  }

  /**
   * Look up an exact compact alpha packet for (clipId, assetId, frameIdx) paired with an
   * external FrameCache sourceCanvas (zero duplicate video frame copies in MatteCache).
   */
  getAlphaPacket(clipId, assetId, frameIdx, layer = null, info = null) {
    const key = this.assetFrameKey(assetId, frameIdx);
    const al = this.alphas.get(key);
    if (!al) return null;
    const e = this._entry(clipId);
    e.lastUsed = Date.now();
    this._touchAlpha(al);
    const aid = assetId || 'default';
    e.lastCoherentByAsset.set(aid, key);
    return this._buildPacket(e, layer, al, info);
  }

  /**
   * Return the most recent coherent matched (FrameCache canvas + cached alpha) packet
   * so brief scrub misses hold a valid frame+matte pair without blanking or ghosting.
   */
  getCoherentAlphaPacket(clipId, assetId, resolveFrameCanvas, layer = null, info = null) {
    const e = this.entries.get(clipId);
    const aid = assetId || 'default';
    const tryKey = (k) => {
      if (!k) return null;
      const al = this.alphas.get(k);
      if (!al || al.assetId !== aid) return null;
      const fc = resolveFrameCanvas?.(aid, al.frameIdx, al.sec);
      if (!fc?.canvas) return null;
      if (e) e.lastCoherentByAsset.set(aid, k);
      const pkt = this._buildPacket(e || this._entry(clipId), layer, al, {
        ...info,
        sourceCanvas: fc.canvas,
        sec: fc.sec,
      });
      pkt._fcVersion = fc.version;
      return pkt;
    };
    const direct = tryKey(e?.lastCoherentByAsset.get(aid));
    if (direct) return direct;
    const tail = this._alphaIndex.tailKey(aid);
    if (tail) {
      const tailHit = tryKey(tail);
      if (tailHit) return tailHit;
    }
    const recent = this._recentAlphaByAsset.get(aid);
    if (recent?.length) {
      for (let i = recent.length - 1; i >= 0; i--) {
        const hit = tryKey(recent[i]);
        if (hit) return hit;
      }
    }
    return null;
  }

  /**
   * Run ONNX matte inference from an immutable canvas snapshot.
   * Only compact alpha is retained; transient owned canvases are released immediately.
   */
  async inferFromCanvas(
    layer,
    { assetId = 'default', sourceCanvas, ownsSourceCanvas = true, sec, frameIdx, frameKey, width, height, priority = 'normal', seq = 0 },
  ) {
    const releaseInput = () => {
      if (ownsSourceCanvas && sourceCanvas) {
        sourceCanvas.width = 0;
        sourceCanvas.height = 0;
      }
    };
    if (segmenterState() !== 'ready') {
      const ok = await ready();
      if (!ok) {
        releaseInput();
        return null;
      }
    }
    if (!sourceCanvas) return null;
    const e = this._entry(layer.clip.id);
    if (e.session.disposed) {
      releaseInput();
      return null;
    }
    e.lastUsed = Date.now();
    const key = this.assetFrameKey(assetId, frameIdx);
    const existingAlpha = this.alphas.get(key);
    if (existingAlpha) {
      this._touchAlpha(existingAlpha);
      releaseInput();
      return this._buildPacket(e, layer, existingAlpha, { width, height, sec });
    }
    const diskKey = this._diskKeyFor(layer?.asset || assetId, assetId);
    const matteFps = matteFpsFor(layer?.asset);
    const totalFrames = layer?.asset?.duration
      ? matteFrameCount(layer.asset, layer.asset.duration, matteFps)
      : 0;
    if (totalFrames > 0) this._totalFramesByKey.set(diskKey, totalFrames);
    this._fpsByKey.set(diskKey, matteFps);
    if (!this._diskSyncedAssets.has(diskKey) && this._diskCache()?.hasFrames) {
      void this.syncDiskFrames(layer?.asset || assetId, totalFrames, matteFps);
    }
    // Skip doomed ENOENT disk reads only after syncDiskFrames() has completed and frame is absent.
    const shouldCheckDisk = !this._diskSyncCompletedAssets.has(diskKey) || Boolean(this._knownFramesByKey.get(diskKey)?.has(frameIdx));
    if (shouldCheckDisk) {
      const diskHit = await this.loadFromDisk(layer?.asset || assetId, frameIdx, { assetId, sec, frameKey: frameKey || `${assetId}|${frameIdx}` });
      if (diskHit) {
        releaseInput();
        return this._buildPacket(e, layer, diskHit, { width, height, sec });
      }
    }
    const cap = this._captureRgba(sourceCanvas, { width, height });
    if (!cap || e.session.disposed) {
      releaseInput();
      return null;
    }
    return this._runEntry(e, {
      ...cap,
      clipId: layer.clip.id,
      assetId,
      diskKey,
      totalFrames,
      matteFps,
      frameIdx,
      frameKey: frameKey || `${assetId}|${frameIdx}`,
      sec,
      releaseInputCanvas: ownsSourceCanvas ? sourceCanvas : null,
      srcW: width || sourceCanvas.width || cap.width,
      srcH: height || sourceCanvas.height || cap.height,
      priority,
      seq,
      layer,
    });
  }

  async _runEntry(e, job) {
    const cap = job.rgba ? job : this._captureRgba(job.info?.source, job.info);
    if (!cap || e.session.disposed) {
      if (job.releaseInputCanvas) {
        job.releaseInputCanvas.width = 0;
        job.releaseInputCanvas.height = 0;
      }
      return null;
    }
    const { rgba, width, height, downsampleRatio } = cap;
    const { assetId = 'default', frameKey, frameIdx, sec, priority = 'normal', seq = 0 } = job;
    const thumb = sampleThumb(rgba, width, height);
    const cutDetected = isShotCut(e.lastThumb, thumb);
    const seqFrame = Number.isInteger(frameIdx) && Number.isInteger(e.lastFrameIdx)
      ? (frameIdx === e.lastFrameIdx + 1 || frameIdx === e.lastFrameIdx)
      : (sec >= e.lastSec && (sec - e.lastSec) <= MAX_FRAME_STEP);
    const contiguous = !cutDetected && e.lastAssetId === assetId && e.lastW === width && e.lastH === height && seqFrame;
    if (!contiguous) e.session.reset();

    const m = await segmentFrame(rgba, width, height, e.session, {
      downsampleRatio,
      frameIdx,
      reset: !contiguous,
      priority,
      seq,
    });
    if (job.releaseInputCanvas) {
      job.releaseInputCanvas.width = 0;
      job.releaseInputCanvas.height = 0;
    }
    if (!m || e.session.disposed) return null;
    e.lastThumb = thumb;

    const rawLen = m.width * m.height;
    let modelAlpha = null;
    if (m.bytes) {
      // Copy out of the singleton IPC scratch buffer before caching or post-processing.
      modelAlpha = new Uint8Array(m.bytes.subarray(0, rawLen));
    } else if (m.data) {
      modelAlpha = new Uint8Array(rawLen);
      quantizeMatte(m.data, modelAlpha, null, m.width, m.height);
    }
    if (!modelAlpha) return null;

    // Light cleanup removes any rare detached island without distorting native-aspect edges.
    cleanupLargestCC(modelAlpha, m.width, m.height, { thresh: 0.35, dilateRadius: 3 });

    e.lastSec = sec;
    e.lastFrameIdx = Number.isInteger(frameIdx) ? frameIdx : null;
    e.lastW = m.width;
    e.lastH = m.height;
    e.lastAssetId = assetId;
    this.lastInferenceMs = m.inferenceMs;

    const al = {
      key: this.assetFrameKey(assetId, frameIdx),
      assetId,
      frameIdx,
      frameKey,
      sec,
      w: m.width,
      h: m.height,
      modelAlpha,
      thumb,
      version: ++nextPacketVersion,
      inferenceMs: m.inferenceMs,
      byteLength: 0,
    };
    this._storeAlpha(al);
    const diskKey = job.diskKey || this._diskKeyFor(job.layer?.asset || assetId, assetId);
    this._recordCachedFrame(diskKey, frameIdx, job.totalFrames || 0, job.matteFps || 0);
    this._enqueueDiskWrite(diskKey, frameIdx, modelAlpha, al.w, al.h);
    return this._buildPacket(e, job.layer || null, al, job.info || { width: job.srcW, height: job.srcH });
  }

  _schedule(e, job) {
    if (e.inFlight) {
      e.pending = job;
      return;
    }
    const runLoop = async (firstJob) => {
      await Promise.resolve();
      let cur = firstJob;
      while (cur) {
        try {
          await this._runEntry(e, cur);
          notifyMatteReady();
        } catch (err) {
          console.error(err);
        }
        cur = e.pending;
        e.pending = null;
      }
      e.inFlight = null;
    };
    e.inFlight = runLoop(job);
  }

  /**
   * Frame-exact matte lookup for non-streamed callers (images / export / tests).
   * Returns exact packet when cached, or schedules async inference and returns null
   * (never returns a stale matte from another frame).
   */
  get(layer, info) {
    if (info?._cutoutPacket) {
      const pkt = info._cutoutPacket;
      const e = this._entry(layer.clip.id);
      const al = this.alphas.get(pkt.key);
      if (al) {
        this._touchAlpha(al);
        return this._buildPacket(e, layer, al, {
          ...info,
          sourceCanvas: pkt.sourceCanvas ?? info.sourceCanvas ?? info.source,
          sec: pkt.sec ?? info.mediaTime,
        });
      }
      return pkt;
    }
    if (segmenterState() !== 'ready') {
      ready();
      return null;
    }
    const { e, clipId, assetId, frameKey, key, frameIdx, sec } = this._resolveRequest(layer, info);
    const al = this.alphas.get(key);
    if (al && al.frameKey === frameKey) {
      e.pending = null;
      this._touchAlpha(al);
      return this._buildPacket(e, layer, al, info);
    }
    this._schedule(e, { clipId, assetId, info, frameKey, frameIdx, sec, layer });
    return null;
  }

  /** Frame-exact async matte preparation for export and still renders. */
  async prepare(layer, info) {
    if (segmenterState() !== 'ready') {
      const ok = await ready();
      if (!ok) return null;
    }
    const { e, clipId, assetId, frameKey, key, frameIdx, sec } = this._resolveRequest(layer, info);
    if (e.inFlight) await e.inFlight;
    const al = this.alphas.get(key);
    const isVideoAsset = layer?.clip?.type === 'video' && Boolean(layer?.asset?.id);
    if (al && (isVideoAsset || al.frameKey === frameKey)) {
      this._touchAlpha(al);
      return this._buildPacket(e, layer, al, info);
    }
    const diskKey = this._diskKeyFor(layer?.asset || assetId, assetId);
    const matteFps = matteFpsFor(layer?.asset, info?.fps || 30);
    const totalFrames = layer?.asset?.duration
      ? matteFrameCount(layer.asset, layer.asset.duration, matteFps)
      : 0;
    if (!al) {
      const shouldCheckDisk = !this._diskSyncCompletedAssets.has(diskKey) || Boolean(this._knownFramesByKey.get(diskKey)?.has(frameIdx));
      if (shouldCheckDisk) {
        const diskHit = await this.loadFromDisk(layer?.asset || assetId, frameIdx, { assetId, sec, frameKey });
        if (diskHit) {
          return this._buildPacket(e, layer, diskHit, info);
        }
      }
    }
    const cap = this._captureRgba(info.source, info);
    if (!cap) return null;
    return this._runEntry(e, { ...cap, clipId, assetId, diskKey, totalFrames, matteFps, info, frameKey, frameIdx, sec, layer });
  }

  dispose() {
    for (const [id, e] of Array.from(this.entries.entries())) this._disposeEntry(id, e);
    for (const key of Array.from(this.alphas.keys())) this._deleteAlphaKey(key);
    this._alphaIndex.clear();
    this._recentAlphaByAsset.clear();
    this._diskWriteQueue.length = 0;
    while (this._diskWriteWaiters.length) this._diskWriteWaiters.shift().resolve();
    this._diskReadInFlight.clear();
    this._diskSyncedAssets.clear();
    this._diskSyncCompletedAssets.clear();
    this._knownFramesByKey.clear();
    this._totalFramesByKey.clear();
    this._fpsByKey.clear();
    this._assetDiskKey.clear();
    this.alphaBytes = 0;
    this.viewBytes = 0;
  }
}

/** Precompute exact mattes for all active layers (including transitions) before an export render pass. */
export async function prepareCutoutFrames(comp, layers, resolve) {
  if (!comp || comp.personMatte || !Array.isArray(layers)) return;
  for (const layer of layers) {
    if (!layer) continue;
    if (layer.kind === 'transition') {
      await prepareCutoutFrames(comp, [layer.from, layer.to], resolve);
      continue;
    }
    if (layer.kind !== 'media' || !clipNeedsPersonMatte(layer.clip)) continue;
    const info = resolve(layer);
    if (!info?.source) continue;
    // Secondary export MatteCache must never overwrite editor cutout progress.
    await comp.caches.get('matte', () => new MatteCache({ reportProgress: false })).prepare(layer, info);
  }
}

/**
 * Bind the person matte of a layer on MATTE_UNIT. Returns the texture
 * entry, null while the model loads (it starts loading), or undefined when
 * it cannot be had. comp.personMatte(layer, info), when set, supplies the
 * matte instead (look previews use a drawn one).
 */
export function bindPersonMatte(comp, layer, info) {
  const gl = comp.gl;
  if (comp.personMatte) {
    const e = comp.personMatte(layer, info);
    if (!e) return segmenterState() === 'failed' ? undefined : null;
    gl.activeTexture(gl.TEXTURE0 + MATTE_UNIT);
    const t = comp._texture({ key: `matte:${layer.clip.id}`, source: e.canvas, width: e.canvas.width, height: e.canvas.height, version: e.version });
    gl.activeTexture(gl.TEXTURE0);
    return t ? { ...t, mw: e.canvas.width, mh: e.canvas.height } : undefined;
  }
  const e = comp.caches.get('matte', () => new MatteCache()).get(layer, info);
  if (!e) return segmenterState() === 'failed' ? undefined : null;
  const t = rawTexture(comp, MATTE_UNIT, `matte:${layer.clip.id}`, e.version, e.w, e.h, gl.ALPHA, gl.ALPHA, gl.UNSIGNED_BYTE, e.bytes, gl.LINEAR);
  return t ? { ...t, mw: e.w, mh: e.h, hasFgr: false } : undefined;
}

/** Set the matte, cutout and retouch uniforms of the layer program for a layer drawn from `info`. */
export function bindLayerMatte(comp, p, layer, info) {
  let on = 0;
  let hasFgr = 0;
  let tx = 0;
  let ty = 0;
  const media = layer.kind === 'media' && layer.clip && info?.source;
  const cut = Boolean(media && layer.cutout);
  const touch = media ? retouchAmounts(layer.retouch) : null;
  const target = media ? COLOR_TARGETS[layer.colorTarget] || 0 : 0;
  const needMatte = Boolean(cut || target || (touch && !faceParseAvailable()));
  if (needMatte && !info?._holdUnmattedToggle) {
    const t = bindPersonMatte(comp, layer, info);
    if (t) {
      on = 1;
      hasFgr = t.hasFgr ? 1 : 0;
      tx = 1 / Math.max(1, t.mw);
      ty = 1 / Math.max(1, t.mh);
      const cutCfg = layer.cutout || layer.clip?.cutout;
      const [lo, hi] = matteWindow(cutCfg);
      comp._set(p, 'u_matteWin', lo, hi);
      comp._set(p, 'u_edgePos', Math.max(-1, Math.min(1, (cutCfg?.shrink || 0) / 50)));
    } else if (t === null) {
      // Waiting on paired frame/model: keep un-matted background hidden.
      on = 2;
    }
  }
  if (!on || on === 2) comp._set(p, 'u_edgePos', 0);
  comp._seti(p, 'u_matteTex', MATTE_UNIT);
  comp._seti(p, 'u_matteOn', on);
  comp._seti(p, 'u_matteHasFgr', hasFgr);
  comp._set(p, 'u_matteStep', tx, ty);
  comp._seti(p, 'u_cutOn', cut && !info?._holdUnmattedToggle ? 1 : 0);
  comp._seti(p, 'u_retouchOn', touch ? 1 : 0);
  if (touch) comp._set(p, 'u_retouch', touch);
  comp._seti(p, 'u_colorTarget', target);
  comp._seti(p, 'u_maskColor', media && layer.maskUse === 'color' && layer.masks?.length ? 1 : 0);
  bindBodyLayer(comp, p, layer, info);
  bindFaceLayer(comp, p, layer, info);
}

const COLOR_TARGETS = { person: 1, background: 2 };
