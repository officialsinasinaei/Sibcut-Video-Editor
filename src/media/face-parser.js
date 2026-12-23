/**
 * Renderer-side client and async frame cache for BiSeNet ResNet18 v2 19-class
 * semantic face parsing running on Electron main (via window.sibcutDesktop.faceParse).
 *
 * Texture packing contract:
 *  - masks    (RGBA Uint8, top-down): R=skin+nose, G=lips, B=mouth/teeth, A=hair
 *  - features (RGBA Uint8, top-down): R=brows, G=eyes, B=neck, A=faceUnion
 *
 * In web builds (or tests without sibcutDesktop.faceParse), faceParseAvailable()
 * returns false and callers fall back cleanly to the MediaPipe/RVM path.
 */
import { makeCanvas } from '../lib/canvas.js';

export const FACE_PARSE_SIZE = 512;

const MAX_ENTRIES = 16;
const THUMB_SIDE = 8;
const SHOT_CUT_DIFF = 0.14;
const EMA_ALPHA = 0.65; // blend weight for new frame on consecutive forward frames
const MAX_FRAME_STEP = 0.25;

let _state = 'idle'; // 'idle' | 'loading' | 'ready' | 'unavailable' | 'failed'
let _error = null;
let _backend = null;
let _readyPromise = null;
const _stateListeners = new Set();
const _frameListeners = new Set();

function getApi() {
  if (typeof window === 'undefined') return null;
  const d = window.sibcutDesktop;
  return d?.isDesktop && d?.faceParse && typeof d.faceParse.run === 'function' ? d.faceParse : null;
}

function emitState() {
  for (const fn of _stateListeners) {
    try { fn(_state); } catch { /* ignore listener errors */ }
  }
}

function emitFrameReady() {
  for (const fn of _frameListeners) {
    try { fn(); } catch { /* ignore listener errors */ }
  }
}

export function faceParseState() {
  if (!getApi()) return 'unavailable';
  return _state;
}

export function faceParseError() {
  return _error;
}

export function faceParseBackend() {
  return _backend;
}

export function faceParseAvailable() {
  if (!getApi()) return false;
  return _state !== 'unavailable' && _state !== 'failed';
}

export function onFaceParseChange(fn) {
  _stateListeners.add(fn);
  return () => _stateListeners.delete(fn);
}

export function onFaceParseFrameReady(fn) {
  _frameListeners.add(fn);
  return () => _frameListeners.delete(fn);
}

export function faceParseReady({ retry = false } = {}) {
  const api = getApi();
  if (!api) {
    if (_state !== 'unavailable') {
      _state = 'unavailable';
      _error = 'Semantic face parsing is only available in the desktop app.';
      emitState();
    }
    return Promise.resolve(false);
  }
  if (_state === 'ready' && !retry) return Promise.resolve(true);
  if ((_state === 'failed' || _state === 'unavailable') && !retry) return Promise.resolve(false);
  if (_readyPromise && !retry) return _readyPromise;

  _state = 'loading';
  _error = null;
  emitState();

  _readyPromise = (async () => {
    try {
      if (typeof api.info === 'function') {
        const info = await api.info();
        if (!info || !info.available) {
          _state = 'unavailable';
          _backend = null;
          _error = 'Semantic face parsing model is unavailable.';
          return false;
        }
        _backend = info.backend || null;
      }
      _state = 'ready';
      _error = null;
      return true;
    } catch (err) {
      _state = 'failed';
      _backend = null;
      _error = err?.message || 'Semantic face parsing could not start.';
      return false;
    } finally {
      _readyPromise = null;
      emitState();
    }
  })();

  return _readyPromise;
}

/* Frame & thumbnail helpers (kept local to avoid circular imports) -------- */

