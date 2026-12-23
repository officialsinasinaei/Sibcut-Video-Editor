/**
 * Compositor side of the face and hair tools (model/retouch.js): finds the
 * face landmarks (with blendshapes & 3D pose) and hair matte of the frame a
 * layer is showing, keeps them per clip with shot-cut detection and LRU
 * eviction, and binds what LAYER_FS needs:
 *  - face shape: warp handles in a small float texture (WARP_UNIT, RGBA32F with RGBA16F fallback)
 *  - skin fixes: region masks around the faces (FACE_MASK_UNIT)
 *  - hair color: the hair matte of a clamped square around the heads (HAIR_UNIT)
 *  - makeup + eyes: color and sculpt/sclera/iris masks (MAKEUP_UNIT, SCULPT_UNIT)
 * Body shape has its own landmarks (engine/body-render.js).
 */
import { detectFacesRich, faceModelReady, faceModelState, onFaceModelChange, MAX_FACES } from '../media/face-landmarks.js';
import { HAIR_SIZE, segmentHair, hairModelReady, hairModelState, onHairModelChange } from '../media/hair-segmenter.js';
import {
  faceParseState, faceParseAvailable, faceParseReady, onFaceParseChange, onFaceParseFrameReady, createFaceParseCache,
  getDetectedFaceBoxes,
} from '../media/face-parser.js';
import { trackFaces, warpPlan, packHandles, faceMasks, faceWidth, spotRadius, hairRegion } from './face-geometry.js';
import { stabilizeBytes } from '../model/cutout.js';
import { makeupMasks } from './makeup-geometry.js';
import { poseModelReady, onPoseModelChange } from '../media/pose-landmarks.js';
import { retouchAmounts, faceShapeAmounts, skinFixAmounts, hairColorOn, faceModelsFor, makeupAmounts } from '../model/retouch.js';
import { allClipsDeep } from '../model/compound.js';
import { makeCanvas } from '../lib/canvas.js';

export const FACE_MASK_UNIT = 8;
export const HAIR_UNIT = 9;
export const WARP_UNIT = 10;
export const MAKEUP_UNIT = 12;
export const SCULPT_UNIT = 13;
export const FACE_PARSE_UNIT = 14;
export const FACE_FEAT_UNIT = 15;

/** Longest side of the picture the face model is given. */
const DETECT_SIDE = 640;
/** Square side range for cropped MediaPipe FaceLandmarker runs guided by YuNet boxes. */
const CROP_DETECT_MIN = 256;
const CROP_DETECT_MAX = 512;
const CROP_DETECT_PAD = 1.8;
/** Tiny canvas side used for zero-stall hair mean luminance & shot-cut thumb. */
const LUMA_SIDE = 64;
const THUMB_SIDE = 8;
const SHOT_CUT_DIFF = 0.14;
const MAX_CACHE_ENTRIES = 12;

const clamp01 = (v) => Math.min(1, Math.max(0, Number.isFinite(+v) ? +v : 0));

/* Retouch detection status emitter (shared contract with UI) ---------------- */

const _detections = new Map(); // clipId -> { faces, capped, hasHair, parseHasFace, parseState, faceModelState, at }
const _detectionListeners = new Set();

function setRetouchDetection(clipId, faces, hasHair, extra = {}) {
  if (!clipId) return;
  const capped = faces >= MAX_FACES;
  const parseHasFace = Boolean(extra.parseHasFace);
  const parseState = extra.parseState ?? faceParseState();
  const fmState = extra.faceModelState ?? faceModelState();
  const prev = _detections.get(clipId);
  if (
    prev
    && prev.faces === faces
    && prev.capped === capped
    && prev.hasHair === hasHair
    && prev.parseHasFace === parseHasFace
    && prev.parseState === parseState
    && prev.faceModelState === fmState
  ) return;
  const next = { faces, capped, hasHair, parseHasFace, parseState, faceModelState: fmState, at: Date.now() };
  _detections.set(clipId, next);
  for (const fn of _detectionListeners) {
    try { fn(clipId, next); } catch { /* ignore listener errors */ }
  }
}

/** Latest face/hair detection snapshot for a clip, or null if never run. */
export function getRetouchDetection(clipId) {
  return _detections.get(clipId) || null;
}

/** Subscribe to retouch detection updates: fn(clipId, status). Returns unsubscribe. */
export function onRetouchDetection(fn) {
  _detectionListeners.add(fn);
  return () => _detectionListeners.delete(fn);
}

/* Frame helpers -------------------------------------------------------------- */

/** The source time of a layer and a key that changes with the frame it shows. */
export function frameOf(layer, info) {
  const src = info.source;
  const sec = typeof info.mediaTime === 'number'
    ? info.mediaTime
    : typeof src?.__rvfcTime === 'number'
      ? src.__rvfcTime
      : typeof src?.currentTime === 'number'
        ? src.currentTime
        : (layer.sourceTime || 0) / 1e6;
  return { sec, key: `${info.key}|${info.version ?? ''}|${info.dynamic ? sec.toFixed(4) : ''}|${layer.sourceTime || 0}` };
}

