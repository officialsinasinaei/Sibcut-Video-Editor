/**
 * Automatic background removal on video and image clips:
 * clip.cutout = { feather, shrink, smooth }. A person matte is found on
 * each frame (media/segmenter.js) and the compositor keeps only the
 * person (engine/cutout.js).
 *  - feather 0..100: how soft the edge is
 *  - shrink -50..50: pull the edge in (positive) or let more through (negative)
 *  - smooth 0..100: how much the matte is steadied from frame to frame
 *  - strokes (optional): hand-painted fixes, [{ keep, size, pts: [[u, v]...] }]
 *    with u, v in 0..1 of the source frame (top left origin) and size the
 *    brush diameter as a fraction of the frame height. Keep strokes add to
 *    the person, the others remove; later strokes win where they overlap.
 */
export const CUTOUT_DEFAULT = Object.freeze({ feather: 12, shrink: 10, smooth: 70 });

const num = (v, lo, hi, d) => (Number.isFinite(+v) ? Math.min(hi, Math.max(lo, +v)) : d);

export const MAX_STROKES = 300;
const MAX_POINTS = 4000;

export function normalizeCutout(c) {
  const out = {
    feather: num(c.feather, 0, 100, CUTOUT_DEFAULT.feather),
    shrink: num(c.shrink, -50, 50, CUTOUT_DEFAULT.shrink),
    smooth: num(c.smooth, 0, 100, CUTOUT_DEFAULT.smooth),
  };
  const strokes = normalizeStrokes(c.strokes);
  if (strokes.length) out.strokes = strokes;
  return out;
}

export function normalizeStrokes(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const s of list.slice(-MAX_STROKES)) {
    if (!s || !Array.isArray(s.pts)) continue;
    const pts = [];
    for (const p of s.pts.slice(0, MAX_POINTS)) {
      if (!Array.isArray(p) || !Number.isFinite(+p[0]) || !Number.isFinite(+p[1])) continue;
      pts.push([Math.round(num(p[0], 0, 1, 0) * 1e4) / 1e4, Math.round(num(p[1], 0, 1, 0) * 1e4) / 1e4]);
    }
    if (pts.length) out.push({ keep: Boolean(s.keep), size: num(s.size, 0.005, 0.5, 0.05), pts });
  }
  return out;
}

/**
 * Paint strokes into a w x h override map (-1 remove .. 1 keep, 0 untouched)
 * laid over the source frame stretched to that size. aspect is the source
 * width / height, so round brushes stay round on the picture.
 */
export function strokeOverride(strokes, w, h, aspect = 1) {
  const ov = new Float32Array(w * h);
  for (const s of strokes || []) {
    const ry = Math.max(0.5, (s.size * h) / 2);
    const rx = Math.max(0.5, (s.size * w) / 2 / aspect);
    const sign = s.keep ? 1 : -1;
    const stamp = (cx, cy) => {
      const x0 = Math.max(0, Math.floor(cx - rx - 1));
      const x1 = Math.min(w - 1, Math.ceil(cx + rx + 1));
      const y0 = Math.max(0, Math.floor(cy - ry - 1));
      const y1 = Math.min(h - 1, Math.ceil(cy + ry + 1));
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const dx = (x + 0.5 - cx) / rx;
          const dy = (y + 0.5 - cy) / ry;
          const d = Math.sqrt(dx * dx + dy * dy);
          // One pixel of soft edge.
          const a = Math.min(1, Math.max(0, (1 - d) * Math.min(rx, ry) + 0.5));
          if (a <= 0) continue;
          const i = y * w + x;
          if (sign > 0 ? ov[i] < a : ov[i] > -a) ov[i] = ov[i] * (1 - a) + sign * a;
        }
      }
    };
    let prev = null;
    for (const [u, v] of s.pts) {
      const p = [u * w, v * h];
      if (prev) {
        // Stamps along the segment, close enough to look continuous.
        const len = Math.hypot(p[0] - prev[0], p[1] - prev[1]);
        const n = Math.ceil(len / Math.max(0.5, Math.min(rx, ry) * 0.35));
        for (let k = 1; k <= n; k++) stamp(prev[0] + ((p[0] - prev[0]) * k) / n, prev[1] + ((p[1] - prev[1]) * k) / n);
      } else stamp(p[0], p[1]);
      prev = p;
    }
  }
  return ov;
}

