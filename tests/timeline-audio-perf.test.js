import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EditorStore } from '../src/model/store.js';
import { createActions } from '../src/ui/actions.js';
import { createTimeline } from '../src/ui/timeline/timeline.js';
import { createTimelineCanvases } from '../src/ui/timeline/timeline-canvases.js';
import { transcriptPanel } from '../src/ui/panels/transcript.js';
import { AudioGraph } from '../src/engine/audio-graph.js';
import {
  MEM_CACHE_MAX_BYTES,
  MEM_CACHE_MAX_ENTRIES,
  setMemoryCachedDenoised,
  getMemoryCachedDenoised,
  getDenoisedCacheStats,
  clearDenoisedCache,
} from '../src/media/dpdfnet.js';
import { defaultAudioFx } from '../src/model/audio.js';
import { fixture, clip, onMain, s } from './helpers.js';

function createMockCtx2D() {
  return {
    fillStyle: '',
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    beginPath: vi.fn(),
    rect: vi.fn(),
    clip: vi.fn(),
    drawImage: vi.fn(),
  };
}

function mountTimeline(p, playerOverrides = {}) {
  const store = new EditorStore(p);
  const player = { playing: false, pause() {}, setPreview() {}, ...playerOverrides };
  const ctx = {
    store,
    player,
    media: { on: () => () => {}, thumb: () => null, peaksNow: () => null, peaks() {} },
    commands: { keyFor: () => '', run() {} },
    assets: { show() {} },
  };
  ctx.actions = createActions(ctx);
  const tl = createTimeline(ctx);
  document.body.append(tl.el);
  tl.mounted();
  return { store, player, ctx, tl };
}

function makeFakeAudioContext() {
  const makeGain = () => ({
    gain: { value: 1, setTargetAtTime: vi.fn() },
    connect: vi.fn(),
    disconnect: vi.fn(),
  });
  return {
    currentTime: 0,
    audioWorklet: { addModule: vi.fn(async () => {}) },
    createGain: vi.fn(makeGain),
    createBuffer: vi.fn((channels, length, sampleRate) => ({
      numberOfChannels: channels,
      length,
      sampleRate,
      duration: length / sampleRate,
      copyToChannel: vi.fn(),
    })),
    createBufferSource: vi.fn(() => ({
      buffer: null,
      playbackRate: { value: 1 },
      onended: null,
      connect: vi.fn(),
      disconnect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
    })),
  };
}

function makeFakeWorkletGlobal() {
  return class FakeAudioWorkletNode {
    constructor() {
      this.port = { postMessage: vi.fn() };
    }
    connect = vi.fn();
    disconnect = vi.fn();
  };
}

beforeEach(() => {
  clearDenoisedCache();
});

