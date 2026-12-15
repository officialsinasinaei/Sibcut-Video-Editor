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

export const MAX_VIDEO_CACHE_BYTES = 256 * 1024 * 1024;
const MAX_META_ENTRIES = 8000;

export function computeVideoBudget({ totalMemMB = 0, freeMemMB = 0 } = {}) {
  const mem = hostMemoryInfo();
  const devMemMB = typeof navigator !== 'undefined' && navigator.deviceMemory ? navigator.deviceMemory * 1024 : 0;
  const tot = totalMemMB || mem.totalMemMB || devMemMB || 16384;
  const free = freeMemMB || mem.freeMemMB || Math.round(tot * 0.45);
  let mb = 256;
  if (tot < 8192 || free < 1800) mb = 160;
  else if (tot < 12288 || free < 2800) mb = 208;
  return Math.min(MAX_VIDEO_CACHE_BYTES, mb * 1024 * 1024);
}

let nextFrameVersion = 1;

function releaseCanvas(canvas) {
  if (!canvas) return;
  if (typeof canvas.close === 'function') {
    try { canvas.close(); } catch {}
  }
  try {
    canvas.width = 0;
    canvas.height = 0;
  } catch {}
}

export class FrameCache {
  constructor({ maxBytes = MAX_VIDEO_CACHE_BYTES } = {}) {
    this.fixedBudget = arguments.length > 0 && maxBytes !== MAX_VIDEO_CACHE_BYTES;
    this.maxBytes = Math.min(MAX_VIDEO_CACHE_BYTES, Math.max(1024, maxBytes));
    this.frameBytes = 0;
    this.frames = new Map(); // `${sourceId}|${frameIdx}` -> { key, sourceId, frameIdx, sec, ts, canvas, byteLength, version }
    this.meta = new Map();   // `${sourceId}|${frameIdx}` -> { key, sourceId, frameIdx, sec, ts, width, height, version }
    this.lastCoherentBySource = new Map(); // sourceId -> `${sourceId}|${frameIdx}`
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
    let key = this.lastCoherentBySource.get(sid);
    let entry = key ? this.frames.get(key) : null;
    if (!entry?.canvas) {
      entry = null;
      for (const e of this.frames.values()) {
        if (e.sourceId === sid && e.canvas) entry = e;
      }
      if (!entry) return null;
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
    const w = canvas.width || 0;
    const h = canvas.height || 0;
    const byteLength = w * h * 4;
    const version = ++nextFrameVersion;
    const metaEntry = { key, sourceId: sid, frameIdx, sec, ts, width: w, height: h, version };
    this.meta.set(key, metaEntry);
    if (this.meta.size > MAX_META_ENTRIES) {
      const oldestMetaKey = this.meta.keys().next().value;
      if (oldestMetaKey && oldestMetaKey !== key) this.meta.delete(oldestMetaKey);
    }
    const entry = { key, sourceId: sid, frameIdx, sec, ts, canvas, byteLength, version };
    this.frames.set(key, entry);
    this.frameBytes += byteLength;
    this.lastCoherentBySource.set(sid, key);
    this._evictIfNeeded(key);
    return entry;
  }

  deleteKey(key) {
    const entry = this.frames.get(key);
    if (!entry) return;
    this.frames.delete(key);
    this.frameBytes = Math.max(0, this.frameBytes - (entry.byteLength || 0));
    if (this.lastCoherentBySource.get(entry.sourceId) === key) {
      this.lastCoherentBySource.delete(entry.sourceId);
    }
    releaseCanvas(entry.canvas);
    entry.canvas = null;
    entry.byteLength = 0;
  }

  _pickEvictKey(keepKey = null) {
    if (this.frames.size <= 1) return null;
    if (!this.playheadSourceId || this.playheadFrameIdx < 0) {
      for (const k of this.frames.keys()) {
        if (k !== keepKey) return k;
      }
      return null;
    }
    let bestKey = null;
    let bestScore = -Infinity;
    const total = this.frames.size;
    let i = 0;
    for (const [k, e] of this.frames) {
      const ageBonus = (total - i) / Math.max(1, total);
      i++;
      if (k === keepKey) continue;
      const sameSource = e.sourceId === this.playheadSourceId;
      const dist = sameSource ? Math.abs(e.frameIdx - this.playheadFrameIdx) : 2000;
      const score = (sameSource && dist <= this.protectedRadius)
        ? (dist - 1e6 + ageBonus)
        : (dist + ageBonus * 10);
      if (score > bestScore) {
        bestScore = score;
        bestKey = k;
      }
    }
    return bestKey;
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
    this.frameBytes = 0;
  }
}