function frameInfoOf(layer, info) {
  const src = info?.source;
  const sec = typeof info?.mediaTime === 'number'
    ? info.mediaTime
    : typeof src?.__rvfcTime === 'number'
      ? src.__rvfcTime
      : typeof src?.currentTime === 'number'
        ? src.currentTime
        : (layer.sourceTime || 0) / 1e6;
  return {
    sec,
    key: `${info.key}|${info.version ?? ''}|${info.dynamic ? sec.toFixed(4) : ''}|${layer.sourceTime || 0}`,
  };
}

function drawUprightSquare(ctx, src, size) {
  ctx.save();
  ctx.clearRect(0, 0, size, size);
  const flipped = typeof ImageBitmap !== 'undefined' && src instanceof ImageBitmap;
  if (flipped) {
    ctx.translate(0, size);
    ctx.scale(1, -1);
  }
  try {
    ctx.drawImage(src, 0, 0, size, size);
    return true;
  } catch {
    return false;
  } finally {
    ctx.restore();
  }
}

function grabThumb(ctx, canvas, srcCanvas) {
  if (!ctx || !canvas || !srcCanvas) return null;
  try {
    ctx.clearRect(0, 0, THUMB_SIDE, THUMB_SIDE);
    ctx.drawImage(srcCanvas, 0, 0, FACE_PARSE_SIZE, FACE_PARSE_SIZE, 0, 0, THUMB_SIDE, THUMB_SIDE);
    const data = ctx.getImageData(0, 0, THUMB_SIDE, THUMB_SIDE).data;
    const buf = new Uint8Array(THUMB_SIDE * THUMB_SIDE);
    for (let i = 0, n = THUMB_SIDE * THUMB_SIDE; i < n; i++) {
      const o = i * 4;
      buf[i] = Math.round(0.2126 * data[o] + 0.7152 * data[o + 1] + 0.0722 * data[o + 2]);
    }
    return buf;
  } catch {
    return null;
  }
}

function isShotCut(prev, next) {
  if (!prev || !next || prev.length !== next.length) return false;
  let sum = 0;
  for (let i = 0; i < prev.length; i++) sum += Math.abs(prev[i] - next[i]);
  return (sum / (prev.length * 255)) > SHOT_CUT_DIFF;
}

function toUint8(buf) {
  if (buf instanceof Uint8Array) return buf;
  if (buf instanceof Uint8ClampedArray) return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  if (ArrayBuffer.isView(buf)) return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  if (buf instanceof ArrayBuffer) return new Uint8Array(buf);
  return null;
}

function smoothRgba(next, prev, alpha = EMA_ALPHA) {
  if (!prev || prev.length !== next.length) {
    const copy = new Uint8Array(next.length);
    copy.set(next);
    return copy;
  }
  const inv = 1 - alpha;
  for (let i = 0; i < next.length; i++) {
    prev[i] = Math.round(prev[i] * inv + next[i] * alpha);
  }
  return prev;
}

function sweepLRU(map, maxEntries) {
  if (map.size <= maxEntries) return;
  const items = [...map.entries()].sort((a, b) => (a[1].used || 0) - (b[1].used || 0));
  const drop = map.size - maxEntries;
  for (let i = 0; i < drop; i++) map.delete(items[i][0]);
}

/**
 * Per-clip async BiSeNet frame cache with:
 *  - reusable 512x512 RGBA extraction canvas (runs once per new frame key, never on slider drags)
 *  - latest-wins single in-flight IPC deduplication (zero queue backlog when scrubbing)
 *  - LRU eviction (MAX_ENTRIES = 16)
 *  - gentle temporal EMA smoothing on consecutive forward frames (resets on shot cut / backward scrub)
 */
export class FaceParseCache {
  constructor() {
    this.entries = new Map();
    this.input = null;
    this.ctx = null;
    this.thumbCanvas = null;
    this.thumbCtx = null;
    this._tick = 0;
    this._inFlight = false;
    this._pending = null;
    this._disposed = false;
  }