afterEach(() => {
  clearDenoisedCache();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('timeline-canvases overscanned tile cache', () => {
  it('skips canvas realloc/repaint across smooth scroll offsets inside the overscanned window and repaints once exposed', () => {
    const rafCallbacks = [];
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => {});

    const p = fixture();
    const [a] = onMain(p, clip('video', 0, 100)); // 100s * 40 pps = 4000px wide
    const store = new EditorStore(p);
    const scroller = { scrollLeft: 0, clientWidth: 600 };
    const ctx2d = createMockCtx2D();
    const cv = {
      width: 0,
      height: 0,
      style: {},
      getContext: vi.fn(() => ctx2d),
    };
    const clipEls = new Map([[a.id, { node: { isConnected: true }, cv }]]);
    const rows = [{ track: p.tracks[0], y: 0, h: 60 }];
    const canvases = createTimelineCanvases({
      el: document.createElement('div'),
      scroller,
      store,
      media: { on: () => () => {}, thumb: () => null, peaksNow: () => null, peaks() {} },
      getRows: () => rows,
      getClipEls: () => clipEls,
      getPps: () => 40,
      timeToX: (t) => 16 + (t / s(1)) * 40,
    });

    const flush = () => {
      while (rafCallbacks.length) rafCallbacks.shift()();
    };

    canvases.queueCanvases();
    flush();
    expect(cv.getContext).toHaveBeenCalledTimes(1);
    expect(ctx2d.setTransform).toHaveBeenCalledTimes(1);
    const initialW = cv.width;
    expect(initialW).toBeGreaterThanOrEqual(600 + 256);
    expect(cv.style.left).toBe('0px');

    // Smooth scroll within the overscanned window (0 -> 10 -> 45.7 -> 120.3 px): zero repaints.
    for (const sl of [10, 45.7, 120.3]) {
      scroller.scrollLeft = sl;
      canvases.queueCanvases();
      flush();
    }
    expect(cv.getContext).toHaveBeenCalledTimes(1);
    expect(ctx2d.setTransform).toHaveBeenCalledTimes(1);
    expect(cv.style.left).toBe('0px');

    // Scrolling past the overscanned right edge triggers exactly one repaint at the new tile boundary.
    scroller.scrollLeft = 600;
    canvases.queueCanvases();
    flush();
    expect(cv.getContext).toHaveBeenCalledTimes(2);
    expect(cv.style.left).toBe('256px');

    canvases.dispose();
  });
});

describe('timeline playhead height & ARIA throttling', () => {
  it('skips redundant playhead.style.height writes and throttles ARIA updates to ~4 Hz during playback', () => {
    vi.useFakeTimers();
    const p = fixture();
    onMain(p, clip('video', 0, 10));
    const { store, player, tl } = mountTimeline(p);
    const playhead = tl.el.querySelector('.tl-playhead');
    const ruler = tl.el.querySelector('.tl-ruler');

    const heightWrites = [];
    const origStyle = playhead.style;
    const origSetProp = origStyle.setProperty.bind(origStyle);
    let currentH = origStyle.height;
    Object.defineProperty(origStyle, 'height', {
      configurable: true,
      get: () => currentH,
      set: (v) => {
        heightWrites.push(v);
        currentH = v;
        origSetProp('height', v);
      },
    });
    const setAttrSpy = vi.spyOn(ruler, 'setAttribute');

    // Start playback: first update allowed immediately, rapid ticks within 250ms skipped.
    player.playing = true;
    heightWrites.length = 0;
    setAttrSpy.mockClear();

    for (let i = 1; i <= 5; i++) {
      vi.advanceTimersByTime(30); // total 150ms < 250ms
      store.seek(s(i));
    }
    expect(heightWrites).toHaveLength(0);
    // First seek inside playback triggers aria update (or 0 if lastAriaAt was just set < 250ms ago);
    // advancing 260ms guarantees at most one update window passes.
    const callsIn150ms = setAttrSpy.mock.calls.filter(([k]) => k === 'aria-valuenow' || k === 'aria-valuetext').length;
    expect(callsIn150ms).toBeLessThanOrEqual(2);

    vi.advanceTimersByTime(260);
    store.seek(s(6));
    expect(ruler.getAttribute('aria-valuenow')).toBe('6');
    expect(heightWrites).toHaveLength(0);

    // Pausing forces immediate ARIA sync.
    player.playing = false;
    store.seek(s(8));
    expect(ruler.getAttribute('aria-valuenow')).toBe('8');
    tl.dispose();
  });
});

describe('timeline-clips keyframe diamond caching', () => {
  it('does not recreate keyframe diamond DOM when timestamps and easing are unchanged', () => {
    const p = fixture();
    const [a] = onMain(p, clip('video', 0, 5));
    a.keyframes = { x: [{ t: s(1), v: 0 }, { t: s(3), v: 100 }] };
    const { store, tl } = mountTimeline(p);
    store.select(a.id);
    tl.render();

    const kfContainer = tl.el.querySelector(`.tl-clip[data-id="${a.id}"] .clip-kf`);
    const firstDots = [...kfContainer.children];
    expect(firstDots).toHaveLength(2);
    const replaceSpy = vi.spyOn(kfContainer, 'replaceChildren');

    // Moving playhead / re-rendering toggles .current in place without rebuilding DOM.
    store.seek(s(1));
    tl.render();
    expect(replaceSpy).not.toHaveBeenCalled();
    expect([...kfContainer.children][0]).toBe(firstDots[0]);
    expect(firstDots[0].classList.contains('current')).toBe(true);
    expect(firstDots[1].classList.contains('current')).toBe(false);

    // Changing a keyframe timestamp DOES rebuild the diamonds.
    store.update('Add keyframe', (proj) => {
      proj.tracks[0].clips[0].keyframes.x.push({ t: s(4), v: 50 });
    });
    tl.render();
    expect(replaceSpy).toHaveBeenCalledTimes(1);
    expect(kfContainer.children).toHaveLength(3);
    tl.dispose();
  });
});

describe('transcript panel single listener', () => {
  it('does not subscribe follow() to player frame events', () => {
    const p = fixture();
    const store = new EditorStore(p);
    const player = { time: 0, playing: false, on: vi.fn(() => () => {}) };
    const panel = transcriptPanel({ store, player }, { language: 'en', scope: 'main' }, () => {});
    expect(player.on).not.toHaveBeenCalledWith('frame', expect.any(Function));
    panel.dispose();
  });
});

describe('dpdfnet memCache LRU eviction', () => {
  it('evicts oldest entries when exceeding max entries', () => {
    for (let i = 0; i < MEM_CACHE_MAX_ENTRIES + 3; i++) {
      setMemoryCachedDenoised(`k-${i}`, { pcm: new Float32Array(16), sampleRate: 48000, channels: 1 });
    }
    expect(getDenoisedCacheStats().entries).toBe(MEM_CACHE_MAX_ENTRIES);
    expect(getMemoryCachedDenoised('k-0')).toBeNull();
    expect(getMemoryCachedDenoised('k-2')).toBeNull();
    expect(getMemoryCachedDenoised(`k-${MEM_CACHE_MAX_ENTRIES + 2}`)).toBeTruthy();
  });

  it('refreshes LRU order on read and evicts oldest past the byte cap', () => {
    // 70 MB each (float32): 3 entries = 210 MB > 192 MB cap.
    const floats = Math.ceil((70 * 1024 * 1024) / 4);
    const buf = new Float32Array(floats);
    setMemoryCachedDenoised('a', { pcm: buf, sampleRate: 48000, channels: 1 });
    setMemoryCachedDenoised('b', { pcm: buf, sampleRate: 48000, channels: 1 });
    // Touch 'a' so 'b' becomes least-recently used.
    expect(getMemoryCachedDenoised('a')).toBeTruthy();
    setMemoryCachedDenoised('c', { pcm: buf, sampleRate: 48000, channels: 1 });

    expect(getDenoisedCacheStats().bytes).toBeLessThanOrEqual(MEM_CACHE_MAX_BYTES);
    expect(getMemoryCachedDenoised('b')).toBeNull();
    expect(getMemoryCachedDenoised('a')).toBeTruthy();
    expect(getMemoryCachedDenoised('c')).toBeTruthy();
  });
});

describe('AudioGraph perf, LRU, async build, gain guard & dispose', () => {
  it('skips per-frame JSON.stringify when FX settings are unchanged across fresh chainSettings objects', async () => {
    const origNode = globalThis.AudioWorkletNode;
    globalThis.AudioWorkletNode = makeFakeWorkletGlobal();
    try {
      const ctx = makeFakeAudioContext();
      const entry = { id: 1, el: { paused: false, ended: false, currentTime: 0, playbackRate: 1 }, src: { connect: vi.fn(), disconnect: vi.fn() }, gain: ctx.createGain(), clipId: 'c1' };
      const pool = { audioCtx: ctx, elements: [entry] };
      const graph = new AudioGraph(pool);
      await graph.prepare();

      const c = {
        id: 'c1',
        audioFx: { ...defaultAudioFx(), enhance: { on: true, amount: 50 } },
      };
      const stringifySpy = vi.spyOn(JSON, 'stringify');

      graph.apply(entry, c);
      expect(stringifySpy).toHaveBeenCalledTimes(1);

      // 60 simulated frames with unchanged settings (chainSettings allocates a new object every frame).
      for (let i = 0; i < 60; i++) graph.apply(entry, c);
      expect(stringifySpy).toHaveBeenCalledTimes(1);
      expect(entry.fx.node.port.postMessage).not.toHaveBeenCalled();

      // Changing a setting updates once.
      graph.apply(entry, { id: 'c1', audioFx: { ...defaultAudioFx(), enhance: { on: true, amount: 80 } } });
      expect(stringifySpy).toHaveBeenCalledTimes(2);
      expect(entry.fx.node.port.postMessage).toHaveBeenCalledTimes(1);

      graph.dispose();
    } finally {
      globalThis.AudioWorkletNode = origNode;
    }
  });

  it('builds large wet AudioBuffers asynchronously in chunks and notifies onReady', async () => {
    vi.useFakeTimers();
    const ctx = makeFakeAudioContext();
    const onReady = vi.fn();
    const pool = { audioCtx: ctx, elements: [] };
    const graph = new AudioGraph(pool, { onReady, chunkFrames: 128 });

    // 400 stereo frames -> 4 chunks (128, 128, 128, 16)
    const pcm = new Float32Array(400 * 2);
    for (let i = 0; i < 400; i++) {
      pcm[i * 2] = i;
      pcm[i * 2 + 1] = -i;
    }
    setMemoryCachedDenoised('chunk-key', { pcm, sampleRate: 48000, channels: 2 });

    expect(graph._wetBuffer(ctx, 'chunk-key')).toBeNull();
    expect(onReady).not.toHaveBeenCalled();

    await vi.runAllTimersAsync();
    expect(onReady).toHaveBeenCalledTimes(1);
    const ready = graph._wetBuffer(ctx, 'chunk-key');
    expect(ready).toBeTruthy();
    expect(ready.copyToChannel).toHaveBeenCalledTimes(8); // 4 chunks * 2 channels
    graph.dispose();
  });

  it('evicts oldest wetBuffers via LRU and stops active wet sources on dispose()', () => {
    const ctx = makeFakeAudioContext();
    const srcStop = vi.fn();
    const srcDisconnect = vi.fn();
    const entry = {
      id: 1,
      el: { paused: false, ended: false, currentTime: 0, playbackRate: 1 },
      src: { connect: vi.fn(), disconnect: vi.fn() },
      gain: ctx.createGain(),
      wet: {
        dryGain: ctx.createGain(),
        wetGain: ctx.createGain(),
        bus: ctx.createGain(),
        source: { stop: srcStop, disconnect: srcDisconnect },
        cacheKey: 'b',
        startedAt: 0,
        offset: 0,
        rate: 1,
        routed: true,
        toFx: false,
      },
    };
    const pool = { audioCtx: ctx, elements: [entry] };
    const graph = new AudioGraph(pool, { maxWetBuffers: 2, chunkFrames: 1024 });

    setMemoryCachedDenoised('a', { pcm: new Float32Array(16), sampleRate: 48000, channels: 1 });
    setMemoryCachedDenoised('b', { pcm: new Float32Array(16), sampleRate: 48000, channels: 1 });
    setMemoryCachedDenoised('c', { pcm: new Float32Array(16), sampleRate: 48000, channels: 1 });

    graph._wetBuffer(ctx, 'a');
    graph._wetBuffer(ctx, 'b');
    graph._wetBuffer(ctx, 'a'); // touch 'a' so 'b' is oldest
    graph._wetBuffer(ctx, 'c');

    expect(graph.wetBuffers.size).toBe(2);
    expect(graph.wetBuffers.has('b')).toBe(false);
    expect(graph.wetBuffers.has('a')).toBe(true);
    expect(graph.wetBuffers.has('c')).toBe(true);

    graph.dispose();
    expect(srcStop).toHaveBeenCalledTimes(1);
    expect(srcDisconnect).toHaveBeenCalledTimes(1);
    expect(entry.wet).toBeNull();
    expect(graph.wetBuffers.size).toBe(0);
    expect(graph._wetBuffer(ctx, 'a')).toBeNull();
  });

  it('guards setGainTarget when target gain has not changed and re-applies after external zero reset', () => {
    const ctx = makeFakeAudioContext();
    const gain = ctx.createGain();
    const entry = { gain };
    const graph = new AudioGraph({ audioCtx: ctx, elements: [entry] });

    expect(graph.setGainTarget(entry, 0.8, 1.0, 0.015)).toBe(true);
    expect(gain.gain.setTargetAtTime).toHaveBeenCalledTimes(1);

    // Same target: skipped.
    expect(graph.setGainTarget(entry, 0.8, 1.1, 0.015)).toBe(false);
    expect(gain.gain.setTargetAtTime).toHaveBeenCalledTimes(1);

    // External zero reset (e.g. pauseAll/endFrame): re-applied.
    gain.gain.value = 0;
    expect(graph.setGainTarget(entry, 0.8, 1.2, 0.015)).toBe(true);
    expect(gain.gain.setTargetAtTime).toHaveBeenCalledTimes(2);

    // After reset(), target is cleared so it applies again.
    graph.reset(entry);
    expect(graph.setGainTarget(entry, 0.8, 1.3, 0.015)).toBe(true);
    expect(gain.gain.setTargetAtTime).toHaveBeenCalledTimes(3);
  });
});
