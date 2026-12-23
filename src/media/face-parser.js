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

const DETECT_SIDE = 640;
const MIN_ROI_SIDE = 128;
const ROI_PAD = 2.1;
const MAX_DETECT_FACES = 3;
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
const _detectedBoxes = new Map(); // clipId -> [{ box: [x,y,w,h], score, kps }]

/** Latest YuNet normalized face boxes (0..1) cached for a clip, or []. */
export function getDetectedFaceBoxes(clipId) {
  return clipId ? (_detectedBoxes.get(clipId) || []) : [];
}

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

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

function drawUprightRect(ctx, src, w, h, crop = null, srcH = 0) {
  ctx.save();
  ctx.clearRect(0, 0, w, h);
  const flipped = typeof ImageBitmap !== 'undefined' && src instanceof ImageBitmap;
  if (flipped) {
    ctx.translate(0, h);
    ctx.scale(1, -1);
  }
  try {
    if (crop) {
      const actualW = src?.displayWidth || src?.codedWidth || src?.width || src?.naturalWidth || src?.videoWidth || 0;
      const actualH = src?.displayHeight || src?.codedHeight || src?.height || src?.naturalHeight || src?.videoHeight || srcH || 0;
      const scaleX = actualW && srcH && actualH !== srcH ? actualW / ((srcH * actualW) / actualH) : 1;
      const scaleY = actualH && srcH ? actualH / srcH : 1;
      let sx = crop[0] * scaleX;
      let sy = crop[1] * scaleY;
      let sw = crop[2] * scaleX;
      let sh = crop[3] * scaleY;
      if (actualW > 0) {
        sx = clamp(sx, 0, Math.max(0, actualW - 1));
        sw = clamp(sw, 1, Math.max(1, actualW - sx));
      }
      if (actualH > 0) {
        sy = clamp(sy, 0, Math.max(0, actualH - 1));
        sh = clamp(sh, 1, Math.max(1, actualH - sy));
      }
      ctx.drawImage(src, sx, flipped ? Math.max(0, actualH - sy - sh) : sy, sw, sh, 0, 0, w, h);
    } else {
      ctx.drawImage(src, 0, 0, w, h);
    }
    return true;
  } catch {
    return false;
  } finally {
    ctx.restore();
  }
}

function normalizeDetectedFaces(rawFaces) {
  if (!Array.isArray(rawFaces) || !rawFaces.length) return [];
  const valid = [];
  for (const f of rawFaces) {
    const b = f?.box;
    if (!Array.isArray(b) || b.length !== 4) continue;
    const x = +b[0];
    const y = +b[1];
    const w = +b[2];
    const h = +b[3];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) continue;
    if (w <= 0 || h <= 0) continue;
    valid.push({
      box: [x, y, w, h],
      score: Number.isFinite(+f.score) ? +f.score : 0,
      kps: Array.isArray(f.kps) ? f.kps : undefined,
    });
  }
  valid.sort((a, b) => (b.box[2] * b.box[3]) - (a.box[2] * a.box[3]));
  return valid.slice(0, MAX_DETECT_FACES);
}

/** Square source-pixel ROI [rx, ry, side, side] around a normalized YuNet box [bx, by, bw, bh]. */
export function computeSquareRoi(box, W, H, pad = ROI_PAD) {
  const minDim = Math.max(1, Math.min(W, H));
  const minSide = Math.min(MIN_ROI_SIDE, minDim);
  const rawSide = Math.round(Math.max(box[2] * W, box[3] * H) * pad);
  const side = clamp(rawSide, minSide, minDim);
  const cx = (box[0] + box[2] * 0.5) * W;
  const cy = (box[1] + box[3] * 0.48) * H;
  const rx = Math.round(clamp(cx - side * 0.5, 0, Math.max(0, W - side)));
  const ry = Math.round(clamp(cy - side * 0.5, 0, Math.max(0, H - side)));
  return [rx, ry, side, side];
}