/**
 * Draw a frame upright into a 2D context of size w x h, the whole frame or
 * the part crop = [x, y, w, h] of it (source pixels, y down; srcH is the
 * frame's logical height). Bitmaps reach the compositor upside down (WebGL
 * ignores UNPACK_FLIP_Y for them) and are turned back here using actual
 * backing source dimensions when available.
 */
export function drawUpright(g, src, w, h, crop = null, srcH = 0) {
  g.save();
  g.clearRect(0, 0, w, h);
  const flipped = typeof ImageBitmap !== 'undefined' && src instanceof ImageBitmap;
  if (flipped) {
    g.translate(0, h);
    g.scale(1, -1);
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
        sx = Math.max(0, Math.min(actualW - 1, sx));
        sw = Math.max(1, Math.min(actualW - sx, sw));
      }
      if (actualH > 0) {
        sy = Math.max(0, Math.min(actualH - 1, sy));
        sh = Math.max(1, Math.min(actualH - sy, sh));
      }
      g.drawImage(src, sx, flipped ? Math.max(0, actualH - sy - sh) : sy, sw, sh, 0, 0, w, h);
    } else {
      g.drawImage(src, 0, 0, w, h);
    }
    return true;
  } catch {
    return false;
  } finally {
    g.restore();
  }
}

/** Tiny 8x8 grayscale thumbnail for cheap shot-cut detection. */
function grabThumb(ctx, canvas, outBuf, srcCtx, srcW, srcH) {
  if (!ctx || !canvas || srcW <= 0 || srcH <= 0) return null;
  ctx.drawImage(srcCtx.canvas, 0, 0, srcW, srcH, 0, 0, THUMB_SIDE, THUMB_SIDE);
  const data = ctx.getImageData(0, 0, THUMB_SIDE, THUMB_SIDE).data;
  const buf = outBuf || new Uint8Array(THUMB_SIDE * THUMB_SIDE);
  for (let i = 0, n = THUMB_SIDE * THUMB_SIDE; i < n; i++) {
    const o = i * 4;
    buf[i] = Math.round(0.2126 * data[o] + 0.7152 * data[o + 1] + 0.0722 * data[o + 2]);
  }
  return buf;
}

function isShotCut(prev, next) {
  if (!prev || !next || prev.length !== next.length) return false;
  let sum = 0;
  for (let i = 0; i < prev.length; i++) sum += Math.abs(prev[i] - next[i]);
  return (sum / (prev.length * 255)) > SHOT_CUT_DIFF;
}

/** Whether a project uses the face, hair or pose model, by model. */
export function faceModelsIn(project) {
  const out = { face: false, hair: false, pose: false };
  for (const c of allClipsDeep({ tracks: project?.tracks || [] }, { includeDisabled: false })) {
    const n = faceModelsFor(c);
    out.face ||= n.face;
    out.hair ||= n.hair;
    out.pose ||= n.pose;
  }
  return out;
}

/** Load the face, hair and pose models a project needs. Resolves to whether they can render. opts as for ready(). */
export async function ensureFaceModels(project, opts) {
  const n = faceModelsIn(project);
  const wantParse = faceParseAvailable() && (n.face || n.hair);
  const ok = await Promise.all([
    n.face ? faceModelReady(opts) : true,
    n.hair ? hairModelReady(opts) : true,
    n.pose ? poseModelReady(opts) : true,
    wantParse ? faceParseReady(opts) : true,
  ]);
  return ok.every(Boolean);
}

/** Call fn whenever the face, hair, pose or semantic face-parse model finishes loading or delivers a new frame mask. */
export function onFaceModelsReady(fn) {
  const offs = [
    ...[onFaceModelChange, onHairModelChange, onPoseModelChange, onFaceParseChange].map((on) => on((s) => s === 'ready' && fn())),
    onFaceParseFrameReady(fn),
  ];
  return () => offs.forEach((off) => off());
}

/* Float-to-half helper for RGBA16F warp texture fallback ------------------- */

const _f32 = new Float32Array(1);
const _u32 = new Uint32Array(_f32.buffer);

function floatToHalf(val) {
  _f32[0] = val;
  const x = _u32[0];
  const sign = (x >> 16) & 0x8000;
  let exp = ((x >> 23) & 0xff) - 127 + 15;
  const mant = x & 0x007fffff;
  if (exp <= 0) return sign;
  if (exp >= 31) return sign | 0x7c00;
  return sign | (exp << 10) | (mant >> 13);
}

function packHalf(f32) {
  const out = new Uint16Array(f32.length);
  for (let i = 0; i < f32.length; i++) out[i] = floatToHalf(f32[i]);
  return out;
}

const _warpTexCaps = new WeakMap();

