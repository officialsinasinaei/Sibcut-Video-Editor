import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  DPDFNET_MODEL_VERSION,
  denoiseCacheKey,
  blendDryWet,
  interleaveChannels,
  deinterleaveChannels,
  ensureDenoised,
  getMemoryCachedDenoised,
  clearDenoisedCache,
} from '../src/media/dpdfnet.js';
import { defaultAudioFx, normalizeAudioFx, chainSettings } from '../src/model/audio.js';
import { renderAudio } from '../src/engine/audio-mix.js';
import { createProject, makeTrack, makeClip } from '../src/model/project.js';
import { createInspector } from '../src/ui/inspector/index.js';
import { EditorStore } from '../src/model/store.js';
import { createActions } from '../src/ui/actions.js';
import { findClip } from '../src/model/timeline.js';
import { US } from '../src/lib/time.js';
import { fixture, clip } from './helpers.js';

const work = vi.hoisted(() => ({ decode: null }));
vi.mock('../src/media/audio-analysis.js', async (original) => ({
  ...await original(),
  decodeClipSound: async (...args) => {
    if (work.decode) return work.decode(...args);
    return {
      sampleRate: 8000,
      channels: [new Float32Array(800).fill(0.5)],
    };
  },
}));

function makeMockBridge({ cached = null, processImpl = null } = {}) {
  const listeners = new Set();
  const bridge = {
    status: vi.fn(async () => ({ available: true, dir: '/models', model: 'dpdfnet.onnx', sampleRate: 48000, missing: [] })),
    getCached: vi.fn(async () => cached || { found: false }),
    process: vi.fn(async (payload) => {
      if (processImpl) return processImpl(payload, (ev) => listeners.forEach((cb) => cb(ev)));
      const wet = new Float32Array(payload.pcm.length).fill(0.25);
      return { pcm: wet, sampleRate: payload.sampleRate, channels: payload.channels, cached: false };
    }),
    cancel: vi.fn(async () => true),
    onProgress: vi.fn((cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    }),
  };
  return { bridge, emit: (ev) => listeners.forEach((cb) => cb(ev)) };
}

beforeEach(() => {
  clearDenoisedCache();
  work.decode = null;
});

