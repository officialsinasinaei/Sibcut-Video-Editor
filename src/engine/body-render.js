/**
 * Compositor side of body shape (model/retouch.js): finds the pose
 * landmarks of the frame a layer is showing, keeps them per clip until the
 * frame changes (steadying them between neighbouring frames with per-landmark
 * One-Euro smoothing and shot-cut resets), and binds the warp's offset field
 * (engine/body-geometry.js) for LAYER_FS on BODY_UNIT. Reuses cached person
 * mattes automatically (never triggers cutout baking) to protect straight
 * background lines. The same path draws the preview and the export.
 */
import { MAX_POSES, detectPoses, poseModelReady, poseModelState } from '../media/pose-landmarks.js';
import { makeCanvas } from '../lib/canvas.js';
import { trackPoses, bodyPlan, bodyGrid, buildBodyMask } from './body-geometry.js';
import { frameOf, drawUpright, rawTexture } from './face-render.js';
import { bodyShapeAmounts } from '../model/retouch.js';
import { matteFrameIdx } from '../model/cutout.js';

export const BODY_UNIT = 11;

/** Longest side of the picture the pose model is given. */
const DETECT_SIDE = 640;
/** Shot-cut threshold matching cutout.js (mean normalized RGB abs diff). */
const SHOT_CUT_THRESHOLD = 0.14;
/** Maximum cached clip entries in PoseCache. */
const MAX_POSE_ENTRIES = 64;
const THUMB_SIZE = 8;

const bodyDetectionByClip = new Map(); // clipId -> { people, capped, at }
const bodyDetectionListeners = new Set();
let bodyEmitQueued = false;

function recordBodyDetection(clipId, people) {
  if (!clipId) return;
  const capped = people >= MAX_POSES;
  const prev = bodyDetectionByClip.get(clipId);
  const next = { people, capped, at: Date.now() };
  bodyDetectionByClip.set(clipId, next);
  if ((!prev || prev.people !== next.people || prev.capped !== next.capped) && bodyDetectionListeners.size && !bodyEmitQueued) {
    bodyEmitQueued = true;
    queueMicrotask(() => {
      bodyEmitQueued = false;
      for (const fn of bodyDetectionListeners) fn(bodyDetectionByClip);
    });
  }
}

/** Per-clip body detection status: `{ people, capped, at }` or `null` if never detected. */
export function getBodyDetection(clipId) {
  return clipId ? (bodyDetectionByClip.get(clipId) || null) : null;
}

/** Subscribe to changes in per-clip body detection counts; returns an unsubscribe function. */
export function onBodyDetection(fn) {
  bodyDetectionListeners.add(fn);
  return () => bodyDetectionListeners.delete(fn);
}

/** Compare two 8x8 RGB thumbnails to detect a shot cut. */
export function isPoseShotCut(prevThumb, nextThumb) {
  if (!prevThumb || !nextThumb || prevThumb.length !== nextThumb.length) return true;
  let diff = 0;
  for (let i = 0; i < prevThumb.length; i++) diff += Math.abs(prevThumb[i] - nextThumb[i]);
  return diff / (prevThumb.length * 255) > SHOT_CUT_THRESHOLD;
}

/**
 * Look up an already-cached person matte without creating MatteCache or
 * triggering cutout baking/inference.
 */
function peekCachedMatte(comp, layer, info) {
  const matteCache = comp.caches?.peek?.('matte');
  if (!matteCache?.alphas || !layer?.clip) return null;
  const { sec } = frameOf(layer, info);
  const frameIdx = matteFrameIdx(layer.asset, sec, info?.fps || 30);
  const assetId = layer.asset?.id || info?.assetId || info?.key || layer.clip.id || 'default';
  const key = matteCache.assetFrameKey ? matteCache.assetFrameKey(assetId, frameIdx) : `${assetId}|${frameIdx}`;
  const al = matteCache.alphas.get(key);
  if (!al?.modelAlpha || !(al.w > 0) || !(al.h > 0)) return null;
  const clipEntry = matteCache.entries?.get?.(layer.clip.id);
  const view = clipEntry?.views?.get?.(key);
  if (view?.bytes) return { data: view.bytes, w: al.w, h: al.h, bottomUp: true, version: view.version };
  return { data: al.modelAlpha, w: al.w, h: al.h, bottomUp: true, version: al.version };
}

