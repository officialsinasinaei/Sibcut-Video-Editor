import { describe, it, expect, vi, beforeEach } from 'vitest';

const segMocks = vi.hoisted(() => ({
  state: 'ready',
  segmentFrame: vi.fn(),
  ready: vi.fn(async () => true),
  disposeSpy: vi.fn(),
  resetSpy: vi.fn(),
  drawUpright: vi.fn(() => true),
}));

vi.mock('../src/media/segmenter.js', async (importOriginal) => {
  const actual = await importOriginal();
  let nextId = 1;
  return {
    ...actual,
    segmenterState: () => segMocks.state,
    ready: segMocks.ready,
    createMatteSession: () => ({
      id: `test-${nextId++}`,
      pendingReset: true,
      reset() {
        this.pendingReset = true;
        segMocks.resetSpy(this.id);
      },
      dispose() {
        segMocks.disposeSpy(this.id);
      },
    }),
    segmentFrame: segMocks.segmentFrame,
  };
});

vi.mock('../src/engine/face-render.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    drawUpright: segMocks.drawUpright,
  };
});

import * as cutoutModel from '../src/model/cutout.js';
import { computeMatteDims } from '../src/media/segmenter.js';
import { rgbaToNchw } from '../electron/cutout-ipc.cjs';
import { LAYER_FS } from '../src/engine/shaders.js';
import { MatteCache, prepareCutoutFrames, computeDynamicBudget, matteCacheKeyForAsset, getCutoutProgress, clearCutoutProgress } from '../src/engine/cutout.js';
import { CacheRegistry } from '../src/engine/compositor.js';

function makeFakeCache() {
  const cache = new MatteCache();
  const w = 512;
  const h = 512;
  const getImageData = vi.fn(() => ({ data: new Uint8ClampedArray(w * h * 4) }));
  cache.input = { width: w, height: h };
  cache.inputCtx = { getImageData };
  cache.inputW = w;
  cache.inputH = h;
  return { cache, getImageData, w, h };
}

describe('cutout architecture invariants', () => {
  it('has completely removed legacy fillMatteHoles, stabilizeMatte, shader band-aids, and dead uniforms', () => {
    expect('fillMatteHoles' in cutoutModel).toBe(false);
    expect('stabilizeMatte' in cutoutModel).toBe(false);
    expect(LAYER_FS).not.toMatch(/isWallLike/);
    expect(LAYER_FS).not.toMatch(/refineAndDecontaminate/);
    expect(LAYER_FS).not.toMatch(/u_matteTexel/);
    expect(LAYER_FS).toMatch(/samplePersonMatte/);
  });

  it('computes native-aspect even matte dimensions capped at 720p for RVM ResNet50 FP32', () => {
    expect(computeMatteDims(1920, 1080)).toEqual({ width: 720, height: 406, downsampleRatio: 0.4 });
    expect(computeMatteDims(1080, 1920)).toEqual({ width: 406, height: 720, downsampleRatio: 0.4 });
    expect(computeMatteDims(1280, 720)).toEqual({ width: 720, height: 406, downsampleRatio: 0.4 });
    expect(computeMatteDims(320, 240)).toEqual({ width: 320, height: 240, downsampleRatio: 0.4 });
  });

  it('converts RGBA Uint8ClampedArray to normalized NCHW Float32Array [0, 1]', () => {
    const rgba = new Uint8ClampedArray([
      255, 0, 0, 255,
      0, 255, 0, 255,
    ]);
    const nchw = rgbaToNchw(rgba, 2, 1);
    expect(nchw.length).toBe(6);
    expect(nchw[0]).toBeCloseTo(1, 5);
    expect(nchw[1]).toBeCloseTo(0, 5);
    expect(nchw[2]).toBeCloseTo(0, 5);
    expect(nchw[3]).toBeCloseTo(1, 5);
    expect(nchw[4]).toBeCloseTo(0, 5);
    expect(nchw[5]).toBeCloseTo(0, 5);
  });
});

