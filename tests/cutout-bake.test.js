import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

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
      id: `bake-${nextId++}`,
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

import { US } from '../src/lib/time.js';
import {
  MATTE_MAX_FPS,
  MATTE_MODEL_VERSION,
  MATTE_PREPROCESS_VERSION,
  matteFpsFor,
  matteFrameIdx,
  matteFrameCount,
  clipMatteFrameRange,
  matteCacheKeyForAsset,
  MatteCache,
  prepareCutoutFrames,
  setCutoutProgress,
  getCutoutProgress,
  getCutoutClipProgress,
  clearCutoutProgress,
} from '../src/engine/cutout.js';
import { PlaybackScheduler, PREFETCH_AHEAD_FRAMES, BG_RESUME_DEBOUNCE_MS } from '../src/engine/playback-scheduler.js';
import { CacheRegistry } from '../src/engine/compositor.js';

function makeDiskCache() {
  const store = new Map();
  return {
    store,
    read: vi.fn(async (key, idx) => store.get(`${key}|${idx}`) || null),
    write: vi.fn(async (key, idx, bytes, width, height) => {
      store.set(`${key}|${idx}`, { bytes: new Uint8Array(bytes), width, height });
      return { ok: true };
    }),
    hasFrames: vi.fn(async (key) => {
      const frames = [];
      for (const k of store.keys()) {
        if (k.startsWith(`${key}|`)) frames.push(Number(k.split('|')[1]));
      }
      frames.sort((a, b) => a - b);
      return { count: frames.length, frames };
    }),
  };
}

function makeFakeFrameCache() {
  const map = new Map();
  return {
    frameBytes: 0,
    maxBytes: 100 * 1024 * 1024,
    setPlayhead: vi.fn(),
    has: (aid, idx) => map.has(`${aid}|${idx}`),
    getExact: (aid, idx) => map.get(`${aid}|${idx}`) || null,
    set: (aid, idx, val) => map.set(`${aid}|${idx}`, { ...val, version: 1 }),
  };
}

function makeMatteCache(diskCache, maxBytes = 600_000) {
  const w = 512;
  const h = 512;
  const mc = new MatteCache({ maxBytes, diskCache });
  mc.input = { width: w, height: h };
  mc.inputCtx = { getImageData: () => ({ data: new Uint8ClampedArray(w * h * 4) }) };
  mc.inputW = w;
  mc.inputH = h;
  return { mc, w, h };
}

function makeHost({ project, mc, fps = 60, duration = 0, time = 0, frameCache = makeFakeFrameCache() }) {
  const caches = new CacheRegistry();
  caches.set('matte', mc);
  const decodedSecs = [];
  const host = {
    disposed: false,
    playing: false,
    state: 'paused',
    _epoch: 1,
    _hasCutout: true,
    _loopOverride: null,
    loop: false,
    time,
    store: {
      project,
      fps,
      duration,
      time,
    },
    compositor: { caches },
    frameCache,
    frames: {
      isFailed: () => false,
      openStream: vi.fn(async () => null),
      decodeExact: vi.fn(async (_asset, sec) => {
        decodedSecs.push(sec);
        return { canvas: { width: 512, height: 512 }, ts: sec };
      }),
    },
    previewAsset: (a) => a,
    invalidate: vi.fn(),
    _stopAt: () => duration,
    _startAt: () => 0,
    _enterPlaying(epoch) {
      if (this._epoch === epoch) this.state = 'playing';
    },
  };
  return { host, decodedSecs };
}