function uploadWarpTexture(comp, key, version, handles) {
  const gl = comp.gl;
  const f32 = packHandles(handles);
  const w = handles.length;
  let cap = _warpTexCaps.get(gl);
  if (!cap) {
    // Check RGBA32F once per GL context; fall back cleanly to RGBA16F if unsupported.
    cap = { mode: '32f' };
    _warpTexCaps.set(gl, cap);
  }
  if (cap.mode === '32f') {
    const t = rawTexture(comp, WARP_UNIT, key, version, w, 3, gl.RGBA32F, gl.RGBA, gl.FLOAT, f32, gl.NEAREST);
    if (gl.getError && gl.getError() !== gl.NO_ERROR) {
      cap.mode = '16f';
      comp.textures.delete(key);
    } else {
      return t;
    }
  }
  if (cap.mode === '16f') {
    const u16 = packHalf(f32);
    const t = rawTexture(comp, WARP_UNIT, key, version, w, 3, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, u16, gl.NEAREST);
    if (gl.getError && gl.getError() !== gl.NO_ERROR) {
      cap.mode = 'none';
      comp.textures.delete(key);
      console.warn('Face warp float textures are unavailable on this GPU.');
      return null;
    }
    return t;
  }
  return null;
}

/* Caches with shot-cut detection & LRU eviction ----------------------------- */

function sweepLRU(map, maxEntries) {
  if (map.size <= maxEntries) return;
  const items = [...map.entries()].sort((a, b) => (a[1].used || 0) - (b[1].used || 0));
  const drop = map.size - maxEntries;
  for (let i = 0; i < drop; i++) map.delete(items[i][0]);
}

function selectFaces(faces, metas, which) {
  if (which === 'largest' && faces.length > 1) {
    let best = 0;
    let bestW = faceWidth(faces[0]);
    for (let i = 1; i < faces.length; i++) {
      const w = faceWidth(faces[i]);
      if (w > bestW) { bestW = w; best = i; }
    }
    return { faces: [faces[best]], metas: metas ? [metas[best]] : null };
  }
  return { faces, metas };
}

/** Landmarks per clip: the frame they were found on and the faces, steadied with One-Euro filtering. */
export class FaceCache {
  constructor() {
    this.entries = new Map();
    this.input = null;
    this.ctx = null;
    this.cropInput = null;
    this.cropCtx = null;
    this.thumbCanvas = null;
    this.thumbCtx = null;
    this._tick = 0;
  }

  /** Faces (source pixels) on the frame of a layer, or null while the model loads. */
  get(layer, info, detectedBoxes = null) {
    if (faceModelState() !== 'ready') {
      faceModelReady();
      return null;
    }
    const { sec, key } = frameOf(layer, info);
    const hasHints = Array.isArray(detectedBoxes) && detectedBoxes.length > 0;
    let e = this.entries.get(layer.clip.id);
    if (e && e.frameKey === key && !(e.faces.length === 0 && hasHints && !e.usedHints)) {
      e.used = ++this._tick;
      return e;
    }
    const W = info.width || layer.width || 1;
    const H = info.height || layer.height || 1;
    const detected = this._detect(info.source, W, H, hasHints ? detectedBoxes : null);
    if (!detected) return null;
    const { rich, thumb, usedHints } = detected;
    const cut = e ? isShotCut(e.thumb, thumb) : false;
    // Strictly forward continuity only (never hold future faces on backward scrub or blend across shot cuts).
    const near = e && !cut && e.W === W && e.H === H && sec >= e.sec && (sec - e.sec) <= 0.25;
    const dt = near ? sec - e.sec : 0;
    const foundPts = rich.map((r) => r.pts);
    const foundMeta = rich.map((r) => r.meta);
    const tracks = trackFaces(near ? e.tracks : null, foundPts, sec, dt, foundMeta);
    if (!e) {
      e = { version: 0, masks: null, masksFor: '', makeup: null, makeupFor: '', plan: null, planFor: '', planVersion: 0, thumb: null, used: 0, usedHints: false };
      this.entries.set(layer.clip.id, e);
    }
    Object.assign(e, {
      frameKey: key,
      sec,
      W,
      H,
      tracks,
      faces: tracks.map((t) => t.pts),
      metas: tracks.map((t) => t.meta || null),
      thumb,
      usedHints: Boolean(usedHints),
      used: ++this._tick,
    });
    e.version++;
    sweepLRU(this.entries, MAX_CACHE_ENTRIES);
    return e;
  }