describe('MatteCache integration: enclosed holes, soft alpha, seek reset, coalescing, and transitions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    segMocks.state = 'ready';
    segMocks.drawUpright.mockReturnValue(true);
  });

  it('preserves enclosed background pockets and continuous hair soft-alpha via prepare()', async () => {
    const { cache, w, h } = makeFakeCache();
    // Build a continuous alpha matte with a person torso/arms ring, soft 0.35 hair fringe, and 0.0 interior pocket.
    const matte = new Float32Array(w * h);
    for (let y = 2; y < 14; y++) {
      for (let x = 2; x < 14; x++) matte[y * w + x] = 0.98;
    }
    matte[2 * w + 1] = 0.35; // soft hair strand
    for (let y = 6; y < 10; y++) {
      for (let x = 6; x < 10; x++) matte[y * w + x] = 0.0; // enclosed arms-on-hips pocket
    }
    segMocks.segmentFrame.mockResolvedValueOnce({ data: matte, width: w, height: h, inferenceMs: 12 });

    const layer = { kind: 'media', clip: { id: 'c1' }, cutout: { feather: 25, shrink: 0, smooth: 0 } };
    const info = { key: 'k1', dynamic: true, source: { currentTime: 0.0 }, width: w, height: h };
    const entry = await cache.prepare(layer, info);

    expect(entry).toBeTruthy();
    // Bottom-to-top WebGL upload row order: row y maps to (h - 1 - y).
    expect(entry.bytes[(h - 1 - 7) * w + 7]).toBe(0); // enclosed pocket stays 100% transparent
    expect(entry.bytes[(h - 1 - 3) * w + 7]).toBe(250); // torso stays opaque
    expect(entry.bytes[(h - 1 - 2) * w + 1]).toBe(Math.round(0.35 * 255)); // continuous soft hair alpha preserved

    cache.dispose();
    expect(segMocks.disposeSpy).toHaveBeenCalledTimes(1);
  });

  it('keeps recurrent state on sequential frames and calls session.reset() on backward seek and large jump', async () => {
    const { cache, w, h } = makeFakeCache();
    segMocks.segmentFrame.mockImplementation(async () => ({
      data: new Float32Array(w * h).fill(0.5),
      width: w,
      height: h,
      inferenceMs: 10,
    }));

    const layer = { kind: 'media', clip: { id: 'c1' }, cutout: { feather: 25, shrink: 0, smooth: 0 } };
    const mkInfo = (t) => ({ key: 'k1', dynamic: true, source: { currentTime: t }, width: w, height: h });

    await cache.prepare(layer, mkInfo(0.0));
    expect(segMocks.resetSpy).toHaveBeenCalledTimes(1); // initial frame resets

    await cache.prepare(layer, mkInfo(0.04)); // sequential forward (+40ms <= 0.25s)
    expect(segMocks.resetSpy).toHaveBeenCalledTimes(1); // recurrent state kept!

    await cache.prepare(layer, mkInfo(0.01)); // backward seek
    expect(segMocks.resetSpy).toHaveBeenCalledTimes(2); // reset triggered!

    await cache.prepare(layer, mkInfo(1.5)); // large forward jump (> 0.25s)
    expect(segMocks.resetSpy).toHaveBeenCalledTimes(3); // reset triggered!
    cache.dispose();
  });

  it('coalesces pending frames in get() without synchronous getImageData stalls and awaits in prepare()', async () => {
    const { cache, getImageData, w, h } = makeFakeCache();
    let resolveFirst;
    segMocks.segmentFrame
      .mockImplementationOnce(() => new Promise((r) => { resolveFirst = r; }))
      .mockImplementation(async () => ({ data: new Float32Array(w * h).fill(0.8), width: w, height: h, inferenceMs: 8 }));

    const layer = { kind: 'media', clip: { id: 'c1' }, cutout: { feather: 25, shrink: 0, smooth: 0 } };
    const mkInfo = (t) => ({ key: 'k1', dynamic: true, source: { currentTime: t }, width: w, height: h });

    // Frame 0 schedules on microtask: 0 synchronous getImageData calls!
    expect(cache.get(layer, mkInfo(0.0))).toBeNull();
    expect(getImageData).toHaveBeenCalledTimes(0);
    await Promise.resolve();
    expect(getImageData).toHaveBeenCalledTimes(1);

    // Frames 1 and 2 arrive while inFlight: neither triggers synchronous getImageData!
    expect(cache.get(layer, mkInfo(0.033))).toBeNull();
    expect(cache.get(layer, mkInfo(0.066))).toBeNull();
    expect(getImageData).toHaveBeenCalledTimes(1);

    // Complete frame 0 and await export prepare() on frame 3
    resolveFirst({ data: new Float32Array(w * h).fill(0.9), width: w, height: h, inferenceMs: 8 });
    const prepared = await cache.prepare(layer, mkInfo(0.1));
    expect(prepared).toBeTruthy();
    expect(prepared.sec).toBeCloseTo(0.1, 5);
    // Only 1 coalesced pending frame (0.066) + 1 prepare frame (0.1) ran after frame 0!
    expect(segMocks.segmentFrame).toHaveBeenCalledTimes(3);
    cache.dispose();
  });

  it('prepares cutout mattes inside transition layers during export', async () => {
    const { cache, w, h } = makeFakeCache();
    segMocks.segmentFrame.mockImplementation(async () => ({
      data: new Float32Array(w * h).fill(0.75),
      width: w,
      height: h,
      inferenceMs: 5,
    }));

    const caches = new CacheRegistry();
    caches.set('matte', cache);
    const comp = { caches };
    const from = { kind: 'media', clip: { id: 'c-from', cutout: { feather: 25, shrink: 0, smooth: 0 } } };
    const to = { kind: 'media', clip: { id: 'c-to', cutout: { feather: 25, shrink: 0, smooth: 0 } } };
    const resolve = (l) => ({ key: l.clip.id, dynamic: true, source: { currentTime: 0.2 }, width: w, height: h });

    await prepareCutoutFrames(comp, [{ kind: 'transition', from, to }], resolve);
    expect(segMocks.segmentFrame).toHaveBeenCalledTimes(2);
    expect(cache.entries.has('c-from')).toBe(true);
    expect(cache.entries.has('c-to')).toBe(true);
    cache.dispose();
  });

  it('enforces byte-budgeted alpha LRU and never returns wrong-frame mattes', async () => {
    const { w, h } = makeFakeCache();
    // 512x512 alpha = 262,144 B + thumb (192 B) ≈ 262 KB per entry.
    const cache = new MatteCache({ maxBytes: 400_000 });
    cache.input = { width: w, height: h };
    cache.inputCtx = { getImageData: () => ({ data: new Uint8ClampedArray(w * h * 4) }) };
    cache.inputW = w;
    cache.inputH = h;

    segMocks.segmentFrame.mockImplementation(async () => ({
      bytes: new Uint8Array(w * h).fill(200),
      width: w,
      height: h,
      inferenceMs: 4,
    }));

    const layer = { kind: 'media', clip: { id: 'c1', cutout: { feather: 25, shrink: 0, smooth: 0 } } };
    const canvas0 = { width: 100, height: 100 };
    const canvas1 = { width: 100, height: 100 };

    const p0 = await cache.inferFromCanvas(layer, { assetId: 'a1', sourceCanvas: canvas0, ownsSourceCanvas: true, sec: 0, frameIdx: 0, width: 100, height: 100 });
    expect(p0).toBeTruthy();
    expect(cache.hasAlpha('a1', 0)).toBe(true);
    // Owned input canvas is released immediately — MatteCache retains zero video pixel canvases.
    expect(canvas0.width).toBe(0);
    expect(canvas0.height).toBe(0);

    // Storing alpha 1 overflows 400 KB budget and must evict alpha 0.
    const p1 = await cache.inferFromCanvas(layer, { assetId: 'a1', sourceCanvas: canvas1, ownsSourceCanvas: true, sec: 0.033, frameIdx: 1, width: 100, height: 100 });
    expect(p1).toBeTruthy();
    expect(cache.hasAlpha('a1', 0)).toBe(false);
    expect(cache.hasAlpha('a1', 1)).toBe(true);
    expect(canvas1.width).toBe(0);
    expect(canvas1.height).toBe(0);
    expect(cache.totalBytes).toBeLessThanOrEqual(400_000);

    // Asking for evicted frame 0 via getAlphaPacket or get() must NEVER return frame 1's matte!
    expect(cache.getAlphaPacket('c1', 'a1', 0, layer)).toBeNull();
    expect(cache.get(layer, { key: 'vid:c1', source: { currentTime: 0 }, fps: 30, width: 100, height: 100 })).toBeNull();
    cache.dispose();
  });

  it('shares compact asset alphas across clip splits, updates smooth lazily, and reconciles deletions', async () => {
    const { w, h } = makeFakeCache();
    const cache = new MatteCache({ maxBytes: 200 * 1024 * 1024 });
    cache.input = { width: w, height: h };
    cache.inputCtx = { getImageData: () => ({ data: new Uint8ClampedArray(w * h * 4) }) };
    cache.inputW = w;
    cache.inputH = h;

    segMocks.segmentFrame
      .mockResolvedValueOnce({ bytes: new Uint8Array(w * h).fill(100), width: w, height: h, inferenceMs: 2 })
      .mockResolvedValueOnce({ bytes: new Uint8Array(w * h).fill(140), width: w, height: h, inferenceMs: 2 });

    const asset = { id: 'asset-shared', width: 1000, height: 1000 };
    const leftClip = { id: 'clip-left', cutout: { feather: 25, shrink: 0, smooth: 0 } };
    const rightClip = { id: 'clip-right', cutout: { feather: 25, shrink: 0, smooth: 80 } };
    const c0 = { width: 1000, height: 1000 };
    const c1 = { width: 1000, height: 1000 };

    await cache.inferFromCanvas({ clip: leftClip, cutout: leftClip.cutout, asset }, { assetId: asset.id, sourceCanvas: c0, ownsSourceCanvas: true, sec: 0, frameIdx: 0, width: 1000, height: 1000 });
    await cache.inferFromCanvas({ clip: leftClip, cutout: leftClip.cutout, asset }, { assetId: asset.id, sourceCanvas: c1, ownsSourceCanvas: true, sec: 0.033, frameIdx: 1, width: 1000, height: 1000 });

    // Input canvases were released immediately while compact alphas stay warm (< 600 KB total alphas).
    expect(c0.width).toBe(0);
    expect(c1.width).toBe(0);
    expect(cache.hasAlpha(asset.id, 0)).toBe(true);
    expect(cache.hasAlpha(asset.id, 1)).toBe(true);
    expect(cache.alphaBytes).toBeLessThan(600_000);

    // A split/duplicate clip sharing asset-shared reuses alpha 1 with 0 ONNX calls and recomputes smooth lazily.
    const fcCanvas = { width: 100, height: 100 };
    const pktRight = cache.getAlphaPacket(rightClip.id, asset.id, 1, { clip: rightClip, cutout: rightClip.cutout, asset }, { sourceCanvas: fcCanvas, sec: 0.033, width: 100, height: 100 });
    expect(pktRight).toBeTruthy();
    expect(pktRight.sourceCanvas).toBe(fcCanvas);
    expect(pktRight.bytes[0]).toBeLessThan(140); // stabilized toward frame 0's 100
    expect(segMocks.segmentFrame).toHaveBeenCalledTimes(2);

    // Reconcile drops removed clip entries & deleted assets.
    cache.reconcile({ tracks: [{ clips: [rightClip] }], assets: { [asset.id]: asset } });
    expect(cache.entries.has('clip-left')).toBe(false);
    expect(cache.entries.has('clip-right')).toBe(true);
    cache.reconcile({ tracks: [{ clips: [] }], assets: {} });
    expect(cache.entries.size).toBe(0);
    expect(cache.alphas.size).toBe(0);
    cache.dispose();
  });

  it('evicts frames farthest from active playhead first while protecting active window and supporting scrubPreview bypass', async () => {
    const { w, h } = makeFakeCache();
    // Each alpha ~262 KB -> 850 KB cap holds 3 alphas; storing 4th forces distance-weighted eviction.
    const cache = new MatteCache({ maxBytes: 850_000 });
    cache.protectedRadius = 60;
    cache.input = { width: w, height: h };
    cache.inputCtx = { getImageData: () => ({ data: new Uint8ClampedArray(w * h * 4) }) };
    cache.inputW = w;
    cache.inputH = h;

    segMocks.segmentFrame.mockImplementation(async (_r, width, height, _s, opts) => ({
      bytes: new Uint8Array(width * height).fill(opts?.priority === 'urgent' ? 180 : 120),
      width,
      height,
      inferenceMs: 3,
    }));

    const layer = { kind: 'media', clip: { id: 'c1', cutout: { feather: 25, shrink: 0, smooth: 0 } } };
    const makeFakeCanvas = () => ({ width: 512, height: 512 });

    await cache.inferFromCanvas(layer, { assetId: 'a1', sourceCanvas: makeFakeCanvas(), ownsSourceCanvas: false, sec: 1.67, frameIdx: 50, priority: 'urgent', seq: 1 });
    await cache.inferFromCanvas(layer, { assetId: 'a1', sourceCanvas: makeFakeCanvas(), ownsSourceCanvas: false, sec: 1.70, frameIdx: 51, priority: 'urgent', seq: 2 });
    cache.setPlayhead('a1', 51);
    await cache.inferFromCanvas(layer, { assetId: 'a1', sourceCanvas: makeFakeCanvas(), ownsSourceCanvas: false, sec: 83.3, frameIdx: 2500, priority: 'background' });

    // Storing frame 52 overflows 850 KB alpha cap -> must evict distant frame 2500 first, protecting near-playhead 50 & 51!
    await cache.inferFromCanvas(layer, { assetId: 'a1', sourceCanvas: makeFakeCanvas(), ownsSourceCanvas: false, sec: 1.73, frameIdx: 52, priority: 'urgent', seq: 3 });
    expect(cache.hasAlpha('a1', 2500)).toBe(false);
    expect(cache.hasAlpha('a1', 50)).toBe(true);
    expect(cache.hasAlpha('a1', 51)).toBe(true);
    expect(cache.hasAlpha('a1', 52)).toBe(true);

    // scrubPreview: true bypasses neighbor smoothing even when clip smooth > 0.
    const smoothLayer = { kind: 'media', clip: { id: 'c1', cutout: { feather: 25, shrink: 0, smooth: 80 } } };
    const clipEntry = cache._entry('c1');
    const pktScrub = cache._buildPacket(clipEntry, smoothLayer, cache.alphas.get('a1|51'), { width: 50, height: 50, scrubPreview: true });
    expect(pktScrub.bytes).toBe(pktScrub.rawAlpha);

    // Verify dynamic budget adjusts scaling for low/high memory without mutating explicit fixedBudget caches.
    const lowBudget = computeDynamicBudget({ totalMemMB: 4096, freeMemMB: 1024, width: 1920, height: 1080 });
    expect(lowBudget.maxBytes).toBe(128 * 1024 * 1024);
    expect(lowBudget.maxFrameBytes).toBe(0);

    // Canceled urgent call returning null does not crash or corrupt cache.
    segMocks.segmentFrame.mockResolvedValueOnce(null);
    const canceled = await cache.inferFromCanvas(layer, { assetId: 'a1', sourceCanvas: makeFakeCanvas(), ownsSourceCanvas: false, sec: 1.77, frameIdx: 53, priority: 'urgent', seq: 4 });
    expect(canceled).toBeNull();
    expect(cache.hasAlpha('a1', 53)).toBe(false);
    cache.dispose();
  });

  it('evicts down to 85% low-watermark when hitting 100%, bounds getCoherentAlphaPacket lookup, and accounts e.ov bytes in viewBytes', async () => {
    const { w, h } = makeFakeCache();
    // 512x512 alpha + 192B thumb = 262,336 B. 20 entries ≈ 5.25 MB, budget = 5 MB.
    const maxBytes = 5 * 1024 * 1024;
    const cache = new MatteCache({ maxBytes });
    cache.input = { width: w, height: h };
    cache.inputCtx = { getImageData: () => ({ data: new Uint8ClampedArray(w * h * 4) }) };
    cache.inputW = w;
    cache.inputH = h;

    segMocks.segmentFrame.mockImplementation(async () => ({
      bytes: new Uint8Array(w * h).fill(180),
      width: w,
      height: h,
      inferenceMs: 2,
    }));

    const layer = { kind: 'media', clip: { id: 'c1', cutout: { feather: 25, shrink: 0, smooth: 0 } } };
    let sawEvictionDrop = false;
    let prevBytes = 0;
    for (let i = 0; i < 21; i++) {
      await cache.inferFromCanvas(layer, { assetId: 'a1', sourceCanvas: { width: 32, height: 32 }, ownsSourceCanvas: false, sec: i / 30, frameIdx: i });
      if (cache.totalBytes < prevBytes) {
        // The moment eviction triggered after crossing 100%, budget must drop to <= 85% low-watermark.
        expect(cache.totalBytes).toBeLessThanOrEqual(Math.floor(maxBytes * 0.85));
        sawEvictionDrop = true;
      }
      prevBytes = cache.totalBytes;
    }
    expect(sawEvictionDrop).toBe(true);
    expect(cache.totalBytes).toBeLessThanOrEqual(maxBytes);

    // getCoherentAlphaPacket must NOT scan all alphas when none match resolveFrameCanvas.
    let resolveCalls = 0;
    const miss = cache.getCoherentAlphaPacket('c1', 'a1', () => { resolveCalls++; return null; }, layer, { width: 32, height: 32 });
    expect(miss).toBeNull();
    expect(resolveCalls).toBeLessThanOrEqual(18);

    // Stroke override buffer (e.ov) must be accounted in viewBytes and freed on dispose.
    const strokedLayer = {
      kind: 'media',
      clip: { id: 'c-stroke', cutout: { feather: 25, shrink: 0, smooth: 0, strokes: [{ keep: true, size: 0.1, pts: [[0.5, 0.5]] }] } },
    };
    const latestIdx = 20;
    const vbBefore = cache.viewBytes;
    const pkt = cache.getAlphaPacket('c-stroke', 'a1', latestIdx, strokedLayer, { width: 32, height: 32, sourceCanvas: { width: 32, height: 32 } });
    expect(pkt).toBeTruthy();
    const ovBytes = cache.entries.get('c-stroke').ovBytes;
    expect(ovBytes).toBeGreaterThan(0);
    expect(cache.viewBytes).toBeGreaterThanOrEqual(vbBefore + ovBytes);

    cache.dispose();
    expect(cache.viewBytes).toBe(0);
  });

  it('hydrates RAM misses from disk cache without calling ONNX inference and writes new frames asynchronously', async () => {
    clearCutoutProgress();
    const { w, h } = makeFakeCache();
    const stored = new Map();
    const diskCache = {
      read: vi.fn(async (key, idx) => stored.get(`${key}|${idx}`) || null),
      write: vi.fn(async (key, idx, bytes, width, height) => {
        stored.set(`${key}|${idx}`, { bytes: new Uint8Array(bytes), width, height });
        return { ok: true };
      }),
      hasFrames: vi.fn(async (key) => {
        const frames = [];
        for (const k of stored.keys()) {
          if (k.startsWith(`${key}|`)) frames.push(Number(k.split('|')[1]));
        }
        return { count: frames.length, frames };
      }),
    };

    const asset = { id: 'vid-1', fingerprint: 'sha-abc123', duration: 2 * 1e6 / 30, fps: 30, width: 512, height: 512 };
    const k1 = matteCacheKeyForAsset(asset);
    const k2 = matteCacheKeyForAsset({ ...asset, id: 'vid-copy' });
    expect(k1).toBe(k2); // keyed by fingerprint + model + preprocess version, never clip/copy id!

    // Pre-populate frame 0 on disk.
    const diskBytes = new Uint8Array(w * h).fill(222);
    stored.set(`${k1}|0`, { bytes: diskBytes, width: w, height: h });

    const cache = new MatteCache({ maxBytes: 10 * 1024 * 1024, diskCache });
    cache.input = { width: w, height: h };
    cache.inputCtx = { getImageData: () => ({ data: new Uint8ClampedArray(w * h * 4) }) };
    cache.inputW = w;
    cache.inputH = h;

    segMocks.segmentFrame.mockResolvedValueOnce({ bytes: new Uint8Array(w * h).fill(180), width: w, height: h, inferenceMs: 9 });
    const layer = { kind: 'media', asset, clip: { id: 'clip-1', cutout: { feather: 12, shrink: 0, smooth: 0 } } };

    // Frame 0 hits disk cache -> 0 ONNX calls!
    const pkt0 = await cache.inferFromCanvas(layer, { assetId: asset.id, sourceCanvas: { width: w, height: h }, ownsSourceCanvas: false, sec: 0, frameIdx: 0, width: w, height: h });
    expect(pkt0).toBeTruthy();
    expect(pkt0.bytes[0]).toBe(222);
    expect(segMocks.segmentFrame).toHaveBeenCalledTimes(0);
    expect(getCutoutProgress(asset).status).toBe('analyzing');

    // Frame 1 misses disk cache -> runs ONNX and writes to disk asynchronously.
    const pkt1 = await cache.inferFromCanvas(layer, { assetId: asset.id, sourceCanvas: { width: w, height: h }, ownsSourceCanvas: false, sec: 1 / 30, frameIdx: 1, width: w, height: h });
    expect(pkt1).toBeTruthy();
    expect(segMocks.segmentFrame).toHaveBeenCalledTimes(1);
    await new Promise((r) => setTimeout(r, 0));
    expect(diskCache.write).toHaveBeenCalledWith(k1, 1, expect.any(Uint8Array), w, h);
    expect(getCutoutProgress(asset).status).toBe('ready');

    cache.dispose();
    clearCutoutProgress();
  });
});