describe('canonical 30fps matte indexing', () => {
  it('bumps model/preprocess versions and caps 60fps -> 30fps while keeping 24/25/30fps exact', () => {
    expect(MATTE_MAX_FPS).toBe(30);
    expect(MATTE_MODEL_VERSION).toBe('rvm-rn50-1');
    expect(MATTE_PREPROCESS_VERSION).toBe('native-cc-1');
    expect(PREFETCH_AHEAD_FRAMES).toBeGreaterThanOrEqual(24);
    expect(BG_RESUME_DEBOUNCE_MS).toBe(250);

    const a60 = { id: 'v60', fps: 60, duration: 30 * US };
    expect(matteFpsFor(a60)).toBe(30);
    expect(matteFrameIdx(a60, 0, 60)).toBe(0);
    expect(matteFrameIdx(a60, 1 / 60, 60)).toBe(0);
    expect(matteFrameIdx(a60, 2 / 60, 60)).toBe(1);
    expect(matteFrameIdx(a60, 3 / 60, 60)).toBe(1);
    expect(matteFrameIdx(a60, 1.0, 60)).toBe(30);
    expect(matteFrameCount(a60, 30 * US, 60)).toBe(900);

    const a24 = { id: 'v24', fps: 24, duration: 2 * US };
    expect(matteFpsFor(a24)).toBe(24);
    expect(matteFrameIdx(a24, 5 / 24, 60)).toBe(5);
    expect(matteFrameCount(a24, 2 * US, 60)).toBe(48);

    const a25 = { id: 'v25', fps: 25, duration: 2 * US };
    expect(matteFpsFor(a25)).toBe(25);
    expect(matteFrameIdx(a25, 10 / 25, 60)).toBe(10);
    expect(matteFrameCount(a25, 2 * US, 60)).toBe(50);

    const a30 = { id: 'v30', fps: 30, duration: 2 * US };
    expect(matteFpsFor(a30)).toBe(30);
    expect(matteFrameIdx(a30, 15 / 30, 60)).toBe(15);
    expect(matteFrameCount(a30, 2 * US, 60)).toBe(60);

    const trimmed = { id: 'c1', in: 1 * US, duration: 1 * US, speed: 1, cutout: { feather: 12, shrink: 0, smooth: 30 } };
    expect(clipMatteFrameRange(trimmed, a60, 60)).toEqual({ startIdx: 30, endIdx: 59, total: 30, fps: 30 });

    const frozen = { ...trimmed, freeze: true };
    expect(clipMatteFrameRange(frozen, a60, 60)).toEqual({ startIdx: 30, endIdx: 30, total: 1, fps: 30 });

    const fullRange = clipMatteFrameRange({ id: 'c2', in: 0, duration: 2 * US, speed: 1 }, a30, 30);
    expect(fullRange).toEqual({ startIdx: 0, endIdx: 59, total: 60, fps: 30 });
  });
});