  get(layer, info) {
    if (this._disposed || !layer?.clip || !info?.source) return null;
    if (!faceParseAvailable()) return null;

    const state = faceParseState();
    if (state === 'idle') {
      faceParseReady();
    }

    const clipId = layer.clip.id;
    const { sec, key } = frameInfoOf(layer, info);
    const W = info.width || layer.width || FACE_PARSE_SIZE;
    const H = info.height || layer.height || FACE_PARSE_SIZE;
    let e = this.entries.get(clipId);

    // Exact cache hit: instant 60fps return (slider drags never re-read pixels or hit IPC).
    if (e && e.frameKey === key && e.masks && e.features) {
      e.used = ++this._tick;
      return e;
    }

    // Already failed for this exact frame: don't spam IPC every rAF.
    if (e && e.failedKey === key) {
      return e.masks && e.features ? e : null;
    }

    // Already queued or in-flight for this exact frame.
    if (e && e.pendingKey === key) {
      const canHold = e.masks && e.features && !e.lastCut && e.W === W && e.H === H && sec >= e.sec && (sec - e.sec) <= MAX_FRAME_STEP;
      return canHold ? e : null;
    }

    // Only extract RGBA once ready; while loading, wait for state->ready event.
    if (faceParseState() !== 'ready') return null;

    const rgba = this._extractRgba(info.source);
    if (!rgba) return null;

    const thumb = this._extractThumb();
    const cut = e?.thumb && thumb ? isShotCut(e.thumb, thumb) : false;

    if (!e) {
      e = {
        frameKey: null,
        pendingKey: null,
        failedKey: null,
        sec: -Infinity,
        W,
        H,
        width: 0,
        height: 0,
        masks: null,
        features: null,
        hasFace: false,
        faceCoverage: 0,
        hairCoverage: 0,
        hairLuma: null,
        faceBox: null,
        backend: null,
        thumb: null,
        lastCut: false,
        version: 0,
        used: 0,
      };
      this.entries.set(clipId, e);
    }

    e.pendingKey = key;
    e.failedKey = null;
    e.lastCut = cut;
    e.used = ++this._tick;
    sweepLRU(this.entries, MAX_ENTRIES);

    // Latest-wins deduplication: overwrite any queued older request.
    this._pending = {
      clipId,
      frameKey: key,
      sec,
      W,
      H,
      rgba,
      width: FACE_PARSE_SIZE,
      height: FACE_PARSE_SIZE,
      size: FACE_PARSE_SIZE,
      thumb,
      cut,
    };
    this._pump();

    const canHold = e.masks && e.features && !cut && e.W === W && e.H === H && sec >= e.sec && (sec - e.sec) <= MAX_FRAME_STEP;
    return canHold ? e : null;
  }

  peek(clipId) {
    return clipId ? (this.entries.get(clipId) || null) : null;
  }

  _extractRgba(src) {
    if (!this.input) {
      this.input = makeCanvas(FACE_PARSE_SIZE, FACE_PARSE_SIZE);
      this.ctx = this.input.getContext('2d', { willReadFrequently: true });
    }
    if (!this.ctx) return null;
    if (!drawUprightSquare(this.ctx, src, FACE_PARSE_SIZE)) return null;
    try {
      const img = this.ctx.getImageData(0, 0, FACE_PARSE_SIZE, FACE_PARSE_SIZE);
      if (!img?.data || img.data.length !== FACE_PARSE_SIZE * FACE_PARSE_SIZE * 4) return null;
      return new Uint8Array(img.data);
    } catch {
      return null;
    }
  }

  _extractThumb() {
    if (!this.input) return null;
    if (!this.thumbCanvas) {
      this.thumbCanvas = makeCanvas(THUMB_SIDE, THUMB_SIDE);
      this.thumbCtx = this.thumbCanvas.getContext('2d', { willReadFrequently: true });
    }
    return grabThumb(this.thumbCtx, this.thumbCanvas, this.input);
  }