/** Apply a stroke override to matte values (0..255), in place. */
export function applyOverride(data, ov) {
  for (let i = 0; i < data.length; i++) {
    const o = ov[i];
    if (o > 0) data[i] += (255 - data[i]) * o;
    else if (o < 0) data[i] *= 1 + o;
  }
  return data;
}

/**
 * Matte edge window [lo, hi] for a cutout: confidence below lo is hidden,
 * above hi is kept, with a smooth ramp between. Shrinking raises the
 * threshold; feathering widens the ramp.
 */
export function matteWindow(cutout) {
  const c = cutout || CUTOUT_DEFAULT;
  const mid = 0.5 + c.shrink * 0.008;
  const half = 0.015 + (c.feather / 100) * 0.3;
  return [Math.max(0, mid - half), Math.min(1, mid + half)];
}

function emaParams(smooth) {
  const s = Math.min(1, Math.max(0, smooth / 100));
  const minAlpha = 0.01 + 0.19 * Math.pow(1 - s, 2.5);
  const sigma = 0.14 + 0.16 * s;
  return [minAlpha, sigma * sigma];
}

function localMotionAlpha(motionEnergy, minAlpha, sigma2) {
  if (motionEnergy >= 0.38) return 1;
  const e2 = motionEnergy * motionEnergy;
  return minAlpha + (1 - minAlpha) * (e2 / (e2 + sigma2));
}

// Reusable separable 5x5 box-filter scratch buffers (avoids per-frame typed-array churn).
let _boxCap = 0;
let _hSignedF = null;
let _hAbsF = null;
let _hSignedI = null;
let _hAbsI = null;
let _srcCopyB = null;
let _srcCopyF = null;

function ensureFloatBox(n) {
  if (_boxCap >= n && _hSignedF) return;
  _boxCap = Math.max(_boxCap, n);
  _hSignedF = new Float32Array(_boxCap);
  _hAbsF = new Float32Array(_boxCap);
  _srcCopyF = new Float32Array(_boxCap);
}

function ensureIntBox(n) {
  if (_boxCap >= n && _hSignedI) return;
  _boxCap = Math.max(_boxCap, n);
  _hSignedI = new Int32Array(_boxCap);
  _hAbsI = new Int32Array(_boxCap);
  _srcCopyB = new Uint8Array(_boxCap);
}

function horizontalBox5(src, prev, w, h, hSigned, hAbs, rowMin, rowMax) {
  let anyRow = false;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let minX = w;
    let maxX = -1;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      if (src[i] !== prev[i]) {
        if (x < minX) minX = x;
        maxX = x;
      }
    }
    rowMin[y] = minX;
    rowMax[y] = maxX;
    if (maxX >= minX) anyRow = true;
  }
  if (!anyRow) return false;
  // Expand dirty horizontal spans by 2 rows and 2 columns for the 5x5 neighborhood.
  for (let y = 0; y < h; y++) {
    let x0 = w;
    let x1 = -1;
    const y0 = y > 1 ? y - 2 : 0;
    const y1 = y < h - 2 ? y + 2 : h - 1;
    for (let ny = y0; ny <= y1; ny++) {
      if (rowMax[ny] >= rowMin[ny]) {
        if (rowMin[ny] < x0) x0 = rowMin[ny];
        if (rowMax[ny] > x1) x1 = rowMax[ny];
      }
    }
    if (x1 < x0) continue;
    const cStart = Math.max(0, x0 - 2);
    const cEnd = Math.min(w - 1, x1 + 2);
    const row = y * w;
    // Single-pass 5-tap sliding horizontal sum over [cStart .. cEnd].
    const pStart = Math.max(0, cStart - 2);
    const pEnd = Math.min(w - 1, cEnd + 2);
    let winD = 0;
    let winA = 0;
    for (let x = pStart; x <= Math.min(pEnd, cStart + 1); x++) {
      const i = row + x;
      const d = src[i] - prev[i];
      winD += d;
      winA += d < 0 ? -d : d;
    }
    for (let x = cStart; x <= cEnd; x++) {
      const addX = x + 2;
      if (addX <= pEnd) {
        const ai = row + addX;
        const d = src[ai] - prev[ai];
        winD += d;
        winA += d < 0 ? -d : d;
      }
      const subX = x - 3;
      if (subX >= pStart) {
        const si = row + subX;
        const d = src[si] - prev[si];
        winD -= d;
        winA -= d < 0 ? -d : d;
      }
      const outI = row + x;
      hSigned[outI] = winD;
      hAbs[outI] = winA;
    }
  }
  return true;
}

