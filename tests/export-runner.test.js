import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  render: vi.fn(),
  dispose: vi.fn(),
  preloadFonts: vi.fn(),
  ensureLuts: vi.fn(),
  ensureCutout: vi.fn(),
  thumbnail: vi.fn(),
  yieldToEventLoop: vi.fn(),
  mixChunks: vi.fn(),
  gl: { RGBA: 0x1908 },
  hasGl: true,
}));

vi.mock('../src/engine/frame-renderer.js', () => ({
  abortError: () => new DOMException('Export canceled', 'AbortError'),
  checkAbort: (signal) => {
    if (signal?.aborted) throw new DOMException('Export canceled', 'AbortError');
  },
  preloadFonts: (...args) => mocks.preloadFonts(...args),
  thumbnail: (...args) => mocks.thumbnail(...args),
  yieldToEventLoop: (...args) => mocks.yieldToEventLoop(...args),
  FrameRenderer: class {
    constructor(project, library, width, height, opts) {
      this.project = project;
      this.library = library;
      this.width = width;
      this.height = height;
      this.opts = opts;
      this.canvas = { width, height };
      this.compositor = mocks.hasGl ? { gl: mocks.gl } : {};
    }
    render(...args) { return mocks.render(...args); }
    dispose(...args) { return mocks.dispose(...args); }
  },
}));

vi.mock('../src/engine/luts.js', () => ({
  ensureLuts: (...args) => mocks.ensureLuts(...args),
}));

vi.mock('../src/engine/cutout.js', () => ({
  ensureCutout: (...args) => mocks.ensureCutout(...args),
}));

vi.mock('../src/engine/audio-mix.js', () => ({
  mixChunks: (...args) => mocks.mixChunks(...args),
}));

import {
  prepareExportRenderer,
  pumpAudioMix,
  rejectSkippedAudio,
  runExportFrames,
  runExportSession,
} from '../src/engine/export-runner.js';
import { PEOPLE_TOOLS_FAILED, frameTime } from '../src/engine/export-spec.js';

beforeEach(() => {
  mocks.hasGl = true;
  mocks.render.mockReset().mockResolvedValue(undefined);
  mocks.dispose.mockReset().mockResolvedValue(undefined);
  mocks.preloadFonts.mockReset().mockResolvedValue(undefined);
  mocks.ensureLuts.mockReset().mockResolvedValue(undefined);
  mocks.ensureCutout.mockReset().mockResolvedValue(true);
  mocks.thumbnail.mockReset().mockResolvedValue('data:image/jpeg;base64,thumb');
  mocks.yieldToEventLoop.mockReset().mockResolvedValue(undefined);
  mocks.mixChunks.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('prepareExportRenderer', () => {
  it('runs beforeAssets before loading fonts/LUTs/cutout and returns renderer + gl', async () => {
    const order = [];
    mocks.preloadFonts.mockImplementation(async () => { order.push('fonts'); });
    mocks.ensureLuts.mockImplementation(async () => { order.push('luts'); });
    mocks.ensureCutout.mockImplementation(async () => { order.push('cutout'); return true; });

    const { renderer, gl } = await prepareExportRenderer({ tracks: [] }, {}, 320, 180, {
      requireGl: true,
      beforeAssets: async () => { order.push('beforeAssets'); },
    });

    expect(order).toEqual(['beforeAssets', 'fonts', 'luts', 'cutout']);
    expect(gl).toBe(mocks.gl);
    expect(renderer.width).toBe(320);
    expect(renderer.height).toBe(180);
    expect(mocks.dispose).not.toHaveBeenCalled();
  });

  it('disposes renderer and throws when requireGl is true and WebGL2 is unavailable', async () => {
    mocks.hasGl = false;
    await expect(
      prepareExportRenderer({ tracks: [] }, {}, 64, 64, { requireGl: true }),
    ).rejects.toThrow(/WebGL2 is unavailable/i);
    expect(mocks.dispose).toHaveBeenCalledTimes(1);
    expect(mocks.preloadFonts).not.toHaveBeenCalled();
  });

  it('disposes renderer and throws PEOPLE_TOOLS_FAILED when cutout prep fails', async () => {
    mocks.ensureCutout.mockResolvedValue(false);
    await expect(
      prepareExportRenderer({ tracks: [] }, {}, 64, 64),
    ).rejects.toThrow(PEOPLE_TOOLS_FAILED);
    expect(mocks.dispose).toHaveBeenCalledTimes(1);
  });
});

describe('pumpAudioMix', () => {
  it('reports standardized audio progress and yields per chunk by default', async () => {
    const progress = [];
    const seenChunks = [];
    mocks.mixChunks.mockImplementation(async function* (_p, _l, opts) {
      opts.onProgress({ done: 1, total: 2 });
      yield { channels: [new Float32Array(4)], frames: 4 };
      opts.onProgress({ done: 2, total: 2 });
      yield { channels: [new Float32Array(4)], frames: 4 };
    });

    await pumpAudioMix({}, {}, {
      duration: 1_000_000,
      sampleRate: 48000,
      channels: 2,
      onProgress: (p) => progress.push(p),
      onChunk: async (c) => { seenChunks.push(c.frames); },
    });

    expect(seenChunks).toEqual([4, 4]);
    expect(progress).toHaveLength(2);
    expect(progress[0]).toMatchObject({ phase: 'audio', done: 1, total: 2, fraction: 0.5 });
    expect(progress[1]).toMatchObject({ phase: 'audio', done: 2, total: 2, fraction: 1, remaining: 0 });
    expect(mocks.yieldToEventLoop).toHaveBeenCalledTimes(2);
    expect(() => rejectSkippedAudio({}, new Error('missing audio'))).toThrow('missing audio');
  });

  it('throttles yields when yieldThrottleMs is set and aborts cleanly', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const ac = new AbortController();
    mocks.mixChunks.mockImplementation(async function* () {
      yield { frames: 1 };
      now = 5;
      yield { frames: 2 };
      now = 20;
      yield { frames: 3 };
      ac.abort();
      yield { frames: 4 };
    });

    const received = [];
    await expect(pumpAudioMix({}, {}, {
      duration: 1_000_000,
      signal: ac.signal,
      yieldThrottleMs: 12,
      onChunk: async (c) => { received.push(c.frames); },
    })).rejects.toMatchObject({ name: 'AbortError' });

    expect(received).toEqual([1, 2, 3]);
    expect(mocks.yieldToEventLoop).toHaveBeenCalledTimes(1);
  });
});

describe('runExportFrames', () => {
  it('throttles progress (100ms), previews (500ms, always frame 0), and yields (12ms)', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);

    const frameTimes = [0, 50, 120, 250, 650, 660];
    const events = [];
    const written = [];
    const renderer = {
      canvas: {},
      render: vi.fn(async () => {}),
    };

    await runExportFrames({
      renderer,
      fps: 30,
      total: frameTimes.length,
      phase: 'video',
      started: 0,
      onProgress: (p) => events.push(p),
      writeFrame: async (i, t, frac) => {
        now = frameTimes[i];
        written.push({ i, t, frac });
      },
    });

    expect(written.map((w) => w.t)).toEqual(frameTimes.map((_, i) => frameTime(i, 30)));
    expect(written[written.length - 1].frac).toBe(1);
    expect(events.map((e) => e.done)).toEqual([3, 4, 5, 6]);
    expect(events.every((e) => e.phase === 'video')).toBe(true);
    expect(mocks.thumbnail).toHaveBeenCalledTimes(1); // at now=650
    expect(mocks.yieldToEventLoop).toHaveBeenCalledTimes(4); // at 50, 120, 250, 650
  });

  it('always emits preview on frame 0 when frame 0 exceeds report interval or is the last frame', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const events = [];
    const renderer = { canvas: {}, render: vi.fn(async () => {}) };

    await runExportFrames({
      renderer,
      fps: 30,
      total: 1,
      started: 0,
      onProgress: (p) => events.push(p),
      writeFrame: async () => { now = 10; },
    });

    expect(events).toHaveLength(1);
    expect(events[0].preview).toBe('data:image/jpeg;base64,thumb');
    expect(mocks.thumbnail).toHaveBeenCalledTimes(1);
  });
});

