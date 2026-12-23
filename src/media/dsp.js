/**
 * Pure JavaScript audio sample kernels.
 *
 * Previously backed by a Rust/WASM module (wasm/dsp), removed after Node V8
 * benchmarks showed pure JS ties or beats WASM across production chunk sizes
 * once linear-memory copy overhead is included (1.6x–2.2x faster on resample
 * with split-loop bounds checking, ~1.9x faster on mixRamp(256), ~2.0x faster
 * on quiet softClip after PeakLimiter).
 */

export async function loadDsp() {
  return true;
}

export function peaksJS(data, buckets) {
  const out = new Float32Array(buckets * 2);
  const len = data.length;
  for (let b = 0; b < buckets; b++) {
    const start = Math.floor((b * len) / buckets);
    const end = Math.min(len, Math.max(start + 1, Math.floor(((b + 1) * len) / buckets)));
    let lo = 0;
    let hi = 0;
    if (start < end) {
      lo = Infinity;
      hi = -Infinity;
      for (let i = start; i < end; i++) {
        const s = data[i];
        if (s < lo) lo = s;
        if (s > hi) hi = s;
      }
    }
    out[b * 2] = lo;
    out[b * 2 + 1] = hi;
  }
  return out;
}

/** Interleaved (min, max) per bucket over data. */
export function peaks(data, buckets) {
  return peaksJS(data, Math.max(0, buckets));
}

/**
 * Interleaved (min, max) peaks and per-bucket RMS [0..1] over mono samples.
 * Returns `{ data: Float32Array (2 * buckets), rms: Float32Array (buckets) }`.
 */
export function peaksAndRms(mono, buckets) {
  const bCount = Math.max(0, Math.floor(Number(buckets) || 0));
  const data = new Float32Array(bCount * 2);
  const rms = new Float32Array(bCount);
  const len = mono?.length || 0;
  if (bCount === 0 || len === 0) return { data, rms };
  for (let b = 0; b < bCount; b++) {
    const start = Math.floor((b * len) / bCount);
    const end = Math.min(len, Math.max(start + 1, Math.floor(((b + 1) * len) / bCount)));
    if (start >= end) continue;
    let lo = Infinity;
    let hi = -Infinity;
    let sumSq = 0;
    for (let i = start; i < end; i++) {
      const s = mono[i];
      if (s < lo) lo = s;
      if (s > hi) hi = s;
      sumSq += s * s;
    }
    data[b * 2] = lo;
    data[b * 2 + 1] = hi;
    const val = Math.sqrt(sumSq / (end - start));
    rms[b] = val > 1 ? 1 : val > 0 ? val : 0;
  }
  return { data, rms };
}

/** { peak, rms } of a buffer. */
export function levels(data) {
  let peak = 0;
  let sum = 0;
  for (let i = 0; i < data.length; i++) {
    const s = data[i];
    const a = s < 0 ? -s : s;
    if (a > peak) peak = a;
    sum += s * s;
  }
  return { peak, rms: data.length ? Math.sqrt(sum / data.length) : 0 };
}

/** dst += src * gain ramping g0 -> g1 (mutates dst). */
export function mixRamp(dst, src, g0, g1) {
  const n = Math.min(dst.length, src.length);
  // Gain from the sample index in f64: summing a rounded step drifts audibly on long buffers.
  const step = n > 1 ? (g1 - g0) / (n - 1) : 0;
  for (let i = 0; i < n; i++) dst[i] += src[i] * (g0 + step * i);
  return dst;
}