let _rowCap = 0;
let _rowMin = null;
let _rowMax = null;
function ensureRowBounds(h) {
  if (_rowCap >= h && _rowMin) return;
  _rowCap = Math.max(_rowCap, h);
  _rowMin = new Int32Array(_rowCap);
  _rowMax = new Int32Array(_rowCap);
}

/**
 * Continuous motion-adaptive dual-rate EMA in float [0, 1] space:
 * uses O(1)-per-pixel separable 5x5 spatial-neighborhood motion energy when `w`
 * and `h` are provided so isolated boundary noise locks tightly while coherent
 * local motion passes through immediately with zero motion lag.
 */
export function stabilizeMatte(next, prev, smooth, out = null, w = 0, h = 0) {
  const n = next.length;
  const dst = out && out.length === n ? out : new Float32Array(n);
  if (!prev || prev.length !== n || smooth <= 0) {
    dst.set(next);
    return dst;
  }
  const [minAlpha, sigma2] = emaParams(smooth);
  if (w > 4 && h > 4 && n === w * h) {
    let src = next;
    ensureFloatBox(n);
    ensureRowBounds(h);
    if (dst === next) {
      src = _srcCopyF.subarray(0, n);
      src.set(next);
    }
    const hSigned = _hSignedF;
    const hAbs = _hAbsF;
    if (!horizontalBox5(src, prev, w, h, hSigned, hAbs, _rowMin, _rowMax)) {
      if (dst !== next) dst.set(prev);
      return dst;
    }
    for (let y = 0; y < h; y++) {
      const y0 = y > 1 ? y - 2 : 0;
      const y1 = y < h - 2 ? y + 2 : h - 1;
      const yh = y1 - y0 + 1;
      const row = y * w;
      const rMin = _rowMin[y];
      const rMax = _rowMax[y];
      if (dst !== next && rMin > 0) dst.set(prev.subarray(row, row + rMin), row);
      for (let x = rMin; x <= rMax; x++) {
        const i = row + x;
        const p = prev[i];
        const d = src[i] - p;
        if (d === 0) {
          dst[i] = p;
          continue;
        }
        const x0 = x > 1 ? x - 2 : 0;
        const x1 = x < w - 2 ? x + 2 : w - 1;
        const invN = 1 / (yh * (x1 - x0 + 1));
        let sumS = 0;
        let sumA = 0;
        for (let ny = y0; ny <= y1; ny++) {
          const j = ny * w + x;
          sumS += hSigned[j];
          sumA += hAbs[j];
        }
        const energy = 0.65 * Math.abs(sumS * invN) + 0.35 * (sumA * invN);
        const alpha = localMotionAlpha(energy, minAlpha, sigma2);
        dst[i] = p + d * alpha;
      }
      if (dst !== next) {
        const tailStart = rMax >= rMin ? rMax + 1 : 0;
        if (tailStart < w) dst.set(prev.subarray(row + tailStart, row + w), row + tailStart);
      }
    }
    return dst;
  }
  for (let i = 0; i < n; i++) {
    const d = next[i] - prev[i];
    if (Math.abs(d) > 0.2) {
      dst[i] = next[i];
      continue;
    }
    const d2 = d * d;
    dst[i] = prev[i] + d * (minAlpha + (1 - minAlpha) * (d2 / (d2 + sigma2)));
  }
  return dst;
}