  _detectCropped(src, W, H, boxes) {
    const out = [];
    const seen = [];
    const minDim = Math.max(1, Math.min(W, H));
    const minSide = Math.min(128, minDim);
    const sorted = boxes
      .filter((b) => Array.isArray(b?.box) && b.box.length === 4 && b.box[2] > 0 && b.box[3] > 0)
      .slice()
      .sort((a, b) => (b.box[2] * b.box[3]) - (a.box[2] * a.box[3]))
      .slice(0, MAX_FACES);

    for (const item of sorted) {
      const [bx, by, bw, bh] = item.box;
      const side = Math.min(minDim, Math.max(minSide, Math.round(Math.max(bw * W, bh * H) * CROP_DETECT_PAD)));
      const cx = (bx + bw * 0.5) * W;
      const cy = (by + bh * 0.5) * H;
      const rx = Math.round(Math.max(0, Math.min(W - side, cx - side * 0.5)));
      const ry = Math.round(Math.max(0, Math.min(H - side, cy - side * 0.5)));
      const cs = Math.min(CROP_DETECT_MAX, Math.max(CROP_DETECT_MIN, side));
      if (!this.cropInput) {
        this.cropInput = makeCanvas(cs, cs);
        this.cropCtx = this.cropInput.getContext('2d', { willReadFrequently: true });
      } else if (this.cropInput.width !== cs || this.cropInput.height !== cs) {
        this.cropInput.width = cs;
        this.cropInput.height = cs;
      }
      if (!this.cropCtx || !drawUpright(this.cropCtx, src, cs, cs, [rx, ry, side, side], H)) continue;
      let rich;
      try {
        rich = detectFacesRich(this.cropInput);
      } catch (err) {
        console.error(err);
        continue;
      }
      if (!rich || !rich.length) continue;
      // Pick the landmark set closest to the crop center (avoids grabbing a bystander in the margin).
      let best = rich[0];
      let bestD2 = Infinity;
      for (const r of rich) {
        const mx = r.pts[2] - 0.5;
        const my = r.pts[3] - 0.5;
        const d2 = mx * mx + my * my;
        if (d2 < bestD2) {
          bestD2 = d2;
          best = r;
        }
      }
      const f = best.pts;
      let sx = 0;
      let sy = 0;
      const n = f.length / 2;
      for (let i = 0; i < f.length; i += 2) {
        f[i] = rx + f[i] * side;
        f[i + 1] = ry + f[i + 1] * side;
        sx += f[i];
        sy += f[i + 1];
      }
      const fcx = sx / Math.max(1, n);
      const fcy = sy / Math.max(1, n);
      if (seen.some((p) => Math.hypot(p[0] - fcx, p[1] - fcy) < side * 0.35)) continue;
      seen.push([fcx, fcy]);
      out.push(best);
    }
    return out;
  }

  _detect(src, W, H, detectedBoxes = null) {
    let thumb = null;
    try {
      if (!this.thumbCanvas) {
        this.thumbCanvas = makeCanvas(THUMB_SIDE, THUMB_SIDE);
        this.thumbCtx = this.thumbCanvas.getContext('2d', { willReadFrequently: true });
      }
    } catch {
      this.thumbCanvas = null;
      this.thumbCtx = null;
    }

    if (detectedBoxes && detectedBoxes.length > 0) {
      const croppedRich = this._detectCropped(src, W, H, detectedBoxes);
      if (croppedRich.length > 0) {
        try {
          if (this.thumbCtx && drawUpright(this.thumbCtx, src, THUMB_SIDE, THUMB_SIDE)) {
            const data = this.thumbCtx.getImageData(0, 0, THUMB_SIDE, THUMB_SIDE).data;
            thumb = new Uint8Array(THUMB_SIDE * THUMB_SIDE);
            for (let i = 0, n = THUMB_SIDE * THUMB_SIDE; i < n; i++) {
              const o = i * 4;
              thumb[i] = Math.round(0.2126 * data[o] + 0.7152 * data[o + 1] + 0.0722 * data[o + 2]);
            }
          }
        } catch {
          thumb = null;
        }
        return { rich: croppedRich, thumb, usedHints: true };
      }
    }

    const k = Math.min(1, DETECT_SIDE / Math.max(W, H));
    const w = Math.max(16, Math.round(W * k));
    const h = Math.max(16, Math.round(H * k));
    if (!this.input) {
      this.input = makeCanvas(w, h);
      this.ctx = this.input.getContext('2d', { willReadFrequently: true });
    }
    if (this.input.width !== w || this.input.height !== h) Object.assign(this.input, { width: w, height: h });
    if (!drawUpright(this.ctx, src, w, h)) return null;
    let rich;
    try {
      rich = detectFacesRich(this.input);
    } catch (err) {
      console.error(err);
      return null;
    }
    if (!rich) return null;
    for (const r of rich) {
      const f = r.pts;
      for (let i = 0; i < f.length; i += 2) {
        f[i] *= W;
        f[i + 1] *= H;
      }
    }
    try {
      thumb = grabThumb(this.thumbCtx, this.thumbCanvas, null, this.ctx, w, h);
    } catch {
      thumb = null;
    }
    return { rich, thumb, usedHints: Boolean(detectedBoxes?.length) };
  }

  /** Region masks of the skin fixes for an entry (cached per frame + target). */
  masks(e, which = 'all') {
    const k = `${e.version}|${which}`;
    if (e.masksFor !== k) {
      const sel = selectFaces(e.faces, e.metas, which);
      e.masks = faceMasks(sel.faces, e.W, e.H);
      e.masksFor = k;
    }
    return e.masks;
  }

  /** Makeup + blink-gated eye region masks for an entry (cached per frame + target). */
  makeup(e, which = 'all') {
    const k = `${e.version}|${which}`;
    if (e.makeupFor !== k) {
      const sel = selectFaces(e.faces, e.metas, which);
      e.makeup = makeupMasks(sel.faces, e.W, e.H, { metas: sel.metas });
      e.makeupFor = k;
    }
    return e.makeup;
  }