describe('runExportSession', () => {
  it('orchestrates a fake sink end-to-end and disposes renderer', async () => {
    const order = [];
    const phases = [];
    const result = await runExportSession({
      project: { tracks: [] },
      library: {},
      width: 64,
      height: 64,
      fps: 30,
      total: 2,
      phase: 'video',
      requireGl: true,
      onProgress: (p) => phases.push(p.phase),
      beforeAssets: async () => { order.push('beforeAssets'); },
      beforeFrames: async () => { order.push('beforeFrames'); },
      beforeRender: async (i) => { order.push(`beforeRender:${i}`); },
      writeFrame: async (i) => { order.push(`writeFrame:${i}`); },
      beforeFinalize: async () => { order.push('beforeFinalize'); },
      finalize: async () => {
        order.push('finalize');
        return { ok: true };
      },
      onFinally: async () => { order.push('onFinally'); },
    });

    expect(result.result).toEqual({ ok: true });
    expect(result.elapsed).toBeGreaterThanOrEqual(0);
    expect(order).toEqual([
      'beforeAssets',
      'beforeFrames',
      'beforeRender:0',
      'writeFrame:0',
      'beforeRender:1',
      'writeFrame:1',
      'beforeFinalize',
      'finalize',
      'onFinally',
    ]);
    expect(phases[phases.length - 1]).toBe('finalizing');
    expect(mocks.dispose).toHaveBeenCalledTimes(1);
  });

  it('runs onError, onFinally, and disposes renderer on sink failure', async () => {
    const onError = vi.fn();
    const onFinally = vi.fn();
    const onAbort = vi.fn();
    const ac = new AbortController();

    await expect(runExportSession({
      project: { tracks: [] },
      library: {},
      width: 64,
      height: 64,
      fps: 30,
      total: 3,
      signal: ac.signal,
      onAbort,
      writeFrame: async (i) => {
        if (i === 1) throw new Error('disk full');
      },
      onError,
      onFinally,
    })).rejects.toThrow('disk full');

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onFinally).toHaveBeenCalledTimes(1);
    expect(mocks.dispose).toHaveBeenCalledTimes(1);
    // Abort listener should have been removed in finally
    ac.abort();
    expect(onAbort).not.toHaveBeenCalled();
  });

  it('cancels with AbortError, invokes onAbort and onError, and disposes renderer', async () => {
    const ac = new AbortController();
    const onAbort = vi.fn();
    const onError = vi.fn();

    await expect(runExportSession({
      project: { tracks: [] },
      library: {},
      width: 64,
      height: 64,
      fps: 30,
      total: 3,
      signal: ac.signal,
      onAbort,
      writeFrame: async () => {
        ac.abort();
      },
      onError,
    })).rejects.toMatchObject({ name: 'AbortError' });

    expect(onAbort).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(mocks.dispose).toHaveBeenCalledTimes(1);
  });
});