/** Effective master scale (0..1) and bypass flag from `clip.retouch`. */
function effectiveBodyScale(retouch, compareBypass) {
  if (compareBypass) return 0;
  if (retouch?.bypass?.all || retouch?.bypass?.bodyShape) return 0;
  const raw = retouch?.master;
  if (raw == null || !Number.isFinite(+raw)) return 1;
  return Math.min(1, Math.max(0, +raw / 100));
}

/** Pose landmarks per clip: the frame they were found on and the people, steadied. */
export class PoseCache {
  constructor({ reportDetection = true } = {}) {
    this.entries = new Map(); // clipId -> { frameKey, sec, W, H, thumb, tracks, poses, version, grid, gridFor, gridVersion, maskFor, mask, lastUsed }
    this.input = null;
    this.ctx = null;
    this.thumbCanvas = null;
    this.thumbCtx = null;
    this._reportDetection = Boolean(reportDetection);
  }

  _sampleThumb() {
    if (!this.input) return null;
    if (!this.thumbCanvas) {
      this.thumbCanvas = makeCanvas(THUMB_SIZE, THUMB_SIZE);
      this.thumbCtx = this.thumbCanvas.getContext?.('2d', { willReadFrequently: true }) || null;
    }
    if (!this.thumbCtx) return null;
    try {
      this.thumbCtx.drawImage(this.input, 0, 0, THUMB_SIZE, THUMB_SIZE);
      const rgba = this.thumbCtx.getImageData(0, 0, THUMB_SIZE, THUMB_SIZE).data;
      const thumb = new Uint8Array(THUMB_SIZE * THUMB_SIZE * 3);
      for (let i = 0, k = 0; i < rgba.length; i += 4) {
        thumb[k++] = rgba[i];
        thumb[k++] = rgba[i + 1];
        thumb[k++] = rgba[i + 2];
      }
      return thumb;
    } catch {
      return null;
    }
  }