describe('full-clip disk bake and zero-ONNX disk prefetch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearCutoutProgress();
    segMocks.state = 'ready';
    segMocks.drawUpright.mockReturnValue(true);
  });

  afterEach(() => {
    clearCutoutProgress();
  });

  it('bakes past 120 frames AND past 85% RAM cap until 100% disk cached while keeping RAM bounded', async () => {
    const totalSec = 5; // 150 frames at 30fps (> 120 cap!) on a 60fps clip
    const asset = { id: 'a-long', fingerprint: 'fp-long-60', fps: 60, duration: totalSec * US, width: 512, height: 512 };
    const clip = { id: 'c-long', type: 'video', assetId: asset.id, start: 0, in: 0, duration: totalSec * US, speed: 1, opacity: 1, transform: { x: 0, y: 0, scale: 1, rotation: 0 }, cutout: { feather: 12, shrink: 0, smooth: 0 } };
    const project = {
      settings: { width: 512, height: 512, fps: 60 },
      assets: { [asset.id]: asset },
      tracks: [{ id: 't1', kind: 'video', clips: [clip] }],
    };

    const diskCache = makeDiskCache();
    // Tiny 1 MB RAM budget (~3-4 alphas fit -> crosses 85% cap immediately!).
    const { mc, w, h } = makeMatteCache(diskCache, 1_000_000);
    segMocks.segmentFrame.mockImplementation(async () => ({
      bytes: new Uint8Array(w * h).fill(210),
      width: w,
      height: h,
      inferenceMs: 1,
    }));

    const { host } = makeHost({ project, mc, fps: 60, duration: totalSec * US, time: 0 });
    const scheduler = new PlaybackScheduler(host);
    // Mark FrameCache full to confirm Cutout disk bake does NOT stop on FrameCache pressure either.
    host.frameCache.frameBytes = host.frameCache.maxBytes;

    await scheduler.runBgPreanalyze(scheduler.bgGen);
    await mc.waitForDiskQueue(0);
    await new Promise((r) => setTimeout(r, 10));

    const diskKey = matteCacheKeyForAsset(asset);
    expect(mc.totalBytes).toBeLessThanOrEqual(1_000_000);
    expect(diskCache.store.size).toBe(150);
    expect(segMocks.segmentFrame).toHaveBeenCalledTimes(150);
    expect(getCutoutProgress(diskKey).status).toBe('ready');
    expect(getCutoutClipProgress(clip, asset, 60)).toMatchObject({ status: 'ready', done: 150, total: 150, fps: 30 });

    scheduler.dispose();
    mc.dispose();
  });

  it('pauses immediately when playing becomes true and resumes forward from playhead then wraps', async () => {
    const totalSec = 0.4; // 12 frames at 30fps
    const asset = { id: 'a-pr', fingerprint: 'fp-pr', fps: 30, duration: totalSec * US, width: 512, height: 512 };
    const clip = { id: 'c-pr', type: 'video', assetId: asset.id, start: 0, in: 0, duration: totalSec * US, speed: 1, opacity: 1, transform: { x: 0, y: 0, scale: 1, rotation: 0 }, cutout: { feather: 12, shrink: 0, smooth: 0 } };
    const project = {
      settings: { width: 512, height: 512, fps: 30 },
      assets: { [asset.id]: asset },
      tracks: [{ id: 't1', kind: 'video', clips: [clip] }],
    };

    const diskCache = makeDiskCache();
    const { mc, w, h } = makeMatteCache(diskCache, 10 * 1024 * 1024);
    const inferOrder = [];
    const { host } = makeHost({ project, mc, fps: 30, duration: totalSec * US, time: Math.round((8 / 30) * US) });
    const scheduler = new PlaybackScheduler(host);

    let pauseAfter = 2;
    segMocks.segmentFrame.mockImplementation(async () => {
      const n = inferOrder.length + 1;
      inferOrder.push(n);
      if (pauseAfter > 0 && n === pauseAfter) {
        host.playing = true; // Simulate user hitting Play mid-bake!
      }
      return { bytes: new Uint8Array(w * h).fill(180), width: w, height: h, inferenceMs: 1 };
    });

    await scheduler.runBgPreanalyze(scheduler.bgGen);
    await mc.waitForDiskQueue(0);
    await new Promise((r) => setTimeout(r, 10));

    // Stopped immediately after frame 8 & 9 finished instead of baking all 12 frames.
    expect(diskCache.store.size).toBe(2);
    expect(getCutoutProgress(asset).bakeState).toBe('paused');
    const diskKey = matteCacheKeyForAsset(asset);
    expect(diskCache.store.has(`${diskKey}|8`)).toBe(true);
    expect(diskCache.store.has(`${diskKey}|9`)).toBe(true);

    // Pause again and resume -> skips already-baked 8 & 9, bakes 10, 11, then wraps 0..7!
    pauseAfter = 0;
    host.playing = false;
    await scheduler.runBgPreanalyze(scheduler.bgGen);
    await mc.waitForDiskQueue(0);
    await new Promise((r) => setTimeout(r, 10));

    expect(diskCache.store.size).toBe(12);
    expect(segMocks.segmentFrame).toHaveBeenCalledTimes(12); // Zero re-inference of frames 8 & 9!
    expect(getCutoutProgress(asset).status).toBe('ready');

    scheduler.dispose();
    mc.dispose();
  });

  it('supports cancelClipBake and resumeClipBake cleanly', async () => {
    const totalSec = 0.2; // 6 frames at 30fps
    const asset = { id: 'a-cn', fingerprint: 'fp-cn', fps: 30, duration: totalSec * US, width: 512, height: 512 };
    const clip = { id: 'c-cn', type: 'video', assetId: asset.id, start: 0, in: 0, duration: totalSec * US, speed: 1, opacity: 1, transform: { x: 0, y: 0, scale: 1, rotation: 0 }, cutout: { feather: 12, shrink: 0, smooth: 0 } };
    const project = {
      settings: { width: 512, height: 512, fps: 30 },
      assets: { [asset.id]: asset },
      tracks: [{ id: 't1', kind: 'video', clips: [clip] }],
    };

    const diskCache = makeDiskCache();
    const { mc, w, h } = makeMatteCache(diskCache, 10 * 1024 * 1024);
    segMocks.segmentFrame.mockImplementation(async () => ({
      bytes: new Uint8Array(w * h).fill(150),
      width: w,
      height: h,
      inferenceMs: 1,
    }));

    const { host } = makeHost({ project, mc, fps: 30, duration: totalSec * US, time: 0 });
    const scheduler = new PlaybackScheduler(host);

    scheduler.cancelClipBake(asset);
    expect(scheduler.isBakeCanceled(asset)).toBe(true);
    expect(getCutoutProgress(asset).bakeState).toBe('canceled');

    await scheduler.runBgPreanalyze(scheduler.bgGen);
    expect(segMocks.segmentFrame).toHaveBeenCalledTimes(0);

    scheduler.resumeClipBake(asset);
    scheduler.cancelBackground(); // run deterministically in test without timer race
    expect(scheduler.isBakeCanceled(asset)).toBe(false);
    await scheduler.runBgPreanalyze(scheduler.bgGen);
    await mc.waitForDiskQueue(0);
    await new Promise((r) => setTimeout(r, 10));
    expect(diskCache.store.size).toBe(6);
    expect(getCutoutProgress(asset).status).toBe('ready');

    scheduler.dispose();
    mc.dispose();
  });

  it('disk-prefetch serves baked frames in startVideoProducer with 0 ONNX inference calls', async () => {
    const totalSec = 0.5; // 15 frames at 30fps (30 video frames at 60fps)
    const asset = { id: 'a-pf', fingerprint: 'fp-pf', fps: 60, duration: totalSec * US, width: 512, height: 512 };
    const clip = { id: 'c-pf', type: 'video', assetId: asset.id, start: 0, in: 0, duration: totalSec * US, speed: 1, opacity: 1, transform: { x: 0, y: 0, scale: 1, rotation: 0 }, cutout: { feather: 12, shrink: 0, smooth: 0 } };
    const project = {
      settings: { width: 512, height: 512, fps: 60 },
      assets: { [asset.id]: asset },
      tracks: [{ id: 't1', kind: 'video', clips: [clip] }],
    };

    const diskCache = makeDiskCache();
    const { mc, w, h } = makeMatteCache(diskCache, 10 * 1024 * 1024);
    const diskKey = matteCacheKeyForAsset(asset);
    const matte = new Uint8Array(w * h).fill(222);
    for (let i = 0; i < 15; i++) {
      diskCache.store.set(`${diskKey}|${i}`, { bytes: matte, width: w, height: h });
    }

    const { host } = makeHost({ project, mc, fps: 60, duration: totalSec * US, time: 0 });
    host.playing = true;
    host.state = 'playing';
    const scheduler = new PlaybackScheduler(host);

    scheduler.startVideoProducer(host._epoch);
    await new Promise((r) => setTimeout(r, 60));
    host.playing = false;
    scheduler.dispose();

    expect(segMocks.segmentFrame).toHaveBeenCalledTimes(0); // 100% disk prefetch, 0 ONNX!
    expect(diskCache.read).toHaveBeenCalled();
    expect(mc.hasAlpha(asset.id, 0)).toBe(true);
    expect(mc.hasAlpha(asset.id, 1)).toBe(true);

    // Concurrent loadFromDisk calls for the same uncached frame are deduplicated.
    mc._deleteAlphaKey(mc.assetFrameKey(asset.id, 14));
    diskCache.read.mockClear();
    const [r1, r2] = await Promise.all([
      mc.loadFromDisk(asset, 14, { assetId: asset.id, sec: 14 / 30 }),
      mc.loadFromDisk(asset, 14, { assetId: asset.id, sec: 14 / 30 }),
    ]);
    expect(r1).toBeTruthy();
    expect(r2).toBe(r1);
    expect(diskCache.read).toHaveBeenCalledTimes(1);

    mc.dispose();
  });

  it('automatically reschedules background disk bake after urgent requestCutoutFrame completes while paused', async () => {
    const totalSec = 0.2; // 6 frames at 30fps
    const asset = { id: 'a-resched', fingerprint: 'fp-resched', fps: 30, duration: totalSec * US, width: 512, height: 512 };
    const clip = { id: 'c-resched', type: 'video', assetId: asset.id, start: 0, in: 0, duration: totalSec * US, speed: 1, opacity: 1, transform: { x: 0, y: 0, scale: 1, rotation: 0 }, cutout: { feather: 12, shrink: 0, smooth: 0 } };
    const project = {
      settings: { width: 512, height: 512, fps: 30 },
      assets: { [asset.id]: asset },
      tracks: [{ id: 't1', kind: 'video', clips: [clip] }],
    };

    const diskCache = makeDiskCache();
    const { mc, w, h } = makeMatteCache(diskCache, 10 * 1024 * 1024);
    segMocks.segmentFrame.mockImplementation(async () => ({
      bytes: new Uint8Array(w * h).fill(200),
      width: w,
      height: h,
      inferenceMs: 1,
    }));

    const { host } = makeHost({ project, mc, fps: 30, duration: totalSec * US, time: 0 });
    const scheduler = new PlaybackScheduler(host);
    const scheduleSpy = vi.spyOn(scheduler, 'scheduleBgPreanalyze');

    const layer = { kind: 'media', clip, asset, cutout: clip.cutout };
    scheduler.requestCutoutFrame(layer, asset, 0, 0, 0);

    // Wait for urgent frame + debounce timer + background bake to finish.
    const deadline = Date.now() + 2000;
    while (diskCache.store.size < 6 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    await mc.waitForDiskQueue(0);

    expect(scheduleSpy).toHaveBeenCalled();
    expect(diskCache.store.size).toBe(6);
    expect(getCutoutProgress(asset).status).toBe('ready');

    // Also verify runBgPreanalyze reschedules when called while urgentInFlight > 0.
    scheduleSpy.mockClear();
    scheduler.urgentInFlight = 1;
    await scheduler.runBgPreanalyze(scheduler.bgGen);
    expect(scheduleSpy).toHaveBeenCalledTimes(1);
    scheduler.urgentInFlight = 0;

    scheduler.dispose();
    mc.dispose();
  });
});