  _pump() {
    if (this._disposed || this._inFlight || !this._pending) return;
    const api = getApi();
    if (!api) {
      this._pending = null;
      return;
    }
    const req = this._pending;
    this._pending = null;
    this._inFlight = true;

    Promise.resolve()
      .then(() => api.run({
        rgba: req.rgba,
        width: req.width,
        height: req.height,
        size: req.size,
      }))
      .then((res) => {
        if (this._disposed) return;
        const entry = this.entries.get(req.clipId);
        if (!entry || entry.pendingKey !== req.frameKey) return;

        const masksIn = toUint8(res?.masks);
        const featIn = toUint8(res?.features);
        const expectedLen = (res?.width || 0) * (res?.height || 0) * 4;
        if (!masksIn || !featIn || expectedLen <= 0 || masksIn.length < expectedLen || featIn.length < expectedLen) {
          entry.pendingKey = null;
          entry.failedKey = req.frameKey;
          return;
        }

        const masksSlice = masksIn.length === expectedLen ? masksIn : masksIn.subarray(0, expectedLen);
        const featSlice = featIn.length === expectedLen ? featIn : featIn.subarray(0, expectedLen);
        const sameDims = entry.width === res.width && entry.height === res.height && entry.W === req.W && entry.H === req.H;
        const cutNow = req.cut || (entry.thumb && req.thumb ? isShotCut(entry.thumb, req.thumb) : false);
        const near = Boolean(entry.masks && entry.features && !cutNow && sameDims && req.sec >= entry.sec && (req.sec - entry.sec) <= MAX_FRAME_STEP);

        const nextMasks = smoothRgba(masksSlice, near ? entry.masks : null);
        const nextFeat = smoothRgba(featSlice, near ? entry.features : null);
        const nextLuma = res.hairLuma == null
          ? (near ? entry.hairLuma : null)
          : (near && entry.hairLuma != null ? entry.hairLuma * (1 - EMA_ALPHA) + res.hairLuma * EMA_ALPHA : res.hairLuma);

        entry.frameKey = req.frameKey;
        entry.pendingKey = null;
        entry.failedKey = null;
        entry.sec = req.sec;
        entry.W = req.W;
        entry.H = req.H;
        entry.width = res.width;
        entry.height = res.height;
        entry.masks = nextMasks;
        entry.features = nextFeat;
        entry.hasFace = Boolean(res.hasFace);
        entry.faceCoverage = Number.isFinite(+res.faceCoverage) ? +res.faceCoverage : 0;
        entry.hairCoverage = Number.isFinite(+res.hairCoverage) ? +res.hairCoverage : 0;
        entry.hairLuma = Number.isFinite(+nextLuma) ? +nextLuma : null;
        entry.faceBox = Array.isArray(res.faceBox) && res.faceBox.length === 4 ? res.faceBox : null;
        entry.backend = res.backend || _backend;
        entry.thumb = req.thumb;
        entry.lastCut = false;
        entry.version++;
        entry.used = ++this._tick;

        sweepLRU(this.entries, MAX_ENTRIES);
        emitFrameReady();
      })
      .catch((err) => {
        if (this._disposed) return;
        const entry = this.entries.get(req.clipId);
        if (entry && entry.pendingKey === req.frameKey) {
          entry.pendingKey = null;
          entry.failedKey = req.frameKey;
        }
        const msg = err?.message || String(err || '');
        if (/unavailable|not\s+found|missing\s+model/i.test(msg)) {
          _state = 'failed';
          _error = msg || 'Semantic face parsing failed.';
          emitState();
        }
      })
      .finally(() => {
        this._inFlight = false;
        if (!this._disposed && this._pending) {
          this._pump();
        }
      });
  }

  sweep(maxEntries = MAX_ENTRIES) {
    sweepLRU(this.entries, maxEntries);
  }

  dispose() {
    this._disposed = true;
    this._pending = null;
    this.entries.clear();
  }
}

export function createFaceParseCache() {
  return new FaceParseCache();
}