  /** Warp plan of an entry for the clip's face shape. */
  plan(e, amounts, which) {
    const k = `${e.version}|${which}|${Object.values(amounts).join(',')}`;
    if (e.planFor !== k) {
      e.plan = warpPlan(e.faces, amounts, which, MAX_FACES, e.metas);
      e.planFor = k;
      e.planVersion++;
    }
    return e.plan;
  }

  sweep(maxEntries = MAX_CACHE_ENTRIES) {
    sweepLRU(this.entries, maxEntries);
  }

  dispose() {
    this.entries.clear();
  }
}

/**
 * Hair mattes per clip over a clamped square around the heads, steadied
 * between neighbouring frames with 5x5 spatial motion-adaptive EMA, using a
 * tiny 64x64 canvas for alpha-aware mean luminance (eliminates 512x512 GPU stall).
 */
export class HairCache {
  constructor() {
    this.entries = new Map();
    this.input = null;
    this.ctx = null;
    this.lumaCanvas = null;
    this.lumaCtx = null;
    this._tick = 0;
  }

  /** Hair matte for a layer whose frame shows `faces` (source pixels), or null. */
  get(layer, info, faces, srcW, srcH) {
    if (hairModelState() !== 'ready') {
      hairModelReady();
      return null;
    }
    const rect = hairRegion(faces, srcW, srcH);
    if (!rect) return null;
    const { sec, key } = frameOf(layer, info);
    const frameKey = `${key}|${rect.join(',')}`;
    let e = this.entries.get(layer.clip.id);
    if (e && e.frameKey === frameKey) {
      e.used = ++this._tick;
      return e;
    }
    if (!this.input) {
      this.input = makeCanvas(HAIR_SIZE, HAIR_SIZE);
      this.ctx = this.input.getContext('2d', { willReadFrequently: true });
    }
    if (!drawUpright(this.ctx, info.source, HAIR_SIZE, HAIR_SIZE, rect, srcH)) return null;
    let m;
    try {
      const scratch = e?.scratch && e.scratch.length === HAIR_SIZE * HAIR_SIZE ? e.scratch : null;
      m = segmentHair(this.input, scratch);
    } catch (err) {
      console.error(err);
      return null;
    }
    if (!m) return null;
    // Swap double-buffer so previous stabilized `raw` is untouched during spatial 5x5 EMA.
    const nextRaw = e?.rawPrev && e.rawPrev.length === m.data.length ? e.rawPrev : new Uint8ClampedArray(m.data.length);
    nextRaw.set(m.data);
    const sameRect = e && e.rect && e.rect.join() === rect.join();
    const near = e && sec >= e.sec && (sec - e.sec) <= 0.25 && e.raw.length === nextRaw.length && sameRect;
    const raw = stabilizeBytes(nextRaw, near ? e.raw : null, 40, m.width, m.height);

    // Downsample to 64x64 before getImageData to avoid synchronous 512x512 GPU stall.
    let luma = null;
    try {
      if (!this.lumaCanvas) {
        this.lumaCanvas = makeCanvas(LUMA_SIDE, LUMA_SIDE);
        this.lumaCtx = this.lumaCanvas.getContext('2d', { willReadFrequently: true });
      }
      this.lumaCtx.clearRect(0, 0, LUMA_SIDE, LUMA_SIDE);
      this.lumaCtx.drawImage(this.input, 0, 0, LUMA_SIDE, LUMA_SIDE);
      const rgba = this.lumaCtx.getImageData(0, 0, LUMA_SIDE, LUMA_SIDE).data;
      luma = meanLuma(rgba, raw, LUMA_SIDE, LUMA_SIDE, m.width, m.height);
    } catch {
      luma = null;
    }

    if (!e) {
      e = { version: 0, scratch: null, rawPrev: null, used: 0 };
      this.entries.set(layer.clip.id, e);
    }
    const prevLuma = near ? e.luma : null;
    const oldRaw = e.raw || null;
    Object.assign(e, {
      frameKey,
      rect,
      sec,
      raw,
      rawPrev: oldRaw,
      scratch: m.data,
      w: m.width,
      h: m.height,
      luma: luma == null ? prevLuma ?? 0.25 : prevLuma == null ? luma : prevLuma * 0.7 + luma * 0.3,
      used: ++this._tick,
    });
    e.version++;
    sweepLRU(this.entries, MAX_CACHE_ENTRIES);
    return e;
  }

  sweep(maxEntries = MAX_CACHE_ENTRIES) {
    sweepLRU(this.entries, maxEntries);
  }

  dispose() {
    this.entries.clear();
  }
}

/**
 * Alpha-aware mean brightness (0..1) of the pixels a matte covers, weighted
 * by it, or null when it covers next to nothing. Transparent / out-of-frame
 * pixels (rgba[i+3] < 128) are ignored so frame edges never bias hair luma.
 */
