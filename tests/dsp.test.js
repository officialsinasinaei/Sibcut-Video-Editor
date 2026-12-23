import { describe, it, expect } from 'vitest';
import { loadDsp, dspReady, peaks, peaksJS, peaksAndRms, levels, mixRamp, resample, softClip, PeakLimiter } from '../src/media/dsp.js';

function random(n, seed, scale = 1) {
  let x = seed;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    x = (x * 1664525 + 1013904223) >>> 0;
    out[i] = ((x / 4294967296) * 2 - 1) * scale;
  }
  return out;
}

function expectClose(a, b, tol = 1e-5) {
  expect(a.length).toBe(b.length);
  let worst = 0;
  let at = -1;
  for (let i = 0; i < a.length; i++) {
    const d = Math.abs(a[i] - b[i]);
    if (!(d <= worst)) {
      worst = d;
      at = i;
    }
  }
  expect(worst, `largest difference at ${at}: ${a[at]} vs ${b[at]}`).toBeLessThanOrEqual(tol);
}

describe('dsp module', () => {
  it('is immediately ready in pure JS', async () => {
    expect(dspReady()).toBe(true);
    await expect(loadDsp()).resolves.toBe(true);
  });
});

describe('peaks', () => {
  it.each([
    [10_000, 100],
    [1_000, 999],
    [37, 100], // more buckets than samples
    [4_096, 1],
  ])('matches peaksJS for %i samples in %i buckets', (n, buckets) => {
    const data = random(n, n + buckets);
    expect(peaks(data, buckets)).toEqual(peaksJS(data, buckets));
  });

  it('gives (min, max) pairs per bucket', () => {
    const data = Float32Array.from([0.1, -0.5, 0.25, 0.9, -0.2, 0]);
    expect([...peaks(data, 2)]).toEqual([...Float32Array.from([-0.5, 0.25, -0.2, 0.9])]);
  });

  it('returns an empty result for zero buckets', () => {
    expect(peaks(random(10, 1), 0)).toHaveLength(0);
    expect(peaks(random(10, 1), -3)).toHaveLength(0);
  });
});

describe('peaksAndRms', () => {
  it('matches peaks() for min/max and computes per-bucket RMS in [0..1]', () => {
    const data = random(4_000, 99);
    const out = peaksAndRms(data, 50);
    expect(out.data).toEqual(peaks(data, 50));
    expect(out.rms).toHaveLength(50);
    for (let i = 0; i < out.rms.length; i++) {
      expect(out.rms[i]).toBeGreaterThanOrEqual(0);
      expect(out.rms[i]).toBeLessThanOrEqual(1);
    }
  });

  it('computes exact RMS for square, silent, and over-scale buckets', () => {
    const samples = Float32Array.from([
      1, -1, 1, -1,     // bucket 0: min -1, max 1, rms 1
      0, 0, 0, 0,       // bucket 1: min 0, max 0, rms 0
      0.5, 0.5, -0.5, -0.5, // bucket 2: min -0.5, max 0.5, rms 0.5
      2, -2, 2, -2,     // bucket 3: over-scale clamped to rms 1
    ]);
    const out = peaksAndRms(samples, 4);
    expect([...out.data]).toEqual([-1, 1, 0, 0, -0.5, 0.5, -2, 2]);
    expectClose(out.rms, Float32Array.from([1, 0, 0.5, 1]), 1e-6);
  });

  it('returns empty arrays for zero buckets or empty input', () => {
    expect(peaksAndRms(random(10, 1), 0)).toEqual({ data: new Float32Array(0), rms: new Float32Array(0) });
    expect(peaksAndRms(random(10, 1), -2)).toEqual({ data: new Float32Array(0), rms: new Float32Array(0) });
    const emptyData = peaksAndRms(new Float32Array(0), 4);
    expect(emptyData.data).toHaveLength(8);
    expect(emptyData.rms).toHaveLength(4);
    expect(emptyData.rms.every((v) => v === 0)).toBe(true);
  });
});

describe('levels', () => {
  it('measures a full-scale square wave as peak 1 and RMS 1, and silence as 0', () => {
    const square = Float32Array.from({ length: 1000 }, (_, i) => (i % 2 ? 1 : -1));
    expect(levels(square)).toEqual({ peak: 1, rms: 1 });
    expect(levels(new Float32Array(0))).toEqual({ peak: 0, rms: 0 });
    expect(levels(new Float32Array(16))).toEqual({ peak: 0, rms: 0 });
  });
});