describe('cutout speed & 02:40 cache-reset regressions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearCutoutProgress();
    segMocks.state = 'ready';
    segMocks.drawUpright.mockReturnValue(true);
  });

  afterEach(() => {
    clearCutoutProgress();
  });

  it('secondary MatteCache / prepareCutoutFrames never resets editor progress from 872/903 to 1/903', async () => {
    const asset = { id: 'a-rip', fingerprint: 'fp-rip', fps: 30, duration: 30.1 * US, width: 406, height: 720 };
    const clip = { id: 'c-rip', type: 'video', assetId: asset.id, start: 0, in: 0, duration: 30.1 * US, speed: 1, cutout: { feather: 12, shrink: 0, smooth: 0 } };
    const diskKey = matteCacheKeyForAsset(asset);
    const fullSet = new Set();
    for (let i = 0; i < 872; i++) fullSet.add(i);
    setCutoutProgress(diskKey, { done: 872, total: 903, bakeState: 'baking', fps: 30, cachedFrames: fullSet });
    expect(Math.round(getCutoutProgress(diskKey).fraction * 100)).toBe(97);

    const diskCache = makeDiskCache();
    diskCache.store.set(`${diskKey}|1`, { bytes: new Uint8Array(64).fill(200), width: 8, height: 8 });

    // 1) Secondary cache with reportProgress: false (what prepareCutoutFrames creates).
    const secondary = new MatteCache({ diskCache, reportProgress: false });
    await secondary.loadFromDisk(asset, 1, { assetId: asset.id, sec: 1 / 30 });
    expect(getCutoutProgress(diskKey).done).toBe(872);
    expect(getCutoutProgress(diskKey).total).toBe(903);
    expect(getCutoutProgress(diskKey).bakeState).toBe('baking');
    secondary.dispose();

    // 2) prepareCutoutFrames on an export compositor must create a non-reporting MatteCache.
    const exportCaches = new CacheRegistry();
    const fakeComp = { caches: exportCaches, personMatte: null };
    const layer = { kind: 'media', clip, asset, cutout: clip.cutout };
    await prepareCutoutFrames(fakeComp, [layer], () => ({ source: { width: 8, height: 8 }, width: 8, height: 8, mediaTime: 1 / 30, fps: 30 })).catch(() => {});
    const exportMc = exportCaches.peek('matte');
    expect(exportMc).toBeTruthy();
    expect(exportMc._reportProgress).toBe(false);
    expect(getCutoutProgress(diskKey).done).toBe(872);
    expect(getCutoutProgress(diskKey).total).toBe(903);
    exportMc.dispose();

    // 3) Even a default-reportProgress secondary cache cannot shrink an already-populated progress set.
    const accidental = new MatteCache({ diskCache });
    await accidental.loadFromDisk(asset, 1, { assetId: asset.id, sec: 1 / 30 });
    expect(getCutoutProgress(diskKey).done).toBe(872);
    expect(getCutoutProgress(diskKey).total).toBe(903);
    accidental.dispose();
  });

  it('skips doomed disk reads in inferFromCanvas after syncDiskFrames knows the frame is missing', async () => {
    const asset = { id: 'a-skip', fingerprint: 'fp-skip', fps: 30, duration: 1 * US, width: 512, height: 512 };
    const clip = { id: 'c-skip', type: 'video', assetId: asset.id, start: 0, in: 0, duration: 1 * US, speed: 1, cutout: { feather: 12, shrink: 0, smooth: 0 } };
    const diskCache = makeDiskCache();
    const { mc, w, h } = makeMatteCache(diskCache, 10 * 1024 * 1024);
    segMocks.segmentFrame.mockResolvedValue({
      bytes: new Uint8Array(w * h).fill(190),
      width: w,
      height: h,
      inferenceMs: 1,
    });

    await mc.syncDiskFrames(asset, 30, 30);
    diskCache.read.mockClear();

    const layer = { kind: 'media', clip, asset, cutout: clip.cutout };
    await mc.inferFromCanvas(layer, {
      assetId: asset.id,
      sourceCanvas: { width: w, height: h },
      ownsSourceCanvas: false,
      sec: 5 / 30,
      frameIdx: 5,
      width: w,
      height: h,
      priority: 'background',
    });

    expect(diskCache.read).not.toHaveBeenCalled();
    expect(segMocks.segmentFrame).toHaveBeenCalledTimes(1);
    await mc.waitForDiskQueue(0);
    mc.dispose();
  });

  it('exposes read-only fpsActual, etaSec, and baking fields on progress objects', () => {
    const key = 'telemetry-key';
    const init = getCutoutProgress(key);
    expect(init.fpsActual).toBe(0);
    expect(init.etaSec).toBeNull();
    expect(init.baking).toBe(false);

    const active = setCutoutProgress(key, { done: 10, total: 100, bakeState: 'baking', fps: 30 });
    expect(active.baking).toBe(true);
    expect(typeof active.fpsActual).toBe('number');
    expect(active.etaSec === null || typeof active.etaSec === 'number').toBe(true);

    const done = setCutoutProgress(key, { done: 100, total: 100, status: 'ready', bakeState: 'ready', fps: 30 });
    expect(done.baking).toBe(false);
    expect(done.etaSec).toBeNull();
  });
});