export function meanLuma(rgba, matte, w, h, mw, mh) {
  let sum = 0;
  let wsum = 0;
  const stepY = mh > 128 ? 4 : 2;
  const stepX = mw > 128 ? 4 : 2;
  for (let y = 0; y < mh; y += stepY) {
    const sy = Math.min(h - 1, Math.floor(((y + 0.5) * h) / mh));
    for (let x = 0; x < mw; x += stepX) {
      const a = matte[y * mw + x];
      if (a < 64) continue;
      const sx = Math.min(w - 1, Math.floor(((x + 0.5) * w) / mw));
      const i = (sy * w + sx) * 4;
      if (rgba[i + 3] < 128) continue;
      sum += a * (0.2126 * rgba[i] + 0.7152 * rgba[i + 1] + 0.0722 * rgba[i + 2]);
      wsum += a;
    }
  }
  return wsum > 255 * 10 ? sum / wsum / 255 : null;
}

/**
 * Upload (or reuse) a texture from raw data, kept with the compositor's
 * textures. Keeps `comp._bound2d[unit]` in sync so raw binds never leave
 * stale entries for `_bindTex()` on the same unit.
 */
export function rawTexture(comp, unit, key, version, w, h, internal, format, type, data, filter) {
  const gl = comp.gl;
  gl.activeTexture(gl.TEXTURE0 + unit);
  let t = comp.textures.get(key);
  if (!t) {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    t = { tex, version: null, w: 0, h: 0, used: 0 };
    comp.textures.set(key, t);
  }
  gl.bindTexture(gl.TEXTURE_2D, t.tex);
  if (comp._bound2d) comp._bound2d[unit] = t.tex;
  if (t.version !== version) {
    comp._rawUpload(() => {
      if (t.w === w && t.h === h && t.internal === internal && t.format === format && t.type === type) {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, format, type, data);
      } else {
        gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, format, type, data);
      }
    });
    Object.assign(t, { version, w, h, internal, format, type });
  }
  t.used = comp.frame;
  gl.activeTexture(gl.TEXTURE0);
  if (comp._activeUnit !== undefined) comp._activeUnit = 0;
  return t;
}

const hexRgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);

