/**
 * Compositor side of automatic background removal (model/cutout.js) and
 * skin retouch (model/retouch.js): runs PP-MattingV2 via media/segmenter.js
 * and binds atomic (sourceCanvas, matte) pairs for LAYER_FS.
 *
 * Two-tier byte-budgeted cache architecture (<= 256 MB total):
 *  - Tier 1 (`alphas`, <= 192 MB): immutable single-channel uint8 neural alpha
 *    mattes keyed by `(assetId, frameIdx)` (~262 KB/frame at 512x512). Survives
 *    clip splits, trims, speed changes, copies, and undo/redo with 0 re-inference.
 *  - Tier 2 (`frames`, <= 64 MB): transient decoded `sourceCanvas` snapshots
 *    around the active playhead, explicitly zeroed (`width = height = 0`) on eviction.
 *
 * Per-clip temporal stabilization (`smooth`) and brush overrides (`strokes`)
 * are applied lazily per clip view so live slider edits update immediately and
 * Player preview + Export produce 1:1 identical mattes.
 *
 * Invariant: `getExactPacket` only returns a packet when BOTH the exact decoded
 * `sourceCanvas` and exact `modelAlpha` for `(assetId, frameIdx)` exist.
 */
import { FRAME_SLACK } from '../lib/time.js';
import { computeMatteDims, createMatteSession, segmentFrame, ready, segmenterState, onSegmenterChange, hostMemoryInfo } from '../media/segmenter.js';
import { matteWindow, stabilizeBytes, strokeOverride, quantizeMatte, CUTOUT_DEFAULT } from '../model/cutout.js';
import { retouchAmounts } from '../model/retouch.js';
import { clipUsesBodyEffect } from '../model/body-effects.js';
import { allClipsDeep } from '../model/compound.js';
import { frameOf, drawUpright, faceModelsIn, ensureFaceModels, onFaceModelsReady, bindFaceLayer, rawTexture } from './face-render.js';
import { bindBodyLayer } from './body-render.js';

/** Texture unit of the matte (masks use 6). */
export const MATTE_UNIT = 7;

/** Byte budget for cached cutout data (keeps 4 GB GPUs safe on long HD/4K clips). */
export const MAX_CACHE_BYTES = 256 * 1024 * 1024;
const DEFAULT_FRAME_WINDOW_BYTES = 64 * 1024 * 1024;

/**
 * Compute adaptive cache budgets from system memory, free RAM headroom, and
 * active project pixel dimensions so 4GB GPUs stay safe while 1080p/4K clips
 * keep an active playhead window warm.
 */
export function computeDynamicBudget({ width = 1920, height = 1080, totalMemMB = 0, freeMemMB = 0 } = {}) {
  const mem = hostMemoryInfo();
  const devMemMB = typeof navigator !== 'undefined' && navigator.deviceMemory ? navigator.deviceMemory * 1024 : 0;
  const tot = totalMemMB || mem.totalMemMB || devMemMB || 16384;
  const free = freeMemMB || mem.freeMemMB || Math.round(tot * 0.45);
  let maxMB = 256;
  if (tot >= 28000 && free >= 8000) maxMB = 384;
  else if (tot >= 14000 && free >= 3500) maxMB = 320;
  else if (tot < 8192 || free < 1800) maxMB = 160;
  const pixels = Math.max(1, (width || 1920) * (height || 1080));
  const frameCanvasMB = (pixels * 4) / (1024 * 1024);
  const maxFrameMB = Math.max(32, Math.min(96, Math.floor(maxMB * 0.30), Math.round(frameCanvasMB * 8)));
  return {
    maxBytes: maxMB * 1024 * 1024,
    maxFrameBytes: maxFrameMB * 1024 * 1024,
  };
}

const MAX_FRAME_STEP = 0.25;
const SHOT_CUT_THRESHOLD = 0.14;
const SMOOTH_SCALE = 0.25;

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

function canvasByteSize(canvas) {
  return (canvas?.width && canvas?.height) ? canvas.width * canvas.height * 4 : 0;
}

const makeCanvas = (w, h) => (typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h }));
const matteReadyListeners = new Set();
const notifyMatteReady = () => {
  for (const fn of matteReadyListeners) fn();
};

