/**
 * Unified decoded video frame ring buffer & lightweight metadata store (`v1`).
 *
 * Implements the Four Laws of Smart NLE Architecture:
 *  1. Separates lightweight frame metadata (`meta`) from decoded video pixel canvases (`frames`).
 *  2. Supports preemptive bidirectional playhead-wave lookahead & instant urgent eviction immunity.
 *  3. Keys strictly by `(sourceVideoID, sourceFrameNumber)` — never timeline clip IDs or timeline time —
 *     so splits, trims, moves, speed edits, and Undo reuse 100% of cached frames.
 *  4. Enforces a proactive `<= 256 MB` RAM ceiling, evicting frames farthest from the playhead
 *     and explicitly releasing OffscreenCanvas backing memory (`width = height = 0`).
 */
import { hostMemoryInfo } from '../media/segmenter.js';
import { allClipsDeep } from '../model/compound.js';
import { resolveHostMemoryMB, releaseCanvasSurface, PlayheadIndex } from './playhead-cache.js';

export const MAX_VIDEO_CACHE_BYTES = 256 * 1024 * 1024;
const MAX_META_ENTRIES = 8000;

/** Whether `src` is a WebCodecs VideoFrame (native or duck-typed for tests). */
export function isVideoFrame(src) {
  if (!src || typeof src !== 'object') return false;
  if (typeof VideoFrame === 'function' && src instanceof VideoFrame) return true;
  return typeof src.close === 'function'
    && typeof src.codedWidth === 'number'
    && typeof src.codedHeight === 'number'
    && typeof src.format === 'string';
}

/** Display dimensions for VideoFrame, ImageBitmap, HTMLCanvasElement, or OffscreenCanvas. */
export function frameDims(src) {
  if (!src) return { w: 0, h: 0 };
  const w = src.displayWidth || src.codedWidth || src.width || 0;
  const h = src.displayHeight || src.codedHeight || src.height || 0;
  return { w, h };
}

/** Whether a cached VideoFrame, ImageBitmap, or canvas has already been closed/zeroed. */
export function isClosedFrame(src) {
  if (!src) return true;
  if (typeof src.close === 'function' && 'format' in src && src.format === null) return true;
  const { w, h } = frameDims(src);
  return !(w > 0 && h > 0);
}

/**
 * Estimate backing memory for a decoded frame:
 *  - VideoFrame YUV/NV12 ≈ codedWidth * codedHeight * 1.5 (RGB/RGBA formats = 4)
 *  - Canvas / ImageBitmap ≈ w * h * 4
 */
export function estimateFrameBytes(src) {
  if (!src) return 0;
  if (isVideoFrame(src)) {
    const cw = src.codedWidth || src.displayWidth || src.width || 0;
    const ch = src.codedHeight || src.displayHeight || src.height || 0;
    const fmt = src.format || '';
    const bpp = (fmt === 'RGBA' || fmt === 'RGBX' || fmt === 'BGRA' || fmt === 'BGRX') ? 4 : 1.5;
    return Math.max(1, Math.round(cw * ch * bpp));
  }
  const { w, h } = frameDims(src);
  return Math.max(0, w * h * 4);
}

/** Deterministically close a VideoFrame/ImageBitmap or zero a canvas backing store. */
export function releaseFrameSurface(src) {
  if (!src) return;
  if (typeof src.close === 'function') {
    try { src.close(); } catch {}
    if (isVideoFrame(src) || ('format' in src)) return;
  }
  releaseCanvasSurface(src);
}

export function computeVideoBudget({ totalMemMB = 0, freeMemMB = 0 } = {}) {
  const { total: tot, free } = resolveHostMemoryMB({ totalMemMB, freeMemMB }, hostMemoryInfo);
  let mb = 256;
  if (tot < 8192 || free < 1800) mb = 160;
  else if (tot < 12288 || free < 2800) mb = 208;
  return Math.min(MAX_VIDEO_CACHE_BYTES, mb * 1024 * 1024);
}

let nextFrameVersion = 1;

export class FrameCache {
  constructor({ maxBytes = MAX_VIDEO_CACHE_BYTES, onRelease = null } = {}) {
    this.fixedBudget = arguments.length > 0 && maxBytes !== MAX_VIDEO_CACHE_BYTES;
    this.maxBytes = Math.min(MAX_VIDEO_CACHE_BYTES, Math.max(1024, maxBytes));
    this.onRelease = typeof onRelease === 'function' ? onRelease : null;
    this.frameBytes = 0;
    this.frames = new Map(); // `${sourceId}|${frameIdx}` -> { key, sourceId, frameIdx, sec, ts, canvas, byteLength, version }
    this.meta = new Map();   // `${sourceId}|${frameIdx}` -> { key, sourceId, frameIdx, sec, ts, width, height, version }
    this.lastCoherentBySource = new Map(); // sourceId -> `${sourceId}|${frameIdx}`
    this._index = new PlayheadIndex();
    this.playheadSourceId = null;
    this.playheadFrameIdx = -1;
    this.protectedRadius = 48;
  }

  keyOf(sourceId, frameIdx) {
    return `${sourceId || 'default'}|${frameIdx}`;
  }

  configureBudget(opts = {}) {
    if (this.fixedBudget) return;
    this.maxBytes = computeVideoBudget(opts);
    this._evictIfNeeded();
  }