/** Set the face shape, skin fix, eye clarity, makeup, hair color, and master/bypass uniforms of the layer program. */
export function bindFaceLayer(comp, p, layer, info) {
  const gl = comp.gl;
  const media = layer.kind === 'media' && layer.clip && info?.source;
  const ret = media ? layer.retouch : null;
  const master = ret?.master !== undefined ? clamp01(ret.master / 100) : 1;
  const bypass = ret?.bypass || {};
  const allOff = Boolean(bypass.all) || master <= 0;
  const skinActive = !allOff && !bypass.skin;
  const shapeActive = !allOff && !bypass.faceShape;
  const makeupActive = !allOff && !bypass.makeup;
  const hairActive = !allOff && !bypass.hair;

  const porePreserve = clamp01((ret?.porePreserve ?? 0) / 100);
  const eyeWhiten = skinActive ? clamp01((ret?.eyeWhiten ?? 0) / 100) * master : 0;
  const eyeSparkle = skinActive ? clamp01((ret?.eyeSparkle ?? 0) / 100) * master : 0;
  const wantEyes = eyeWhiten > 0 || eyeSparkle > 0;

  const shapeRaw = media && shapeActive ? faceShapeAmounts(layer.faceShape) : null;
  const shape = shapeRaw ? Object.fromEntries(Object.entries(shapeRaw).map(([k, v]) => [k, v * master])) : null;
  const fixesRaw = media && skinActive ? skinFixAmounts(ret) : null;
  const fixes = fixesRaw ? fixesRaw.map((v) => v * master) : null;
  const paintRaw = media && makeupActive ? makeupAmounts(layer.makeup) : null;
  const paint = paintRaw ? { amounts: paintRaw.amounts.map((v) => v * master), colors: paintRaw.colors } : null;
  const hair = media && hairActive && hairColorOn(layer.hairColor);
  const wantSkin = Boolean(media && skinActive && retouchAmounts(ret));

  const skinTarget = ret?.skinTarget === 'largest' ? 'largest' : 'all';
  const makeupTarget = ret?.makeupTarget === 'largest' ? 'largest' : 'all';
  const hairTarget = layer.hairColor?.faces === 'largest' ? 'largest' : 'all';
  const hairShine = clamp01((layer.hairColor?.shine ?? 0) / 100);
  const hairRootFeather = clamp01((layer.hairColor?.rootFeather ?? 0) / 100);

  let faces = 0;
  let fixOn = 0;
  let makeupOn = 0;
  let eyeFxOn = 0;
  let hairOn = 0;
  let parseOn = 0;
  let faceMaskOn = 0;
  let makeupMaskOn = 0;
  let hairMaskOn = 0;
  let parseHasFace = false;
  let hasHair = false;

  const parseAvail = faceParseAvailable();
  const needAny = Boolean(wantSkin || shape || fixes || paint || wantEyes || hair);
  if (needAny) {
    const id = layer.clip.id;
    const srcW = info.width || layer.width || 1;
    const srcH = info.height || layer.height || 1;
    let pe = null;

    // Desktop BiSeNet 19-class semantic face parsing (zero RVM stall, pixel-exact masks).
    if (parseAvail) {
      const parseCache = comp.caches.get('faceParse', () => createFaceParseCache());
      pe = parseCache.get(layer, info);
      if (pe && pe.masks && pe.features) {
        rawTexture(comp, FACE_PARSE_UNIT, `faceParse:${id}`, pe.version, pe.width, pe.height, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, pe.masks, gl.LINEAR);
        rawTexture(comp, FACE_FEAT_UNIT, `faceFeat:${id}`, pe.version, pe.width, pe.height, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, pe.features, gl.LINEAR);
        parseOn = 1;
        parseHasFace = Boolean(pe.hasFace || pe.faceCoverage >= 0.004);
        const parseRect = Array.isArray(pe.parseRect) && pe.parseRect.length === 4 ? pe.parseRect : [0, 0, srcW, srcH];
        comp._set(p, 'u_srcSize', srcW, srcH);
        comp._set(p, 'u_parseRect', parseRect);
        const boxW = pe.faceBox ? Math.max(0.05, pe.faceBox[2] - pe.faceBox[0]) : 0.35;
        const parseSpotR = Math.max(3, Math.min(28, boxW * parseRect[2] * 0.02));
        comp._set(p, 'u_spotR', parseSpotR);

        if (fixes) {
          comp._set(p, 'u_faceFix', fixes);
          comp._set(p, 'u_lipColor', hexRgb(ret?.lipColor || '#b8434e'));
          fixOn = 1;
        }
        if (paint) {
          const [blush, shadow, liner, brows, contour, glow] = paint.colors.map(hexRgb);
          comp._set(p, 'u_makeup', paint.amounts.slice(0, 4));
          comp._set(p, 'u_sculpt', paint.amounts[4], paint.amounts[5]);
          comp._set(p, 'u_blushColor', blush);
          comp._set(p, 'u_shadowColor', shadow);
          comp._set(p, 'u_linerColor', liner);
          comp._set(p, 'u_browColor', brows);
          comp._set(p, 'u_contourColor', contour);
          comp._set(p, 'u_glowColor', glow);
          makeupOn = 1;
        }
        if (wantEyes) eyeFxOn = 1;
        if (hair) {
          comp._set(p, 'u_hairColor', hexRgb(layer.hairColor.color));
          comp._set(p, 'u_hairAmount', (layer.hairColor.strength / 100) * master);
          comp._set(p, 'u_hairLuma', pe.hairLuma ?? 0.25);
          comp._set(p, 'u_hairShine', hairShine);
          comp._set(p, 'u_hairRootFeather', hairRootFeather);
          hairOn = 1;
          hasHair = pe.hairCoverage >= 0.004;
        }
      }
    }

    // MediaPipe landmarks: needed for face shape warps, dark circles, blush/eyeshadow/eyeliner/contour/highlight,
    // and as fallback on web (or before BiSeNet delivers a frame mask).
    const needFaceTools = Boolean(shape || fixes || paint || wantEyes || hair);
    const needLandmarks = Boolean(
      needFaceTools && (
        !parseOn
        || shape
        || (fixes && fixes[1] > 0)
        || (paint && (paint.amounts[0] > 0 || paint.amounts[1] > 0 || paint.amounts[2] > 0 || paint.amounts[4] > 0 || paint.amounts[5] > 0))
      ),
    );
    const prevDet = _detections.get(id);
    let reportedFaces = prevDet?.faces ?? 0;
    let shouldReport = Boolean(pe || needLandmarks || parseAvail);

    if (needLandmarks) {
      const cache = comp.caches.get('face', () => new FaceCache());
      const hintBoxes = pe?.detectedBoxes?.length ? pe.detectedBoxes : (pe && parseAvail ? null : getDetectedFaceBoxes(id));
      const e = cache.get(layer, info, hintBoxes && hintBoxes.length ? hintBoxes : null);
      // Only overwrite reportedFaces with 0 when detection actually ran!
      if (e) {
        reportedFaces = e.faces.length;
      } else {
        shouldReport = Boolean(pe || parseAvail || prevDet || faceModelState() === 'loading' || faceModelState() === 'failed');
      }
      if (e && e.faces.length > 0) {
        comp._set(p, 'u_srcSize', e.W, e.H);
        if (shape) {
          const plan = cache.plan(e, shape, layer.faceShape.faces);
          if (plan.handles.length) {
            const uploaded = uploadWarpTexture(comp, `faceWarp:${id}`, `${e.planVersion}|${e.planFor}`, plan.handles);
            if (uploaded) {
              const fv = new Float32Array(12);
              const ends = [0, 0, 0];
              plan.groups.slice(0, 3).forEach((g, i) => {
                fv.set([g.cx, g.cy, g.reach, g.first], i * 4);
                ends[i] = g.end;
              });
              const loc = p.u.get('u_warpFace');
              if (loc) gl.uniform4fv(loc, fv);
              comp._set(p, 'u_warpEnd', ends);
              faces = Math.min(3, plan.groups.length);
            }
          }
        }
        if (hair && !parseOn) {
          const hairSel = selectFaces(e.faces, e.metas, hairTarget);
          const he = comp.caches.get('hair', () => new HairCache()).get(layer, info, hairSel.faces, e.W, e.H);
          if (he) {
            rawTexture(comp, HAIR_UNIT, `hair:${id}`, he.version, he.w, he.h, gl.R8, gl.RED, gl.UNSIGNED_BYTE, he.raw, gl.LINEAR);
            comp._set(p, 'u_hairRect', he.rect);
            comp._set(p, 'u_hairTexel', 1 / he.w, 1 / he.h);
            comp._set(p, 'u_hairColor', hexRgb(layer.hairColor.color));
            comp._set(p, 'u_hairAmount', (layer.hairColor.strength / 100) * master);
            comp._set(p, 'u_hairLuma', he.luma);
            comp._set(p, 'u_hairShine', hairShine);
            comp._set(p, 'u_hairRootFeather', hairRootFeather);
            hairOn = 1;
            hairMaskOn = 1;
            hasHair = true;
          }
        }
        if (fixes) {
          const m = cache.masks(e, skinTarget);
          if (m) {
            rawTexture(comp, FACE_MASK_UNIT, `faceMask:${id}`, `${e.masksFor}|${skinTarget}`, m.width, m.height, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, m.data, gl.LINEAR);
            comp._set(p, 'u_faceMaskRect', m.rect);
            comp._set(p, 'u_faceFix', fixes);
            comp._set(p, 'u_lipColor', hexRgb(ret?.lipColor || '#b8434e'));
            comp._set(p, 'u_spotR', spotRadius(Math.max(...e.faces.map(faceWidth))));
            fixOn = 1;
            faceMaskOn = 1;
          }
        }
        if (paint || wantEyes) {
          const target = paint ? makeupTarget : skinTarget;
          const m = cache.makeup(e, target);
          if (m) {
            rawTexture(comp, SCULPT_UNIT, `sculpt:${id}`, `${e.makeupFor}|${target}`, m.width, m.height, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, m.sculpt, gl.LINEAR);
            comp._set(p, 'u_makeupRect', m.rect);
            makeupMaskOn = 1;
            if (paint) {
              rawTexture(comp, MAKEUP_UNIT, `makeup:${id}`, `${e.makeupFor}|${target}`, m.width, m.height, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, m.color, gl.LINEAR);
              const [blush, shadow, liner, brows, contour, glow] = paint.colors.map(hexRgb);
              comp._set(p, 'u_makeup', paint.amounts.slice(0, 4));
              comp._set(p, 'u_sculpt', paint.amounts[4], paint.amounts[5]);
              comp._set(p, 'u_blushColor', blush);
              comp._set(p, 'u_shadowColor', shadow);
              comp._set(p, 'u_linerColor', liner);
              comp._set(p, 'u_browColor', brows);
              comp._set(p, 'u_contourColor', contour);
              comp._set(p, 'u_glowColor', glow);
              makeupOn = 1;
            }
            if (wantEyes) eyeFxOn = 1;
          }
        }
      }
    }

    if (shouldReport) {
      setRetouchDetection(id, reportedFaces, hasHair || Boolean(pe && pe.hairCoverage >= 0.004), {
        parseHasFace,
        parseState: faceParseState(),
        faceModelState: faceModelState(),
      });
    }
  }

  comp._seti(p, 'u_parseMask', FACE_PARSE_UNIT);
  comp._seti(p, 'u_parseFeat', FACE_FEAT_UNIT);
  comp._seti(p, 'u_parseOn', parseOn);
  comp._seti(p, 'u_parseAvail', parseAvail ? 1 : 0);
  comp._seti(p, 'u_faceMaskOn', faceMaskOn);
  comp._seti(p, 'u_makeupMaskOn', makeupMaskOn);
  comp._seti(p, 'u_hairMaskOn', hairMaskOn);
  comp._seti(p, 'u_warpTex', WARP_UNIT);
  comp._seti(p, 'u_faceMask', FACE_MASK_UNIT);
  comp._seti(p, 'u_hairTex', HAIR_UNIT);
  comp._seti(p, 'u_makeupMask', MAKEUP_UNIT);
  comp._seti(p, 'u_sculptMask', SCULPT_UNIT);
  comp._seti(p, 'u_makeupOn', makeupOn);
  comp._seti(p, 'u_eyeFxOn', eyeFxOn);
  comp._set(p, 'u_eyeWhiten', eyeWhiten);
  comp._set(p, 'u_eyeSparkle', eyeSparkle);
  comp._set(p, 'u_porePreserve', porePreserve);
  comp._seti(p, 'u_skinMasterOn', 1);
  comp._set(p, 'u_skinMaster', skinActive ? master : 0);
  comp._seti(p, 'u_warpFaces', faces);
  comp._seti(p, 'u_faceFixOn', fixOn);
  comp._seti(p, 'u_hairOn', hairOn);
}