export const clipNeedsPersonMatte = (clip) => Boolean(clip && (clip.cutout || retouchAmounts(clip.retouch) || clipUsesBodyEffect(clip) || clip.colorTarget));

/** Whether a project has any clip that needs the person matte (background removal, retouch, body effects, person or background color). */
export function usesPersonMatte(project) {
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
 * Two-tier byte-budgeted LRU cache separating compact neural alpha mattes
 * (keyed by assetId + frameIdx) from transient decoded video canvases.
 */
export class MatteCache {
  constructor({ maxBytes = MAX_CACHE_BYTES, maxFrameBytes = null } = {}) {
    this.fixedBudget = arguments.length > 0 && (maxBytes !== MAX_CACHE_BYTES || maxFrameBytes != null);
    this.maxBytes = maxBytes;
    this.maxFrameBytes = maxFrameBytes != null
      ? Math.min(maxBytes, maxFrameBytes)
      : (maxBytes >= MAX_CACHE_BYTES ? DEFAULT_FRAME_WINDOW_BYTES : Math.max(0, Math.floor(maxBytes * 0.25)));
    this.maxAlphaBytes = Math.max(1, this.maxBytes - this.maxFrameBytes);
    this.playheadAssetId = null;
    this.playheadFrameIdx = -1;
    this.protectedRadius = 60;
    this.alphaBytes = 0;
    this.frameBytes = 0;
    this.viewBytes = 0;
    this.alphas = new Map(); // assetFrameKey -> { key, assetId, frameIdx, frameKey, sec, w, h, modelAlpha, thumb, inferenceMs, byteLength }
    this.frames = new Map(); // assetFrameKey -> { key, assetId, frameIdx, sec, sourceCanvas, ownsSourceCanvas, byteLength }
    this.entries = new Map(); // clipId -> per-clip state & lazy stabilized/stroked view cache
    this.input = null;
    this.inputCtx = null;
    this.inputW = 0;
    this.inputH = 0;
    this.lastInferenceMs = 0;
  }

  /** Dynamically adjust cache limits for current host RAM & project resolution. */
  configureBudget(opts = {}) {
    if (this.fixedBudget) return;
    const { maxBytes, maxFrameBytes } = computeDynamicBudget(opts);
    this.maxBytes = maxBytes;
    this.maxFrameBytes = maxFrameBytes;
    this.maxAlphaBytes = Math.max(1, this.maxBytes - this.maxFrameBytes);
    this._enforceBudget();
  }

  /** Inform eviction of the current playhead so near-playhead mattes are never evicted by background pre-analysis. */
  setPlayhead(assetId, frameIdx) {
    this.playheadAssetId = assetId || null;
    this.playheadFrameIdx = Number.isFinite(frameIdx) ? frameIdx : -1;
  }

  get totalBytes() {
    return this.alphaBytes + this.frameBytes + this.viewBytes;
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
        lastCoherentByAsset: new Map(), // assetId -> assetFrameKey
        views: new Map(), // assetFrameKey -> { key, smooth, strokesRef, smoothed, stroked, bytes, version, prevSmoothedRef, byteLength }
        ov: null,
        ovFor: null,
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

  _touchAlpha(entry) {
    if (!entry || !this.alphas.has(entry.key)) return;
    this.alphas.delete(entry.key);
    this.alphas.set(entry.key, entry);
  }

  _touchFrame(entry) {
    if (!entry || !this.frames.has(entry.key)) return;
    this.frames.delete(entry.key);
    this.frames.set(entry.key, entry);
  }

  _releaseFrameEntry(fr) {
    if (!fr) return;
    this.frameBytes = Math.max(0, this.frameBytes - (fr.byteLength || 0));
    if (fr.ownsSourceCanvas && fr.sourceCanvas) {
      fr.sourceCanvas.width = 0;
      fr.sourceCanvas.height = 0;
    }
    fr.sourceCanvas = null;
    fr.byteLength = 0;
  }

  _deleteFrameKey(key) {
    const fr = this.frames.get(key);
    if (!fr) return;
    this.frames.delete(key);
    for (const e of this.entries.values()) {
      if (e.lastCoherentByAsset.get(fr.assetId) === key) e.lastCoherentByAsset.delete(fr.assetId);
    }
    this._releaseFrameEntry(fr);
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
    this.alphaBytes = Math.max(0, this.alphaBytes - (al.byteLength || 0));
    for (const e of this.entries.values()) {
      this._deleteView(e, key);
      if (e.lastCoherentByAsset.get(al.assetId) === key) e.lastCoherentByAsset.delete(al.assetId);
    }
    al.modelAlpha = null;
    al.thumb = null;
    al.byteLength = 0;
    // Also drop any orphan canvas if total budget is tight.
    if (this.totalBytes > this.maxBytes) this._deleteFrameKey(key);
  }

  _pickEvictAlphaKey(keepKey = null) {
    if (this.alphas.size <= 1) return null;
    if (!this.playheadAssetId || this.playheadFrameIdx < 0) {
      for (const k of this.alphas.keys()) {
        if (k !== keepKey) return k;
      }
      return null;
    }
    let bestKey = null;
    let bestScore = -Infinity;
    const total = this.alphas.size;
    let idx = 0;
    for (const [k, al] of this.alphas) {
      const ageBonus = (total - idx) / Math.max(1, total);
      idx++;
      if (k === keepKey) continue;
      const sameAsset = al.assetId === this.playheadAssetId;
      const dist = sameAsset ? Math.abs(al.frameIdx - this.playheadFrameIdx) : 2000;
      const score = (sameAsset && dist <= this.protectedRadius)
        ? (dist - 1e6 + ageBonus)
        : (dist + ageBonus * 10);
      if (score > bestScore) {
        bestScore = score;
        bestKey = k;
      }
    }
    return bestKey;
  }

  _enforceBudget(keepKey = null) {
    // Bound decoded canvas window first.
    while ((this.frameBytes > this.maxFrameBytes || this.totalBytes > this.maxBytes) && this.frames.size > 0) {
      const oldestKey = this.frames.keys().next().value;
      if (oldestKey === keepKey && this.frames.size === 1) break;
      if (oldestKey === keepKey) {
        const it = this.frames.keys();
        it.next();
        const secondKey = it.next().value;
        if (!secondKey) break;
        this._deleteFrameKey(secondKey);
      } else {
        this._deleteFrameKey(oldestKey);
      }
    }
    // Bound compact alpha tier using playhead-distance-weighted LRU so active playhead mattes stay hot.
    while ((this.alphaBytes > this.maxAlphaBytes || this.totalBytes > this.maxBytes) && this.alphas.size > 1) {
      const evictKey = this._pickEvictAlphaKey(keepKey);
      if (!evictKey) break;
      this._deleteAlphaKey(evictKey);
      if (this.frames.has(evictKey) && this.totalBytes > this.maxBytes) this._deleteFrameKey(evictKey);
    }
    // If clip view buffers still overflow, prune oldest frame views across clips.
    while (this.totalBytes > this.maxBytes) {
      let pruned = false;
      for (const e of this.entries.values()) {
        for (const k of e.views.keys()) {
          if (k === keepKey) continue;
          this._deleteView(e, k);
          pruned = true;
          break;
        }
        if (this.totalBytes <= this.maxBytes) break;
      }
      if (!pruned) break;
    }
  }

  _storeAlpha(al) {
    if (this.alphas.has(al.key)) this._deleteAlphaKey(al.key);
    al.byteLength = (al.modelAlpha?.byteLength || 0) + (al.thumb?.byteLength || 0);
    this.alphas.set(al.key, al);
    this.alphaBytes += al.byteLength;
    this._enforceBudget(al.key);
  }

  _storeFrame(assetId, frameIdx, sec, sourceCanvas, ownsSourceCanvas) {
    if (!sourceCanvas) return null;
    const key = this.assetFrameKey(assetId, frameIdx);
    const prev = this.frames.get(key);
    if (prev && prev.sourceCanvas === sourceCanvas) {
      this._touchFrame(prev);
      return prev;
    }
    if (prev) this._deleteFrameKey(key);
    const fr = {
      key,
      assetId,
      frameIdx,
      sec,
      sourceCanvas,
      ownsSourceCanvas: Boolean(ownsSourceCanvas),
      byteLength: ownsSourceCanvas ? canvasByteSize(sourceCanvas) : 0,
    };
    this.frames.set(key, fr);
    this.frameBytes += fr.byteLength;
    this._enforceBudget(key);
    return fr;
  }

  _disposeEntry(id, e) {
    e.session.dispose();
    for (const k of Array.from(e.views.keys())) this._deleteView(e, k);
    e.lastCoherentByAsset.clear();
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
      for (const fr of Array.from(this.frames.values())) {
        if (fr.assetId !== 'default' && !fr.assetId.startsWith('vid:') && !validAssetIds.has(fr.assetId)) {
          this._deleteFrameKey(fr.key);
        }
      }
    }
  }

  _isSyntheticKey(assetId) {
    return !assetId || assetId === 'default';
  }

  /** Forget cached mattes & frames for an asset when its media file or proxy changes. */
  invalidateAsset(assetId) {
    if (!assetId) return;
    for (const al of Array.from(this.alphas.values())) {
      if (al.assetId === assetId) this._deleteAlphaKey(al.key);
    }
    for (const fr of Array.from(this.frames.values())) {
      if (fr.assetId === assetId) this._deleteFrameKey(fr.key);
    }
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
    const fps = info?.fps || 30;
    const frameIdx = Math.max(0, Math.floor((Math.max(0, sec) + FRAME_SLACK) * fps));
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
    const canSmooth = !scrubPreview && smooth > 0 && prevAl && prevAl.w === al.w && prevAl.h === al.h && !isShotCut(prevAl.thumb, al.thumb);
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
        stabilizeBytes(v.smoothed, prevBytes, smooth * SMOOTH_SCALE);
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
        e.ov = strokeOverride(strokes, al.w, al.h, aw / (ah || 1));
        e.ovFor = strokes;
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

  _buildPacket(e, layer, al, fr, info) {
    const cutCfg = layer?.cutout || layer?.clip?.cutout;
    const smooth = cutCfg?.smooth ?? CUTOUT_DEFAULT.smooth;
    const strokes = cutCfg?.strokes || null;
    const aw = info?.width || fr?.sourceCanvas?.width || al.w || 1;
    const ah = info?.height || fr?.sourceCanvas?.height || al.h || 1;
    const scrubPreview = Boolean(info?.scrubPreview);
    const { bytes, version } = this._resolveClipBytes(e, al, smooth, strokes, aw, ah, { scrubPreview });
    return {
      key: al.key,
      clipId: layer?.clip?.id || e.id,
      assetId: al.assetId,
      frameIdx: al.frameIdx,
      frameKey: al.frameKey,
      sec: fr ? fr.sec : al.sec,
      w: al.w,
      h: al.h,
      sourceCanvas: fr?.sourceCanvas || null,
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

  /** Whether BOTH exact decoded video canvas and exact neural alpha exist for `(assetId, frameIdx)`. */
  hasFrame(_clipId, assetId, frameIdx) {
    const key = this.assetFrameKey(assetId, frameIdx);
    return this.alphas.has(key) && this.frames.has(key);
  }

  /** Pair a newly decoded `sourceCanvas` with an already-cached `modelAlpha` (zero ONNX inference). */
  pairCanvas(layer, { assetId = 'default', sourceCanvas, ownsSourceCanvas = true, sec, frameIdx, width, height }) {
    const key = this.assetFrameKey(assetId, frameIdx);
    const al = this.alphas.get(key);
    if (!al) {
      if (ownsSourceCanvas && sourceCanvas) {
        sourceCanvas.width = 0;
        sourceCanvas.height = 0;
      }
      return null;
    }
    const e = this._entry(layer.clip.id);
    e.lastUsed = Date.now();
    this._touchAlpha(al);
    const fr = this._storeFrame(assetId, frameIdx, sec, sourceCanvas, ownsSourceCanvas);
    if (fr) e.lastCoherentByAsset.set(assetId, key);
    return this._buildPacket(e, layer, al, fr, { width, height });
  }

  /**
   * Look up an exact compact alpha packet for (clipId, assetId, frameIdx) paired with an
   * external FrameCache sourceCanvas (Law 1: zero duplicate video frame copies in MatteCache).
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
    const pkt = this._buildPacket(e, layer, al, null, info);
    if (info?.sourceCanvas) {
      pkt.sourceCanvas = info.sourceCanvas;
      if (typeof info.sec === 'number') pkt.sec = info.sec;
    }
    return pkt;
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
      const fc = resolveFrameCanvas?.(aid, al.frameIdx);
      if (!fc?.canvas) return null;
      if (e) e.lastCoherentByAsset.set(aid, k);
      const pkt = this._buildPacket(e || this._entry(clipId), layer, al, null, {
        ...info,
        sourceCanvas: fc.canvas,
        sec: fc.sec,
      });
      pkt.sourceCanvas = fc.canvas;
      pkt.sec = fc.sec;
      pkt._fcVersion = fc.version;
      return pkt;
    };
    const direct = tryKey(e?.lastCoherentByAsset.get(aid));
    if (direct) return direct;
    let best = null;
    for (const al of this.alphas.values()) {
      if (al.assetId !== aid) continue;
      const fc = resolveFrameCanvas?.(aid, al.frameIdx);
      if (fc?.canvas) best = al;
    }
    return best ? tryKey(best.key) : null;
  }

  /**
   * Look up an exact CutoutFramePacket for (clipId, assetId, frameIdx).
   * Returns null if either sourceCanvas or modelAlpha is missing (never mismatches frames).
   */
  getExactPacket(clipId, assetId, frameIdx, layer = null, info = null) {
    const key = this.assetFrameKey(assetId, frameIdx);
    const al = this.alphas.get(key);
    const fr = this.frames.get(key);
    if (!al || !fr?.sourceCanvas) return null;
    const e = this._entry(clipId);
    e.lastUsed = Date.now();
    this._touchAlpha(al);
    this._touchFrame(fr);
    e.lastCoherentByAsset.set(assetId || 'default', key);
    return this._buildPacket(e, layer, al, fr, info);
  }

  /** Return the last coherent matched (sourceCanvas + matte) packet for brief scrub misses. */
  getLastCoherentPacket(clipId, assetId, layer = null, info = null) {
    const e = this.entries.get(clipId);
    if (!e) return null;
    const aid = assetId || 'default';
    let key = e.lastCoherentByAsset.get(aid);
    let al = key ? this.alphas.get(key) : null;
    let fr = key ? this.frames.get(key) : null;
    if (!al || !fr?.sourceCanvas) {
      // Fallback: find the newest live coherent (sourceCanvas + alpha) pair for this asset.
      key = null;
      for (const f of this.frames.values()) {
        if (f.assetId === aid && f.sourceCanvas && this.alphas.has(f.key)) {
          key = f.key;
          fr = f;
          al = this.alphas.get(f.key);
        }
      }
      if (!al || !fr?.sourceCanvas) return null;
      e.lastCoherentByAsset.set(aid, key);
    }
    return this._buildPacket(e, layer, al, fr, info);
  }

  /**
   * Run ONNX matte inference (or pair cached alpha) from an immutable canvas snapshot.
   * When `storeFrame` is false (background pre-analysis), only compact alpha is retained and
   * the transient `sourceCanvas` is released immediately to keep memory ultra-low.
   */
  async inferFromCanvas(
    layer,
    { assetId = 'default', sourceCanvas, ownsSourceCanvas = true, sec, frameIdx, frameKey, width, height, storeFrame = true, priority = 'normal', seq = 0 },
  ) {
    if (segmenterState() !== 'ready') {
      const ok = await ready();
      if (!ok) {
        if (ownsSourceCanvas && sourceCanvas) {
          sourceCanvas.width = 0;
          sourceCanvas.height = 0;
        }
        return null;
      }
    }
    if (!sourceCanvas) return null;
    const e = this._entry(layer.clip.id);
    if (e.session.disposed) {
      if (ownsSourceCanvas) {
        sourceCanvas.width = 0;
        sourceCanvas.height = 0;
      }
      return null;
    }
    e.lastUsed = Date.now();
    const key = this.assetFrameKey(assetId, frameIdx);
    const existingAlpha = this.alphas.get(key);
    if (existingAlpha) {
      this._touchAlpha(existingAlpha);
      if (storeFrame) {
        return this.pairCanvas(layer, { assetId, sourceCanvas, ownsSourceCanvas, sec, frameIdx, width, height });
      }
      if (ownsSourceCanvas) {
        sourceCanvas.width = 0;
        sourceCanvas.height = 0;
      }
      return this._buildPacket(e, layer, existingAlpha, null, { width, height });
    }
    const cap = this._captureRgba(sourceCanvas, { width, height });
    if (!cap || e.session.disposed) {
      if (ownsSourceCanvas) {
        sourceCanvas.width = 0;
        sourceCanvas.height = 0;
      }
      return null;
    }
    return this._runEntry(e, {
      ...cap,
      clipId: layer.clip.id,
      assetId,
      frameIdx,
      frameKey: frameKey || `${assetId}|${frameIdx}`,
      sec,
      sourceCanvas: storeFrame ? sourceCanvas : null,
      ownsSourceCanvas: storeFrame ? ownsSourceCanvas : false,
      releaseInputCanvas: !storeFrame && ownsSourceCanvas ? sourceCanvas : null,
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
      if (job.ownsSourceCanvas && job.sourceCanvas) {
        job.sourceCanvas.width = 0;
        job.sourceCanvas.height = 0;
      }
      return null;
    }
    const { rgba, width, height, downsampleRatio } = cap;
    const { assetId = 'default', frameKey, frameIdx, sec, priority = 'normal', seq = 0 } = job;
    const thumb = sampleThumb(rgba, width, height);
    const cutDetected = isShotCut(e.lastThumb, thumb);
    const contiguous = !cutDetected && e.lastAssetId === assetId && e.lastW === width && e.lastH === height && sec >= e.lastSec && (sec - e.lastSec) <= MAX_FRAME_STEP;
    if (!contiguous) e.session.reset();

    const m = await segmentFrame(rgba, width, height, e.session, { downsampleRatio, priority, seq });
    if (job.releaseInputCanvas) {
      job.releaseInputCanvas.width = 0;
      job.releaseInputCanvas.height = 0;
    }
    if (!m || e.session.disposed) {
      if (job.ownsSourceCanvas && job.sourceCanvas) {
        job.sourceCanvas.width = 0;
        job.sourceCanvas.height = 0;
      }
      return null;
    }
    e.lastThumb = thumb;

    const len = m.width * m.height;
    const modelAlpha = new Uint8Array(len);
    if (m.bytes) {
      modelAlpha.set(m.bytes);
    } else if (m.data) {
      quantizeMatte(m.data, modelAlpha, null, m.width, m.height);
    }

    e.lastSec = sec;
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

    let fr = null;
    if (job.sourceCanvas) {
      fr = this._storeFrame(assetId, frameIdx, sec, job.sourceCanvas, job.ownsSourceCanvas);
      if (fr) e.lastCoherentByAsset.set(assetId, al.key);
    }
    return this._buildPacket(e, job.layer || null, al, fr, job.info || { width: job.srcW, height: job.srcH });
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
        const fr = this.frames.get(pkt.key);
        if (fr) this._touchFrame(fr);
        return this._buildPacket(e, layer, al, fr, info);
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
      return this._buildPacket(e, layer, al, null, info);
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
    if (al && al.frameKey === frameKey) {
      this._touchAlpha(al);
      return this._buildPacket(e, layer, al, null, info);
    }
    const cap = this._captureRgba(info.source, info);
    if (!cap) return null;
    return this._runEntry(e, { ...cap, clipId, assetId, info, frameKey, frameIdx, sec, layer });
  }

  dispose() {
    for (const [id, e] of Array.from(this.entries.entries())) this._disposeEntry(id, e);
    for (const key of Array.from(this.frames.keys())) this._deleteFrameKey(key);
    for (const key of Array.from(this.alphas.keys())) this._deleteAlphaKey(key);
    this.alphaBytes = 0;
    this.frameBytes = 0;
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
    comp._matteCache ||= new MatteCache();
    await comp._matteCache.prepare(layer, info);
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
  comp._matteCache ||= new MatteCache();
  const e = comp._matteCache.get(layer, info);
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
  if ((cut || touch || target) && !info?._holdUnmattedToggle) {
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