afterEach(() => {
  clearDenoisedCache();
  delete window.sibcutDesktop;
  document.querySelector('.toasts')?.replaceChildren();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('denoiseCacheKey', () => {
  it('is deterministic and includes hash/id, size, duration, and model version', () => {
    const a = { id: 'clip-1', hash: 'abc123', size: 4096, duration: 5_000_000 };
    const k1 = denoiseCacheKey(a);
    const k2 = denoiseCacheKey({ ...a });
    expect(k1).toBe(k2);
    expect(k1).toContain(DPDFNET_MODEL_VERSION);
    expect(k1).toContain('abc123');
    expect(k1).toContain('4096');
    expect(k1).toContain('5000000');
  });

  it('falls back to asset.id when hash is absent and changes with asset fields or version', () => {
    const base = { id: 'asset:1/test', size: 100, duration: 200 };
    const kId = denoiseCacheKey(base);
    expect(kId).toContain('asset-1-test');
    expect(denoiseCacheKey({ ...base, size: 101 })).not.toBe(kId);
    expect(denoiseCacheKey({ ...base, duration: 201 })).not.toBe(kId);
    expect(denoiseCacheKey(base, 'dpdfnet-v2')).not.toBe(kId);
  });
});

describe('blendDryWet & interleave helpers', () => {
  it('blends dry and wet cleanly across 0..1 and clamps out-of-range amounts', () => {
    const dry = new Float32Array([1, 0, -1, 0.5]);
    const wet = new Float32Array([0, 1, 1, -0.5]);

    expect([...blendDryWet(dry, wet, 0)]).toEqual([1, 0, -1, 0.5]);
    expect([...blendDryWet(dry, wet, -2)]).toEqual([1, 0, -1, 0.5]);
    expect([...blendDryWet(dry, wet, 1)]).toEqual([0, 1, 1, -0.5]);
    expect([...blendDryWet(dry, wet, 5)]).toEqual([0, 1, 1, -0.5]);
    expect([...blendDryWet(dry, wet, 0.5)]).toEqual([0.5, 0.5, 0, 0]);
    // Pure: inputs untouched.
    expect([...dry]).toEqual([1, 0, -1, 0.5]);
    expect([...wet]).toEqual([0, 1, 1, -0.5]);
  });

  it('handles mismatched buffer lengths without throwing', () => {
    const dry = new Float32Array([1, 2, 3, 4]);
    const wet = new Float32Array([0, 0]);
    expect([...blendDryWet(dry, wet, 0.5)]).toEqual([0.5, 1, 3, 4]);
    expect([...blendDryWet(dry, wet, 1)]).toEqual([0, 0, 3, 4]);
  });

  it('interleaves and deinterleaves stereo channels losslessly', () => {
    const L = new Float32Array([1, 2, 3]);
    const R = new Float32Array([4, 5, 6]);
    const interleaved = interleaveChannels([L, R]);
    expect([...interleaved]).toEqual([1, 4, 2, 5, 3, 6]);
    const [oL, oR] = deinterleaveChannels(interleaved, 2);
    expect([...oL]).toEqual([1, 2, 3]);
    expect([...oR]).toEqual([4, 5, 6]);
  });
});

describe('ensureDenoised lifecycle', () => {
  const asset = { id: 'a1', hash: 'h1', size: 1000, duration: 2 * US };

  it('runs decode + process on cache miss, forwards progress, and caches in memory', async () => {
    const progress = [];
    const { bridge } = makeMockBridge({
      processImpl: async (payload, emit) => {
        emit({ jobId: 'wrong-job', progress: 0.99, message: 'ignore' });
        emit({ jobId: payload.jobId, progress: 0.42, message: 'Running' });
        emit({ jobId: payload.jobId, progress: 1, message: 'Done' });
        return { pcm: new Float32Array(payload.pcm.length).fill(0.1), sampleRate: payload.sampleRate, channels: payload.channels, cached: false };
      },
    });
    const decode = vi.fn(async () => ({ sampleRate: 16000, channels: [new Float32Array(4).fill(0.8), new Float32Array(4).fill(0.4)] }));

    const res = await ensureDenoised(asset, { decode, bridge, onProgress: (ev) => progress.push(ev) });
    expect(decode).toHaveBeenCalledTimes(1);
    expect(bridge.getCached).toHaveBeenCalledTimes(1);
    expect(bridge.process).toHaveBeenCalledTimes(1);
    expect(bridge.process.mock.calls[0][0].pcm).toHaveLength(8);
    expect(progress.some((p) => Math.abs(p.progress - 0.42) < 1e-6)).toBe(true);
    expect(progress.some((p) => Math.abs(p.progress - 0.99) < 1e-6)).toBe(false);
    expect(res.cached).toBe(false);
    expect(getMemoryCachedDenoised(denoiseCacheKey(asset))).toBeTruthy();

    // Second call hits memory cache directly.
    const res2 = await ensureDenoised(asset, { decode, bridge });
    expect(res2.pcm).toBe(res.pcm);
    expect(bridge.getCached).toHaveBeenCalledTimes(1);
    expect(bridge.process).toHaveBeenCalledTimes(1);
  });

  it('uses disk cache via getCached without decoding or running process', async () => {
    const diskPcm = new Float32Array([0.2, 0.3, 0.4]);
    const { bridge } = makeMockBridge({
      cached: { found: true, pcm: diskPcm, sampleRate: 48000, channels: 1 },
    });
    const decode = vi.fn();

    const res = await ensureDenoised(asset, { decode, bridge });
    expect(decode).not.toHaveBeenCalled();
    expect(bridge.process).not.toHaveBeenCalled();
    expect(res.cached).toBe(true);
    expect([...res.pcm]).toEqual([...diskPcm]);
  });

  it('bypasses caches when force: true', async () => {
    const { bridge } = makeMockBridge();
    const decode = vi.fn(async () => ({ sampleRate: 16000, channels: [new Float32Array(4).fill(0.5)] }));
    await ensureDenoised(asset, { decode, bridge });
    await ensureDenoised(asset, { decode, bridge, force: true });
    expect(bridge.process).toHaveBeenCalledTimes(2);
  });

  it('cancels in-flight process via AbortSignal and notifies bridge.cancel', async () => {
    const ac = new AbortController();
    let rejectProcess;
    const { bridge } = makeMockBridge({
      processImpl: () => new Promise((_resolve, reject) => { rejectProcess = reject; }),
    });
    const decode = vi.fn(async () => ({ sampleRate: 16000, channels: [new Float32Array(4).fill(0.5)] }));

    const pending = ensureDenoised(asset, { decode, bridge, signal: ac.signal });
    await vi.waitFor(() => expect(bridge.process).toHaveBeenCalledTimes(1));
    const jobId = bridge.process.mock.calls[0][0].jobId;
    ac.abort();
    rejectProcess(new DOMException('Canceled', 'AbortError'));
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(bridge.cancel).toHaveBeenCalledWith(jobId);
  });

  it('throws a clear user-facing error when bridge is unavailable', async () => {
    const decode = vi.fn();
    await expect(ensureDenoised(asset, { decode, bridge: null })).rejects.toThrow(/DPDFNet/i);
    expect(decode).not.toHaveBeenCalled();
  });
});

describe('audio model', () => {
  it('stores cacheKey and ready instead of spectral profile and excludes denoise from ClipChain settings', () => {
    expect(defaultAudioFx().denoise).toEqual({ on: false, amount: 60, cacheKey: null, ready: false });
    const norm = normalizeAudioFx({ denoise: { on: true, amount: 75, cacheKey: 'dpdfnet-v1_abc', ready: true } });
    expect(norm.denoise).toEqual({ on: true, amount: 75, cacheKey: 'dpdfnet-v1_abc', ready: true });
    expect(chainSettings({ audioFx: norm })).toBeNull();
  });
});

describe('renderAudio integration', () => {
  it('uses disk-cached denoised PCM and blends by Strength (amount / 100)', async () => {
    const SR = 8000;
    const frames = SR; // 1 s
    const wetPcm = new Float32Array(frames).fill(0.2);
    const { bridge } = makeMockBridge({
      cached: { found: true, pcm: wetPcm, sampleRate: SR, channels: 1 },
    });
    window.sibcutDesktop = { isDesktop: true, denoise: bridge };

    const p = createProject();
    p.assets.a = { id: 'a', kind: 'audio', hash: 'mix-h1', size: 10, duration: US, hasAudio: true };
    const c = makeClip('audio', {
      assetId: 'a',
      start: 0,
      duration: US,
      audioFx: { ...defaultAudioFx(), denoise: { on: true, amount: 50, cacheKey: null, ready: false } },
    });
    p.tracks.push(makeTrack('audio', { clips: [c] }));

    const openSource = async () => ({
      sampleRate: SR,
      async *read() {
        yield { timestamp: 0, sampleRate: SR, channels: [new Float32Array(frames).fill(0.8)] };
      },
      close() {},
    });

    const { channels } = await renderAudio(p, null, { sampleRate: SR, channels: 1, openSource });
    // 50% dry (0.8) + 50% wet (0.2) = 0.5
    expect(channels[0][100]).toBeCloseTo(0.5, 4);
    expect(bridge.getCached).toHaveBeenCalledTimes(1);
    expect(bridge.process).not.toHaveBeenCalled();
  });
});

describe('denoiseSection UI', () => {
  const inspectors = [];
  afterEach(() => {
    inspectors.splice(0).forEach((i) => i.dispose());
  });

  function setupInspector() {
    const p = fixture();
    const a = clip('audio', 0, 1);
    p.tracks.push(makeTrack('audio', { clips: [a] }));
    const store = new EditorStore(p);
    const ctx = { store, library: {} };
    ctx.actions = createActions(ctx);
    store.select(a.id);
    const inspector = createInspector(ctx);
    inspectors.push(inspector);
    document.body.append(inspector.el);
    return { store, inspector, id: a.id, get clip() { return findClip(store.project, a.id).clip; } };
  }

  it('uses DPDFNet copy, runs once on enable, blends Strength without re-running, and supports Process again', async () => {
    const { bridge } = makeMockBridge({
      processImpl: async (payload, emit) => {
        emit({ jobId: payload.jobId, progress: 0.5, message: 'Denoising' });
        return { pcm: new Float32Array(payload.pcm.length).fill(0.1), sampleRate: payload.sampleRate, channels: payload.channels, cached: false };
      },
    });
    window.sibcutDesktop = { isDesktop: true, denoise: bridge };

    const x = setupInspector();
    expect(x.inspector.el.textContent).toContain('DPDFNet (fast-dpdfnet)');
    expect(x.inspector.el.textContent).not.toContain('Learn noise again');

    const sw = x.inspector.el.querySelector('[role="switch"][aria-label="Reduce noise"]');
    sw.click();
    await vi.waitFor(() => expect(x.clip.audioFx?.denoise?.on).toBe(true));
    expect(x.clip.audioFx.denoise.ready).toBe(true);
    expect(x.clip.audioFx.denoise.cacheKey).toContain(DPDFNET_MODEL_VERSION);
    expect(bridge.process).toHaveBeenCalledTimes(1);

    // Changing Strength slider must NOT re-run inference.
    const section = sw.closest('.fx-section');
    const sliderInput = section.querySelector('input[type="range"]');
    sliderInput.value = '30';
    sliderInput.dispatchEvent(new Event('input', { bubbles: true }));
    sliderInput.dispatchEvent(new Event('change', { bubbles: true }));
    expect(x.clip.audioFx.denoise.amount).toBe(30);
    expect(bridge.process).toHaveBeenCalledTimes(1);

    // Clicking "Process again" forces a fresh run.
    const reprocess = [...section.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Process again');
    reprocess.click();
    await vi.waitFor(() => expect(bridge.process).toHaveBeenCalledTimes(2));
  });

  it('shows a clear error and leaves switch off when bridge is unavailable', async () => {
    delete window.sibcutDesktop;
    const x = setupInspector();
    const sw = x.inspector.el.querySelector('[role="switch"][aria-label="Reduce noise"]');
    sw.click();
    await vi.waitFor(() => expect(document.querySelector('.toast.error')).toBeTruthy());
    expect(document.querySelector('.toast.error').textContent).toMatch(/DPDFNet/i);
    expect(x.clip.audioFx?.denoise?.on ?? false).toBe(false);
  });

  it('cancels an in-flight run cleanly when clicking Cancel', async () => {
    let rejectProcess;
    const { bridge } = makeMockBridge({
      processImpl: () => new Promise((_r, j) => { rejectProcess = j; }),
    });
    window.sibcutDesktop = { isDesktop: true, denoise: bridge };

    const x = setupInspector();
    const sw = x.inspector.el.querySelector('[role="switch"][aria-label="Reduce noise"]');
    const section = sw.closest('.fx-section');
    sw.click();
    await vi.waitFor(() => expect(bridge.process).toHaveBeenCalledTimes(1));

    const cancelBtn = [...section.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Cancel');
    expect(cancelBtn.hidden).toBe(false);
    cancelBtn.click();
    rejectProcess(new DOMException('Canceled', 'AbortError'));
    await vi.waitFor(() => expect(sw.disabled).toBe(false));
    expect(bridge.cancel).toHaveBeenCalledTimes(1);
    expect(x.clip.audioFx?.denoise?.on ?? false).toBe(false);
    expect(document.querySelector('.toast.error')).toBeNull();
  });
});