  /** People (source pixels) on the frame of a layer, or null while the model loads. */
  get(layer, info) {
    if (poseModelState() !== 'ready') {
      poseModelReady();
      return null;
    }
    const clipId = layer.clip.id;
    const { sec, key } = frameOf(layer, info);
    let e = this.entries.get(clipId);
    if (e && e.frameKey === key) {
      e.lastUsed = Date.now();
      this.entries.delete(clipId);
      this.entries.set(clipId, e);
      return e;
    }
    const W = info.width || layer.width || 1;
    const H = info.height || layer.height || 1;
    const det = this._detect(info.source, W, H);
    if (!det) return e || null;
    const { poses: found, thumb } = det;
    // Never blend across shot cuts or hold future poses when scrubbing backwards.
    const forward = Boolean(e && sec >= e.sec && (sec - e.sec) < 0.25);
    const cut = Boolean(e && thumb && e.thumb && isPoseShotCut(e.thumb, thumb));
    const near = Boolean(e && e.W === W && e.H === H && forward && !cut);
    const tracks = trackPoses(near ? e.tracks : null, found, sec, near ? sec - e.sec : 0);
    if (!e) {
      e = { version: 0, grid: null, gridFor: '', gridVersion: 0, maskFor: null, mask: null, lastUsed: 0 };
    } else {
      this.entries.delete(clipId);
    }
    Object.assign(e, {
      frameKey: key,
      sec,
      W,
      H,
      thumb,
      tracks,
      poses: tracks.map((t) => t.pose),
      lastUsed: Date.now(),
    });
    e.version++;
    this.entries.set(clipId, e);
    if (this._reportDetection) recordBodyDetection(clipId, e.poses.length);
    if (this.entries.size > MAX_POSE_ENTRIES) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== clipId) {
        this.entries.delete(oldestKey);
        if (this._reportDetection) bodyDetectionByClip.delete(oldestKey);
      }
    }
    return e;
  }

  _detect(src, W, H) {
    const k = Math.min(1, DETECT_SIDE / Math.max(W, H));
    const w = Math.max(16, Math.round(W * k));
    const h = Math.max(16, Math.round(H * k));
    if (!this.input) {
      this.input = makeCanvas(w, h);
      this.ctx = this.input.getContext('2d', { willReadFrequently: true });
    }
    if (this.input.width !== w || this.input.height !== h) Object.assign(this.input, { width: w, height: h });
    if (!drawUpright(this.ctx, src, w, h)) return null;
    const thumb = this._sampleThumb();
    let poses;
    try {
      poses = detectPoses(this.input);
    } catch (err) {
      console.error(err);
      return null;
    }
    if (!poses) return null;
    for (const p of poses) {
      for (let i = 0; i < p.pts.length; i += 2) {
        p.pts[i] *= W;
        p.pts[i + 1] *= H;
      }
    }
    return { poses, thumb };
  }

  /** Offset field of an entry for the clip's body shape, or null when nothing moves. */
  grid(e, amounts, which, matte = null) {
    const matteKey = matte ? `${matte.version}|${matte.w}x${matte.h}` : '';
    const k = `${e.version}|${which}|${matteKey}|${Object.values(amounts).join(',')}`;
    if (e.gridFor !== k) {
      let matteWithMask = null;
      if (matte) {
        if (e.maskFor !== matteKey) {
          e.mask = buildBodyMask(matte);
          e.maskFor = matteKey;
        }
        if (e.mask) matteWithMask = { ...matte, mask: e.mask };
      }
      const plan = bodyPlan(e.poses, amounts, which, e.W, e.H, matteWithMask);
      e.grid = plan ? bodyGrid(plan) : null;
      e.gridFor = k;
      e.gridVersion++;
    }
    return e.grid;
  }

  /** Drop stale clip entries unused longer than `maxAgeMs` and enforce LRU cap. */
  sweep(maxAgeMs = 60000) {
    const cutoff = Date.now() - maxAgeMs;
    for (const [id, e] of this.entries) {
      if ((e.lastUsed || 0) < cutoff) {
        this.entries.delete(id);
        if (this._reportDetection) bodyDetectionByClip.delete(id);
      }
    }
    while (this.entries.size > MAX_POSE_ENTRIES) {
      const oldestKey = this.entries.keys().next().value;
      this.entries.delete(oldestKey);
      if (this._reportDetection) bodyDetectionByClip.delete(oldestKey);
    }
  }

  dispose() {
    if (this._reportDetection) {
      for (const id of this.entries.keys()) bodyDetectionByClip.delete(id);
    }
    this.entries.clear();
  }
}

/** Set the body shape uniforms of the layer program. */
export function bindBodyLayer(comp, p, layer, info) {
  const gl = comp.gl;
  const media = layer.kind === 'media' && layer.clip && info?.source;
  const scale = media ? effectiveBodyScale(layer.retouch, comp.retouchCompare?.bypass === true) : 0;
  const rawAmounts = scale > 0 ? bodyShapeAmounts(layer.bodyShape) : null;
  let on = 0;
  if (rawAmounts) {
    let amounts = rawAmounts;
    if (scale !== 1) {
      amounts = {};
      for (const k in rawAmounts) amounts[k] = rawAmounts[k] * scale;
    }
    const cache = comp.caches.get('pose', () => new PoseCache());
    const e = cache.get(layer, info);
    const matte = e?.poses.length ? peekCachedMatte(comp, layer, info) : null;
    const grid = e?.poses.length ? cache.grid(e, amounts, layer.bodyShape.people, matte) : null;
    if (grid) {
      rawTexture(comp, BODY_UNIT, `bodyWarp:${layer.clip.id}`, `${e.gridVersion}|${e.gridFor}`, grid.cols, grid.rows, gl.RG32F, gl.RG, gl.FLOAT, grid.data, gl.NEAREST);
      comp._set(p, 'u_srcSize', e.W, e.H);
      on = 1;
    }
  }
  comp._seti(p, 'u_bodyTex', BODY_UNIT);
  comp._seti(p, 'u_bodyOn', on);
}