/** Linear resample of src from fractional pos by step into a new array of count samples. */
export function resample(src, pos, step, count) {
  const out = new Float32Array(count);
  const len = src.length;
  if (count <= 0 || len === 0) return out;
  const end = pos + (count - 1) * step;
  const drift = count * Number.EPSILON * (Math.abs(end) + Math.abs(step) + 1) * 4;
  // Fast in-bounds path avoids per-sample negative/tail branches on typical chunks.
  // Reserve drift headroom so repeated `p += step` cannot step past `len - 1` into `undefined`.
  if (step >= 0 && pos >= 0 && end + 1 + drift < len && end + drift < 0x80000000) {
    let p = pos;
    for (let i = 0; i < count; i++) {
      const idx = p | 0;
      const a = src[idx];
      out[i] = a + (src[idx + 1] - a) * (p - idx);
      p += step;
    }
    return out;
  }
  let p = pos;
  for (let i = 0; i < count; i++) {
    const idx = Math.floor(p);
    const f = p - idx;
    out[i] = idx < 0 ? 0 : idx + 1 < len ? src[idx] + (src[idx + 1] - src[idx]) * f : idx < len ? src[idx] : 0;
    p += step;
  }
  return out;
}

/**
 * Look-ahead peak limiter for the final mix, streaming over chunks. The
 * gain eases down over the look-ahead before a peak (so no sample goes over
 * the threshold and nothing is clipped) and recovers smoothly after it;
 * the channels share one gain so the stereo image holds. Sound that stays
 * under the threshold passes bit for bit.
 */
export class PeakLimiter {
  constructor(sampleRate, { threshold = 0.9, lookAheadMs = 5, releaseMs = 80 } = {}) {
    this.t = threshold;
    this.L = Math.max(1, Math.round((lookAheadMs * sampleRate) / 1000));
    this.rel = 1 - Math.exp(-1 / ((releaseMs * sampleRate) / 1000));
    this.g = 1;
  }

  /**
   * Limit cur (planar channels, in place) given the start of the chunk that
   * follows it (next, or null at the end). Chunks must come in order.
   */
  process(cur, next) {
    const { t, L } = this;
    const n = cur[0].length;
    const nNext = next ? Math.min(L, next[0].length) : 0;
    const over = (chs, len) => {
      for (const ch of chs) {
        for (let i = 0; i < len; i++) if (ch[i] > t || ch[i] < -t) return true;
      }
      return false;
    };
    // Nothing near the threshold and no gain to recover: leave the sound as it is.
    if (this.g === 1 && !over(cur, n) && !(next && over(next, nNext))) return cur;
    // Gain each sample may have at most: 1, or what brings its peak to the threshold.
    let att = null;
    for (let j = 0; j < n + nNext; j++) {
      const chs = j < n ? cur : next;
      const k = j < n ? j : j - n;
      let peak = 0;
      for (let c = 0; c < chs.length; c++) {
        const v = Math.abs(chs[c][k]);
        if (v > peak) peak = v;
      }
      if (!(peak > t)) continue;
      const r = t / peak;
      att ||= new Float32Array(n).fill(1);
      // Ease down over the look-ahead so the gain is r when the peak arrives.
      for (let i = Math.max(0, j - L); i <= Math.min(j, n - 1); i++) {
        const v = r + ((1 - r) * (j - i)) / L;
        if (v < att[i]) att[i] = v;
      }
    }
    let g = this.g;
    if (!att && g === 1) return cur;
    const { rel } = this;
    for (let i = 0; i < n; i++) {
      g += (1 - g) * rel;
      if (g > 1 - 1e-6) g = 1;
      if (att && att[i] < g) g = att[i];
      if (g !== 1) for (const ch of cur) ch[i] *= g;
    }
    this.g = g;
    return cur;
  }
}

/** Gentle limiter so summed tracks never clip harshly (mutates buf). */
export function softClip(buf) {
  // Rational approximation that reaches exactly 1 with zero slope at x = 3.
  const t = (x) => (x > 3 ? 1 : (x * (27 + x * x)) / (27 + 9 * x * x));
  for (let i = 0; i < buf.length; i++) {
    const x = buf[i];
    if (x > 0.9) buf[i] = 0.9 + 0.1 * t((x - 0.9) * 10);
    else if (x < -0.9) buf[i] = -0.9 - 0.1 * t((-x - 0.9) * 10);
  }
  return buf;
}

export function dspReady() {
  return true;
}