describe('mixRamp', () => {
  it('ramps the gain linearly from the first to the last sample', () => {
    const ones = new Float32Array(1000).fill(1);
    const out = mixRamp(new Float32Array(1000), ones, 0, 1);
    expect(out[0]).toBe(0);
    expect(out[999]).toBeCloseTo(1, 5);
    expect(out[500]).toBeCloseTo(500 / 999, 5);
  });

  it('only mixes the overlapping length', () => {
    const dst = new Float32Array(300);
    mixRamp(dst, new Float32Array(10).fill(1), 1, 1);
    expect(dst[9]).toBe(1);
    expect(dst[10]).toBe(0);
  });
});

describe('resample', () => {
  it('matches reference linear interpolation on both fast and fallback paths', () => {
    const src = random(2_000, 3);
    const ref = (s, pos, step, count) => {
      const out = new Float32Array(count);
      let p = pos;
      for (let i = 0; i < count; i++) {
        const idx = Math.floor(p);
        const f = p - idx;
        out[i] = idx < 0 ? 0 : idx + 1 < s.length ? s[idx] + (s[idx + 1] - s[idx]) * f : idx < s.length ? s[idx] : 0;
        p += step;
      }
      return out;
    };
    for (const [pos, step, count] of [
      [0, 1, 1_500],
      [0, 44100 / 48000, 1_500],
      [0.25, 0.5, 1_500],
      [3.7, 1.37, 1_500],
      [-5, 1, 100],
      [1_990, 1, 50],
    ]) {
      expectClose(resample(src, pos, step, count), ref(src, pos, step, count), 0);
    }
  });

  it('is silent past the end of the source and before its start', () => {
    const src = Float32Array.from([1, 2, 3, 4]);
    expect([...resample(src, 2.5, 1, 4)]).toEqual([3.5, 4, 0, 0]);
    expect([...resample(src, -2, 1, 4)]).toEqual([0, 0, 1, 2]);
  });

  it('interpolates linearly between samples', () => {
    const src = Float32Array.from([0, 10]);
    expect([...resample(src, 0, 0.25, 4)]).toEqual([0, 2.5, 5, 7.5]);
  });

  it('never emits NaN when floating-point step accumulation approaches the source end', () => {
    const src = new Float32Array(117).fill(1);
    const out = resample(src, 0, (116 - 1e-13) / 47999, 48000);
    expect(Number.isFinite(out[out.length - 1])).toBe(true);
    for (let i = 0; i < out.length; i++) expect(Number.isFinite(out[i])).toBe(true);
  });
});

describe('softClip', () => {
  it('leaves quiet samples alone and never exceeds full scale', () => {
    const quiet = random(1000, 2, 0.9);
    expect(softClip(quiet.slice())).toEqual(quiet);
    const loud = Float32Array.from({ length: 4001 }, (_, i) => -2 + i / 1000);
    const out = softClip(loud.slice());
    for (const v of out) expect(Math.abs(v)).toBeLessThanOrEqual(1);
    // Monotonic: louder input never comes out quieter.
    for (let i = 1; i < out.length; i++) expect(out[i]).toBeGreaterThanOrEqual(out[i - 1]);
  });
});

describe('PeakLimiter', () => {
  const chunks = (amp, spikes = []) => [0, 1, 2].map((k) => [0, 1].map((c) => Float32Array.from({ length: 4800 }, (_, i) => {
    const at = k * 4800 + i;
    return (spikes.includes(at) ? 1.6 : amp) * Math.sin(at * 0.07 + c);
  })));

  it('passes sound under the threshold bit for bit', () => {
    const lim = new PeakLimiter(48000);
    const parts = chunks(0.89);
    const copy = parts.map((p) => p.map((ch) => ch.slice()));
    parts.forEach((p, k) => lim.process(p, parts[k + 1] || null));
    expect(parts).toEqual(copy);
  });

  it('keeps every sample under the threshold, also for peaks right after a chunk boundary', () => {
    const lim = new PeakLimiter(48000);
    const parts = chunks(0.5, [4801, 4803, 9700, 12000]);
    parts.forEach((p, k) => lim.process(p, parts[k + 1] || null));
    for (const p of parts) for (const ch of p) for (const v of ch) expect(Math.abs(v)).toBeLessThanOrEqual(0.9 + 1e-6);
    // Before the look-ahead reaches the first spike, the sound is untouched.
    expect(parts[0][0][4000]).toBe(Math.fround(0.5 * Math.sin(4000 * 0.07)));
    // And the gain comes all the way back: a second of quiet sound after it passes unchanged.
    const later = [0, 1].map(() => Float32Array.from({ length: 48000 }, (_, i) => 0.5 * Math.sin(i * 0.07)));
    lim.process(later, null);
    const quiet = [0, 1].map(() => Float32Array.from({ length: 4800 }, (_, i) => 0.5 * Math.sin(i * 0.07)));
    const copy = quiet.map((ch) => ch.slice());
    lim.process(quiet, null);
    expect(quiet).toEqual(copy);
  });
});