  setPlayhead(sourceId, frameIdx) {
    this.playheadSourceId = sourceId || null;
    this.playheadFrameIdx = Number.isFinite(frameIdx) ? frameIdx : -1;
  }

  has(sourceId, frameIdx) {
    return this.frames.has(this.keyOf(sourceId, frameIdx));
  }

  getMeta(sourceId, frameIdx) {
    return this.meta.get(this.keyOf(sourceId, frameIdx)) || null;
  }

  _touch(entry) {
    if (!entry || !this.frames.has(entry.key)) return;
    this.frames.delete(entry.key);
    this.frames.set(entry.key, entry);
    this._index.touch(entry.key, entry.sourceId);
  }

  getExact(sourceId, frameIdx) {
    const key = this.keyOf(sourceId, frameIdx);
    const entry = this.frames.get(key);
    if (!entry?.canvas) return null;
    this._touch(entry);
    this.lastCoherentBySource.set(sourceId || 'default', key);
    return entry;
  }

  getLastCoherent(sourceId) {
    const sid = sourceId || 'default';
    const key = this.lastCoherentBySource.get(sid);
    let entry = key ? this.frames.get(key) : null;
    if (!entry?.canvas) {
      const tail = this._index.tailKey(sid);
      entry = tail ? this.frames.get(tail) : null;
      if (!entry?.canvas) return null;
      this.lastCoherentBySource.set(sid, entry.key);
    }
    return entry;
  }

  set(sourceId, frameIdx, { canvas, sec = 0, ts = sec } = {}) {
    if (!canvas) return null;
    const sid = sourceId || 'default';
    const key = this.keyOf(sid, frameIdx);
    const existing = this.frames.get(key);
    if (existing) {
      if (existing.canvas === canvas) {
        this._touch(existing);
        return existing;
      }
      this.deleteKey(key);
    }
    const { w, h } = frameDims(canvas);
    const byteLength = estimateFrameBytes(canvas);
    const version = ++nextFrameVersion;
    const metaEntry = { key, sourceId: sid, frameIdx, sec, ts, width: w, height: h, version };
    this.meta.set(key, metaEntry);
    if (this.meta.size > MAX_META_ENTRIES) {
      const oldestMetaKey = this.meta.keys().next().value;
      if (oldestMetaKey && oldestMetaKey !== key) this.meta.delete(oldestMetaKey);
    }
    const entry = { key, sourceId: sid, frameIdx, sec, ts, canvas, byteLength, version };
    this.frames.set(key, entry);
    this._index.add(key, sid, frameIdx);
    this.frameBytes += byteLength;
    this.lastCoherentBySource.set(sid, key);
    this._evictIfNeeded(key);
    return entry;
  }

  deleteKey(key) {
    const entry = this.frames.get(key);
    if (!entry) return;
    this.frames.delete(key);
    this._index.delete(key, entry.sourceId);
    this.frameBytes = Math.max(0, this.frameBytes - (entry.byteLength || 0));
    if (this.lastCoherentBySource.get(entry.sourceId) === key) {
      this.lastCoherentBySource.delete(entry.sourceId);
    }
    if (isVideoFrame(entry.canvas) || typeof entry.canvas?.close === 'function') {
      releaseFrameSurface(entry.canvas);
    } else if (!this.onRelease?.(entry.canvas, entry)) {
      releaseCanvasSurface(entry.canvas);
    }
    entry.canvas = null;
    entry.byteLength = 0;
  }

  _pickEvictKey(keepKey = null) {
    return this._index.pickEvictKey({
      keepKey,
      playheadId: this.playheadSourceId,
      playheadFrameIdx: this.playheadFrameIdx,
      protectedRadius: this.protectedRadius,
    });
  }

  _evictIfNeeded(keepKey = null) {
    while (this.frameBytes > this.maxBytes && this.frames.size > 1) {
      const k = this._pickEvictKey(keepKey);
      if (!k) break;
      this.deleteKey(k);
    }
  }

  invalidateSource(sourceId) {
    if (!sourceId) return;
    for (const [k, e] of Array.from(this.frames.entries())) {
      if (e.sourceId === sourceId) this.deleteKey(k);
    }
    for (const [k, m] of Array.from(this.meta.entries())) {
      if (m.sourceId === sourceId) this.meta.delete(k);
    }
    this.lastCoherentBySource.delete(sourceId);
  }

  reconcile(project, { proxySuffix = '~proxy' } = {}) {
    if (!project?.assets || typeof project.assets !== 'object') return;
    const valid = new Set();
    for (const id of Object.keys(project.assets)) {
      valid.add(id);
      valid.add(id + proxySuffix);
    }
    for (const c of allClipsDeep({ tracks: project.tracks || [] }, { includeDisabled: false })) {
      if (c.assetId) {
        valid.add(c.assetId);
        valid.add(c.assetId + proxySuffix);
      }
    }
    for (const [k, e] of Array.from(this.frames.entries())) {
      if (e.sourceId !== 'default' && !valid.has(e.sourceId)) this.deleteKey(k);
    }
    for (const [k, m] of Array.from(this.meta.entries())) {
      if (m.sourceId !== 'default' && !valid.has(m.sourceId)) this.meta.delete(k);
    }
  }

  dispose() {
    for (const k of Array.from(this.frames.keys())) this.deleteKey(k);
    this.meta.clear();
    this.lastCoherentBySource.clear();
    this._index.clear();
    this.frameBytes = 0;
  }
}
