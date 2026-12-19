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
import { US, FRAME_SLACK } from '../lib/time.js';
import { sourceOffset } from './speed-curve.js';

export const CUTOUT_DEFAULT = Object.freeze({ feather: 12, shrink: 0, smooth: 30 });

/** Maximum frame rate at which neural cutout mattes are indexed and baked to disk. */
export const MATTE_MAX_FPS = 30;

/** Effective cutout matte sampling rate for an asset (capped at MATTE_MAX_FPS). */
export function matteFpsFor(asset, fallbackFps = 30) {
  const fps = Math.max(1, Number(asset?.fps) || Number(fallbackFps) || 30);
  return Math.min(MATTE_MAX_FPS, fps);
}

/**
 * Canonical source-media frame index for neural cutout mattes.
 * Always capped at MATTE_MAX_FPS (30 fps) so 60 fps clips infer/bake/store 2x fewer frames,
 * while 24/25/30 fps clips stay 1:1 exact.
 */
export function matteFrameIdx(asset, sec, fallbackFps = 30) {
  const fps = matteFpsFor(asset, fallbackFps);
  return Math.max(0, Math.floor((Math.max(0, Number(sec) || 0) + FRAME_SLACK) * fps));
}

/** Total canonical matte frames covering a source duration (microseconds). */
export function matteFrameCount(asset, durationUs, fallbackFps = 30) {
  const durUs = Math.max(0, Number(durationUs) || 0);
  if (durUs <= 0) return 0;
  const fps = matteFpsFor(asset, fallbackFps);
  return Math.max(1, Math.ceil((durUs / US - FRAME_SLACK) * fps));
}

/** Inclusive [startIdx, endIdx] canonical matte frame range for a clip's visible source span. */
export function clipMatteFrameRange(clip, asset, fallbackFps = 30) {
  if (!clip) return null;
  const fps = matteFpsFor(asset, fallbackFps);
  const inUs = Math.max(0, Number(clip.in) || 0);
  const startIdx = matteFrameIdx(asset, inUs / US, fallbackFps);
  if (clip.freeze) {
    return { startIdx, endIdx: startIdx, total: 1, fps };
  }
  const durUs = Math.max(0, Number(clip.duration) || 0);
  const srcSpanUs = durUs > 0 ? Math.max(0, sourceOffset(clip, durUs)) : 0;
  const rawOutUs = inUs + srcSpanUs;
  const outUs = asset?.duration > 0 ? Math.min(asset.duration, rawOutUs) : rawOutUs;
  const endIdx = outUs > inUs
    ? Math.max(startIdx, Math.ceil((outUs / US - FRAME_SLACK) * fps) - 1)
    : startIdx;
  return { startIdx, endIdx, total: endIdx - startIdx + 1, fps };
}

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
const _scratch = {
  boxCap: 0,
  rowCap: 0,
  hSigned: null,
  hAbs: null,
  rowMin: null,
  rowMax: null,
};