/**
 * Byte-buffer variant (0..255) of the O(1) separable 5x5 spatial motion-adaptive EMA
 * for Alpha Matte and auxiliary segmentation buffers.
 */
export function stabilizeBytes(next, prev, smooth, w = 0, h = 0) {
  const n = next.length;
  if (!prev || prev.length !== n || smooth <= 0) return next;
  const [minAlpha, sigma2] = emaParams(smooth);
  const inv255 = 1 / 255;
  if (w > 4 && h > 4 && n === w * h) {
    ensureIntBox(n);
    ensureRowBounds(h);
    const src = _srcCopyB.subarray(0, n);
    src.set(next);
    const hSigned = _hSignedI;
    const hAbs = _hAbsI;
    if (!horizontalBox5(src, prev, w, h, hSigned, hAbs, _rowMin, _rowMax)) return next;
    for (let y = 0; y < h; y++) {
      const rMin = _rowMin[y];
      const rMax = _rowMax[y];
      if (rMax < rMin) continue;
      const y0 = y > 1 ? y - 2 : 0;
      const y1 = y < h - 2 ? y + 2 : h - 1;
      const yh = y1 - y0 + 1;
      const row = y * w;
      for (let x = rMin; x <= rMax; x++) {
        const i = row + x;
        const pByte = prev[i];
        const nByte = src[i];
        if (nByte === pByte) continue;
        const x0 = x > 1 ? x - 2 : 0;
        const x1 = x < w - 2 ? x + 2 : w - 1;
        const invScale = inv255 / (yh * (x1 - x0 + 1));
        let sumS = 0;
        let sumA = 0;
        for (let ny = y0; ny <= y1; ny++) {
          const j = ny * w + x;
          sumS += hSigned[j];
          sumA += hAbs[j];
        }
        const energy = (0.65 * (sumS < 0 ? -sumS : sumS) + 0.35 * sumA) * invScale;
        const alpha = localMotionAlpha(energy, minAlpha, sigma2);
        if (alpha === 1) continue;
        next[i] = Math.round(pByte + (nByte - pByte) * alpha);
      }
    }
    return next;
  }
  for (let i = 0; i < n; i++) {
    const p = prev[i] * inv255;
    const d = next[i] * inv255 - p;
    if (Math.abs(d) > 0.2) continue;
    const d2 = d * d;
    next[i] = Math.round((p + d * (minAlpha + (1 - minAlpha) * (d2 / (d2 + sigma2)))) * 255);
  }
  return next;
}

function quantizeValue(v, strokesOv, i) {
  if (strokesOv) {
    const o = strokesOv[i];
    if (o > 0) v += (1 - v) * o;
    else if (o < 0) v *= 1 + o;
  }
  return v <= 0 ? 0 : v >= 1 ? 255 : Math.round(v * 255);
}

/**
 * Apply optional brush stroke overrides in float [0, 1] space (after EMA so
 * manual edits have zero temporal lag) and quantize once into `outBytes`.
 * When `w` and `h` are given, rows are written bottom-to-top for WebGL2
 * `_rawUpload` (`UNPACK_FLIP_Y_WEBGL = false`).
 */
export function quantizeMatte(floatData, outBytes, strokesOv = null, w = 0, h = 0) {
  if (w > 0 && h > 0) {
    for (let y = 0; y < h; y++) {
      const srcRow = y * w;
      const dstRow = (h - 1 - y) * w;
      for (let x = 0; x < w; x++) {
        const i = srcRow + x;
        outBytes[dstRow + x] = quantizeValue(floatData[i], strokesOv, i);
      }
    }
    return outBytes;
  }
  for (let i = 0; i < floatData.length; i++) {
    outBytes[i] = quantizeValue(floatData[i], strokesOv, i);
  }
  return outBytes;
}