function roiToParseRect(roi, W, H) {
  if (!Array.isArray(roi) || roi.length !== 4) return null;
  const [x0, y0, x1, y1] = roi.map(Number);
  if (![x0, y0, x1, y1].every(Number.isFinite) || x1 <= x0 || y1 <= y0) return null;
  return [x0 * W, y0 * H, (x1 - x0) * W, (y1 - y0) * H];
}

function rectsClose(a, b, tol = 2) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== 4 || b.length !== 4) return false;
  return Math.abs(a[0] - b[0]) <= tol
    && Math.abs(a[1] - b[1]) <= tol
    && Math.abs(a[2] - b[2]) <= tol
    && Math.abs(a[3] - b[3]) <= tol;
}

function grabThumb(ctx, canvas, srcCanvas, srcW = FACE_PARSE_SIZE, srcH = FACE_PARSE_SIZE) {
  if (!ctx || !canvas || !srcCanvas) return null;
  try {
    ctx.clearRect(0, 0, THUMB_SIDE, THUMB_SIDE);
    ctx.drawImage(srcCanvas, 0, 0, srcW, srcH, 0, 0, THUMB_SIDE, THUMB_SIDE);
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
    this.detectInput = null;
    this.detectCtx = null;
    this.thumbCanvas = null;
    this.thumbCtx = null;
    this._tick = 0;
    this._inFlight = false;
    this._pending = null;
    this._disposed = false;
  }

  get(layer, info) {
    if (this._disposed || !layer?.clip || !info?.source) return null;
    const api = getApi();
    if (!api || !faceParseAvailable()) return null;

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

    const hasDetect = typeof api.detect === 'function';
    let detRgba = null;
    let dw = 0;
    let dh = 0;
    let rgba = null;
    let thumb = null;

    if (hasDetect) {
      const k = Math.min(1, DETECT_SIDE / Math.max(W, H));
      dw = Math.max(16, Math.round(W * k));
      dh = Math.max(16, Math.round(H * k));
      detRgba = this._extractDetectRgba(info.source, dw, dh);
      if (!detRgba) return null;
      thumb = this._extractThumb(this.detectInput, dw, dh);
    } else {
      rgba = this._extractRgba(info.source);
      if (!rgba) return null;
      thumb = this._extractThumb(this.input, FACE_PARSE_SIZE, FACE_PARSE_SIZE);
    }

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
        parseRect: null,
        detectedBoxes: [],
        backend: null,
        thumb: null,
        lastCut: false,
        version: 0,
        used: 0,
      };
      this.entries.set(clipId, e);
    }

    if (cut) {
      _detectedBoxes.delete(clipId);
      e.detectedBoxes = [];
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
      source: info.source,
      hasDetect,
      detRgba,
      dw,
      dh,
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

  _extractDetectRgba(src, dw, dh) {
    if (!this.detectInput) {
      this.detectInput = makeCanvas(dw, dh);
      this.detectCtx = this.detectInput.getContext('2d', { willReadFrequently: true });
    } else if (this.detectInput.width !== dw || this.detectInput.height !== dh) {
      this.detectInput.width = dw;
      this.detectInput.height = dh;
    }
    if (!this.detectCtx) return null;
    if (!drawUprightRect(this.detectCtx, src, dw, dh)) return null;
    try {
      const img = this.detectCtx.getImageData(0, 0, dw, dh);
      if (!img?.data || img.data.length !== dw * dh * 4) return null;
      return new Uint8Array(img.data);
    } catch {
      return null;
    }
  }

  _extractRoiRgba(src, rect, srcH) {
    if (!this.input) {
      this.input = makeCanvas(FACE_PARSE_SIZE, FACE_PARSE_SIZE);
      this.ctx = this.input.getContext('2d', { willReadFrequently: true });
    }
    if (!this.ctx) return null;
    if (!drawUprightRect(this.ctx, src, FACE_PARSE_SIZE, FACE_PARSE_SIZE, rect, srcH)) return null;
    try {
      const img = this.ctx.getImageData(0, 0, FACE_PARSE_SIZE, FACE_PARSE_SIZE);
      if (!img?.data || img.data.length !== FACE_PARSE_SIZE * FACE_PARSE_SIZE * 4) return null;
      return new Uint8Array(img.data);
    } catch {
      return null;
    }
  }

  _extractRgba(src) {
    return this._extractRoiRgba(src, null, 0);
  }

  _extractThumb(srcCanvas, srcW, srcH) {
    if (!srcCanvas) return null;
    if (!this.thumbCanvas) {
      this.thumbCanvas = makeCanvas(THUMB_SIDE, THUMB_SIDE);
      this.thumbCtx = this.thumbCanvas.getContext('2d', { willReadFrequently: true });
    }
    return grabThumb(this.thumbCtx, this.thumbCanvas, srcCanvas, srcW, srcH);
  }

  async _runRequest(api, req) {
    let detectedBoxes = [];
    let parseRectOut = null;
    let runPayload;

    if (req.hasDetect) {
      const detRes = await api.detect({
        rgba: req.detRgba,
        width: req.dw,
        height: req.dh,
      });
      if (this._disposed) return;
      const entry = this.entries.get(req.clipId);
      if (!entry || entry.pendingKey !== req.frameKey) return;

      detectedBoxes = normalizeDetectedFaces(detRes?.faces);
      entry.detectedBoxes = detectedBoxes;
      _detectedBoxes.set(req.clipId, detectedBoxes);

      if (detectedBoxes.length > 0) {
        const roiRect = computeSquareRoi(detectedBoxes[0].box, req.W, req.H);
        const roiRgba = this._extractRoiRgba(req.source, roiRect, req.H);
        if (roiRgba) {
          parseRectOut = roiRect;
          runPayload = {
            rgba: roiRgba,
            width: FACE_PARSE_SIZE,
            height: FACE_PARSE_SIZE,
            size: FACE_PARSE_SIZE,
            roi: [0, 0, 1, 1],
          };
        }
      }
      if (!runPayload) {
        // No YuNet box (e.g. extreme profile / back of head) or ROI extraction failed: send aspect-preserved frame.
        runPayload = {
          rgba: req.detRgba,
          width: req.dw,
          height: req.dh,
          size: req.size,
        };
      }
    } else {
      runPayload = {
        rgba: req.rgba,
        width: req.width,
        height: req.height,
        size: req.size,
      };
    }

    const res = await api.run(runPayload);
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

    const nextParseRect = parseRectOut || roiToParseRect(res.roi, req.W, req.H) || [0, 0, req.W, req.H];
    const masksSlice = masksIn.length === expectedLen ? masksIn : masksIn.subarray(0, expectedLen);
    const featSlice = featIn.length === expectedLen ? featIn : featIn.subarray(0, expectedLen);
    const sameDims = entry.width === res.width && entry.height === res.height && entry.W === req.W && entry.H === req.H;
    const sameRect = rectsClose(entry.parseRect, nextParseRect);
    const cutNow = req.cut || (entry.thumb && req.thumb ? isShotCut(entry.thumb, req.thumb) : false);
    const near = Boolean(
      entry.masks
      && entry.features
      && !cutNow
      && sameDims
      && sameRect
      && req.sec >= entry.sec
      && (req.sec - entry.sec) <= MAX_FRAME_STEP,
    );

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
    entry.parseRect = nextParseRect;
    entry.detectedBoxes = req.hasDetect ? detectedBoxes : (Array.isArray(res.detectedBoxes) ? normalizeDetectedFaces(res.detectedBoxes) : []);
    if (entry.detectedBoxes.length) {
      _detectedBoxes.set(req.clipId, entry.detectedBoxes);
    } else if (req.hasDetect) {
      _detectedBoxes.delete(req.clipId);
    }
    entry.backend = res.backend || _backend;
    entry.thumb = req.thumb;
    entry.lastCut = false;
    entry.version++;
    entry.used = ++this._tick;

    sweepLRU(this.entries, MAX_ENTRIES);
    emitFrameReady();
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
      .then(() => this._runRequest(api, req))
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
    for (const id of this.entries.keys()) _detectedBoxes.delete(id);
    this.entries.clear();
  }
}

export function createFaceParseCache() {
  return new FaceParseCache();
}