function ensureBoxScratch(n, h) {
  if (_scratch.boxCap < n || !_scratch.hSigned) {
    _scratch.boxCap = Math.max(_scratch.boxCap, n);
    _scratch.hSigned = new Int32Array(_scratch.boxCap);
    _scratch.hAbs = new Int32Array(_scratch.boxCap);
  }
  if (_scratch.rowCap < h || !_scratch.rowMin) {
    _scratch.rowCap = Math.max(_scratch.rowCap, h);
    _scratch.rowMin = new Int32Array(_scratch.rowCap);
    _scratch.rowMax = new Int32Array(_scratch.rowCap);
  }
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

/**
 * Byte-buffer variant (0..255) of the O(1) separable 5x5 spatial motion-adaptive EMA
 * for Alpha Matte and auxiliary segmentation buffers.
 */
export function stabilizeBytes(next, prev, smooth, w = 0, h = 0) {
  const n = next.length;
  if (!prev || prev.length !== n || smooth <= 0 || next === prev) return next;
  const [minAlpha, sigma2] = emaParams(smooth);
  const inv255 = 1 / 255;
  if (w > 4 && h > 4 && n === w * h) {
    ensureBoxScratch(n, h);
    const { hSigned, hAbs, rowMin, rowMax } = _scratch;
    if (!horizontalBox5(next, prev, w, h, hSigned, hAbs, rowMin, rowMax)) return next;
    for (let y = 0; y < h; y++) {
      const rMin = rowMin[y];
      const rMax = rowMax[y];
      if (rMax < rMin) continue;
      const y0 = y > 1 ? y - 2 : 0;
      const y1 = y < h - 2 ? y + 2 : h - 1;
      const yh = y1 - y0 + 1;
      const row = y * w;
      for (let x = rMin; x <= rMax; x++) {
        const i = row + x;
        const pByte = prev[i];
        const nByte = next[i];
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

/**
 * Compute the aspect-preserving letterbox destination rect inside a square
 * `dstSize x dstSize` model input canvas.
 */
export function computeLetterboxRect(srcW, srcH, dstSize = 512) {
  const sw = Math.max(1, Number.isFinite(+srcW) && +srcW > 0 ? +srcW : dstSize);
  const sh = Math.max(1, Number.isFinite(+srcH) && +srcH > 0 ? +srcH : dstSize);
  const scale = Math.min(dstSize / sw, dstSize / sh);
  const w = Math.max(1, Math.min(dstSize, Math.round(sw * scale)));
  const h = Math.max(1, Math.min(dstSize, Math.round(sh * scale)));
  const x = Math.floor((dstSize - w) / 2);
  const y = Math.floor((dstSize - h) / 2);
  return { x, y, w, h, dstSize, srcW: sw, srcH: sh };
}

/**
 * Fill letterbox margins of an RGBA buffer (in-place) by replicating the nearest
 * content edge pixel multiplied by power ramp `(d / pad)^1.2` fading to black.
 */
export function applyEdgeFadeBlack(rgba, dstW, dstH, rect) {
  if (!rgba || !rect) return rgba;
  const rx = rect.x;
  const ry = rect.y;
  const rw = rect.w;
  const rh = rect.h;
  const xEnd = rx + rw;
  const yEnd = ry + rh;
  if (rx <= 0 && ry <= 0 && xEnd >= dstW && yEnd >= dstH) return rgba;

  const padL = rx;
  const padR = dstW - xEnd;
  const padT = ry;
  const padB = dstH - yEnd;

  // Precompute fade LUTs for horizontal and vertical margins.
  const lutL = padL > 0 ? new Float32Array(padL) : null;
  if (lutL) {
    for (let px = 0; px < padL; px++) lutL[px] = padL > 1 ? Math.pow(px / padL, 1.2) : 0;
  }
  const lutR = padR > 0 ? new Float32Array(padR) : null;
  if (lutR) {
    for (let i = 0; i < padR; i++) {
      const dist = padR - 1 - i;
      lutR[i] = padR > 1 ? Math.pow(dist / padR, 1.2) : 0;
    }
  }
  const lutT = padT > 0 ? new Float32Array(padT) : null;
  if (lutT) {
    for (let py = 0; py < padT; py++) lutT[py] = padT > 1 ? Math.pow(py / padT, 1.2) : 0;
  }
  const lutB = padB > 0 ? new Float32Array(padB) : null;
  if (lutB) {
    for (let i = 0; i < padB; i++) {
      const dist = padB - 1 - i;
      lutB[i] = padB > 1 ? Math.pow(dist / padB, 1.2) : 0;
    }
  }

  // Horizontal pads inside content rows.
  if (lutL || lutR) {
    for (let y = ry; y < yEnd; y++) {
      const rowOff = y * dstW * 4;
      if (lutL) {
        const edgeOff = rowOff + rx * 4;
        const er = rgba[edgeOff];
        const eg = rgba[edgeOff + 1];
        const eb = rgba[edgeOff + 2];
        for (let px = 0; px < padL; px++) {
          const g = lutL[px];
          const p = rowOff + px * 4;
          rgba[p] = Math.round(er * g);
          rgba[p + 1] = Math.round(eg * g);
          rgba[p + 2] = Math.round(eb * g);
          rgba[p + 3] = 255;
        }
      }
      if (lutR) {
        const edgeOff = rowOff + (xEnd - 1) * 4;
        const er = rgba[edgeOff];
        const eg = rgba[edgeOff + 1];
        const eb = rgba[edgeOff + 2];
        for (let i = 0; i < padR; i++) {
          const g = lutR[i];
          const p = rowOff + (xEnd + i) * 4;
          rgba[p] = Math.round(er * g);
          rgba[p + 1] = Math.round(eg * g);
          rgba[p + 2] = Math.round(eb * g);
          rgba[p + 3] = 255;
        }
      }
    }
  }

  // Vertical pads across full width (smoothly fills corners using horizontally faded rows).
  if (lutT) {
    const srcRowOff = ry * dstW * 4;
    for (let py = 0; py < padT; py++) {
      const g = lutT[py];
      const dstRowOff = py * dstW * 4;
      for (let x = 0; x < dstW; x++) {
        const s = srcRowOff + x * 4;
        const d = dstRowOff + x * 4;
        rgba[d] = Math.round(rgba[s] * g);
        rgba[d + 1] = Math.round(rgba[s + 1] * g);
        rgba[d + 2] = Math.round(rgba[s + 2] * g);
        rgba[d + 3] = 255;
      }
    }
  }
  if (lutB) {
    const srcRowOff = (yEnd - 1) * dstW * 4;
    for (let i = 0; i < padB; i++) {
      const g = lutB[i];
      const dstRowOff = (yEnd + i) * dstW * 4;
      for (let x = 0; x < dstW; x++) {
        const s = srcRowOff + x * 4;
        const d = dstRowOff + x * 4;
        rgba[d] = Math.round(rgba[s] * g);
        rgba[d + 1] = Math.round(rgba[s + 1] * g);
        rgba[d + 2] = Math.round(rgba[s + 2] * g);
        rgba[d + 3] = 255;
      }
    }
  }

  return rgba;
}

/**
 * Slice the aspect-preserving content rect `{ x, y, w, h }` out of a letterboxed
 * 8-bit alpha matte without resampling artifacts. When `bottomUp` is true (WebGL
 * upload row order), `y` is interpreted from the top of the upright source frame.
 */
export function unpadMatteBytes(srcBytes, srcW, srcH, rect, { bottomUp = true } = {}) {
  if (!rect || (rect.x === 0 && rect.y === 0 && rect.w === srcW && rect.h === srcH)) {
    return { bytes: new Uint8Array(srcBytes.subarray(0, srcW * srcH)), width: srcW, height: srcH };
  }
  const rx = Math.max(0, Math.min(srcW - 1, rect.x));
  const ry = Math.max(0, Math.min(srcH - 1, rect.y));
  const rw = Math.max(1, Math.min(srcW - rx, rect.w));
  const rh = Math.max(1, Math.min(srcH - ry, rect.h));
  const out = new Uint8Array(rw * rh);
  for (let y = 0; y < rh; y++) {
    const srcY = bottomUp ? (srcH - 1 - (ry + y)) : (ry + y);
    const dstY = bottomUp ? (rh - 1 - y) : y;
    const srcOff = srcY * srcW + rx;
    out.set(srcBytes.subarray(srcOff, srcOff + rw), dstY * rw);
  }
  return { bytes: out, width: rw, height: rh };
}

/**
 * Keep only the largest 8-connected foreground component above `thresh` (0..1),
 * dilated by a `(2*dilateRadius + 1)^2` square (default 7x7, radius 3) so soft
 * hair/edge pixels stay intact while detached islands (e.g. floating objects)
 * are cleanly zeroed.
 */
export function cleanupLargestCC(bytes, w, h, { thresh = 0.35, dilateRadius = 3 } = {}) {
  const n = w * h;
  if (!bytes || n <= 0 || bytes.length < n) return bytes;
  const thByte = Math.round(Math.max(0, Math.min(1, thresh)) * 255);

  const visited = new Uint8Array(n);
  const queue = new Int32Array(n);
  let bestPixels = null;
  let bestCount = 0;

  for (let start = 0; start < n; start++) {
    if (visited[start] || bytes[start] < thByte) continue;
    let qHead = 0;
    let qTail = 0;
    queue[qTail++] = start;
    visited[start] = 1;
    while (qHead < qTail) {
      const idx = queue[qHead++];
      const y = (idx / w) | 0;
      const x = idx - y * w;
      const y0 = y > 0 ? y - 1 : 0;
      const y1 = y + 1 < h ? y + 1 : h - 1;
      const x0 = x > 0 ? x - 1 : 0;
      const x1 = x + 1 < w ? x + 1 : w - 1;
      for (let ny = y0; ny <= y1; ny++) {
        const row = ny * w;
        for (let nx = x0; nx <= x1; nx++) {
          const ni = row + nx;
          if (!visited[ni] && bytes[ni] >= thByte) {
            visited[ni] = 1;
            queue[qTail++] = ni;
          }
        }
      }
    }
    if (qTail > bestCount) {
      bestCount = qTail;
      bestPixels = queue.slice(0, qTail);
    }
  }

  // If no pixel meets the threshold, preserve soft low-confidence mattes unchanged.
  if (!bestPixels || bestCount === 0) return bytes;
  if (bestCount === n) return bytes;

  // Build binary keep mask for the largest component.
  const keep = new Uint8Array(n);
  for (let i = 0; i < bestCount; i++) keep[bestPixels[i]] = 1;

  const r = Math.max(0, dilateRadius | 0);
  let mask = keep;
  if (r > 0) {
    // O(w*h) separable box dilation (horizontal then vertical sliding sum).
    const horiz = new Uint8Array(n);
    for (let y = 0; y < h; y++) {
      const row = y * w;
      let sum = 0;
      const initEnd = Math.min(w - 1, r);
      for (let x = 0; x <= initEnd; x++) sum += keep[row + x];
      for (let x = 0; x < w; x++) {
        if (sum > 0) horiz[row + x] = 1;
        const addX = x + r + 1;
        if (addX < w) sum += keep[row + addX];
        const subX = x - r;
        if (subX >= 0) sum -= keep[row + subX];
      }
    }
    const vert = new Uint8Array(n);
    for (let x = 0; x < w; x++) {
      let sum = 0;
      const initEnd = Math.min(h - 1, r);
      for (let y = 0; y <= initEnd; y++) sum += horiz[y * w + x];
      for (let y = 0; y < h; y++) {
        if (sum > 0) vert[y * w + x] = 1;
        const addY = y + r + 1;
        if (addY < h) sum += horiz[addY * w + x];
        const subY = y - r;
        if (subY >= 0) sum -= horiz[subY * w + x];
      }
    }
    mask = vert;
  }

  for (let i = 0; i < n; i++) {
    if (!mask[i]) bytes[i] = 0;
  }
  return bytes;
}
