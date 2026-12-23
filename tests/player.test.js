// Live preview playback on the unified WebCodecs/FrameCache + AudioSyncController pipeline.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { EditorStore } from '../src/model/store.js';
import { Player, projectStructSig } from '../src/engine/player.js';
import { TimelineClock } from '../src/engine/timeline-clock.js';
import { FrameCache, MAX_VIDEO_CACHE_BYTES } from '../src/engine/frame-cache.js';
import { PlayheadIndex } from '../src/engine/playhead-cache.js';
import { Compositor, CacheRegistry } from '../src/engine/compositor.js';
import { setCutoutProgress, clearCutoutProgress } from '../src/engine/cutout.js';
import { sweepClipFx } from '../src/engine/fx-render.js';
import { continuesInto } from '../src/engine/audio-sync.js';
import { AudioGraph } from '../src/engine/audio-graph.js';
import { setMemoryCachedDenoised, clearDenoisedCache } from '../src/media/dpdfnet.js';
import { addClip } from '../src/model/timeline.js';
import { fixture, clip, onMain, s } from './helpers.js';

const players = [];
afterEach(() => {
  for (const p of players.splice(0)) p.dispose();
});

function makeMockComp(matteCache = null) {
  const caches = new CacheRegistry();
  if (matteCache) caches.set('matte', matteCache);
  return {
    caches,
    warmProjectPrograms: vi.fn(),
    resize: vi.fn(),
    render: () => true,
    dispose: () => caches.dispose(),
  };
}

/** A player whose pool hands out fake audio/media elements: { el, gain } per clip id. */
function setup(project) {
  const store = new EditorStore(project);
  const player = new Player({ store, library: { mediaURL: () => 'blob:x', mediaBlob: async () => new Blob() }, canvas: document.createElement('canvas') });
  players.push(player);
  const entries = new Map();
  const pool = player.pool;
  pool.audioCtx = { state: 'running', currentTime: 0, resume: () => Promise.resolve(), close: () => Promise.resolve() };
  pool.claim = (c) => {
    let e = entries.get(c.id);
    if (!e) {
      const el = {
        paused: true, currentTime: 0, playbackRate: 1, readyState: 4, seeking: false, plays: 0, seeks: 0,
        play() { this.paused = false; this.plays++; return Promise.resolve(); },
        pause() { this.paused = true; },
      };
      let t = 0;
      Object.defineProperty(el, 'currentTime', { get: () => t, set: (v) => { t = v; el.seeks++; } });
      e = { el, clipId: c.id, gain: { gain: { value: 0, setTargetAtTime(v) { this.value = v; } } } };
      entries.set(c.id, e);
    }
    return e;
  };
  pool.seek = (e, sec) => (e.el.currentTime = sec);
  pool.endFrame = () => {};
  player.playing = true;
  const frame = (t) => player.audioSync.syncMedia(t);
  return { player, entries, frame };
}

describe('audio sync through cuts and media boundaries', () => {
  it('silences the outgoing clip once its cut has passed, as the export does', () => {
    const p = fixture();
    const [a, b] = onMain(p, clip('video', 0, 5, { transition: { id: 'mix', duration: s(2) } }), clip('video', 5, 5, { in: s(2) }));
    const { entries, frame } = setup(p);
    frame(s(4.5));
    expect(entries.get(a.id).gain.gain.value).toBe(1);
    expect(entries.has(b.id)).toBe(false);
    const mapAfter = frame(s(5.5));
    // A is no longer claimed/heard past its cut; B is active and audible.
    expect(mapAfter.has(a.id)).toBe(false);
    expect(entries.get(b.id).gain.gain.value).toBe(1);
  });

  it('keeps the sound of a clip that runs past the end of its file quiet instead of replaying it', () => {
    const p = fixture(); // 'aud' is 30 s long
    const a = clip('audio', 0, 10, { in: s(25) });
    addClip(p, a, { ripple: false });
    const { entries, frame } = setup(p);
    frame(s(4));
    const e = entries.get(a.id);
    e.el.duration = 30;
    expect(e.el.paused).toBe(false);
    frame(s(5.5));
    const seeks = e.el.seeks;
    for (const t of [6, 7, 8]) frame(s(t));
    expect(e.el.paused).toBe(true);
    expect(e.el.plays).toBe(1);
    expect(e.el.currentTime).toBeCloseTo(29.999, 3);
    expect(e.el.seeks).toBe(seeks);
  });

  it('detects contiguous split cuts via continuesInto', () => {
    const a = clip('video', 0, 5, { in: s(0), assetId: 'vid' });
    const b = clip('video', 5, 5, { in: s(5), assetId: 'vid' });
    const c = clip('video', 5, 5, { in: s(7), assetId: 'vid' });
    expect(continuesInto(a, b)).toBe(true);
    expect(continuesInto(a, c)).toBe(false);
  });
});

describe('pausing', () => {
  it('stops at the start of the frame on screen, so the timecode shows it too', () => {
    const p = fixture();
    onMain(p, clip('video', 0, 5));
    const { player } = setup(p);
    player.playing = true;
    player.store.seek(1_234_567); // 37.04 frames at 30 fps
    player.pause();
    expect(player.store.time).toBe(1_233_333);
    player.playing = true;
    player.store.seek(1_265_000); // 37.95: frame 37 is still on screen
    player.pause();
    expect(player.store.time).toBe(1_233_333);
  });

  it('stays at an end between frames, so Play starts over', () => {
    const p = fixture();
    onMain(p, clip('video', 0, 2.48)); // ends between frames 74 and 75
    const { player } = setup(p);
    player.playing = true;
    player.store.seek(player.store.duration);
    player.pause();
    expect(player.store.time).toBe(2_480_000);
    player.play();
    expect(player.store.time).toBe(0);
    player.pause();
  });
});

describe('preview quality', () => {
  it('renders Full at the project size, within the pixel budget', () => {
    const p = fixture();
    const { player } = setup(p);
    player.layout(552, 311, 1);
    expect(player.renderScale).toBeCloseTo(0.2875, 4);
    player.quality = 'half';
    player.layout(552, 311, 1);
    expect(player.renderScale).toBeCloseTo(0.14375, 4);
    player.quality = 'full';
    player.layout(552, 311, 1);
    expect(player.renderScale).toBe(1);
    player.store.project.settings.width = 3840;
    player.store.project.settings.height = 2160;
    player.layout(552, 311, 1);
    expect(3840 * 2160 * player.renderScale ** 2).toBeCloseTo(2_200_000, -3);
  });
});

describe('losing the GPU context', () => {
  it('draws the frame again once the context is restored', () => {
    const p = fixture();
    onMain(p, clip('image', 0, 5));
    const { player } = setup(p);
    player.playing = false;
    const invalidate = vi.spyOn(player, 'invalidate').mockImplementation(() => {});
    player.canvas.dispatchEvent(new Event('webglcontextrestored'));
    expect(invalidate).toHaveBeenCalledTimes(1);
    player.dispose();
    player.canvas.dispatchEvent(new Event('webglcontextrestored'));
    expect(invalidate).toHaveBeenCalledTimes(1);
  });
});

describe('jumping while playing', () => {
  it('plays on from where Home, End or a marker jump put the playhead', () => {
    const p = fixture();
    onMain(p, clip('image', 0, 10));
    const { player } = setup(p);
    player.playing = false;
    player.pool.audioCtx.state = 'suspended';
    vi.spyOn(player, 'invalidate').mockImplementation(() => {});
    vi.spyOn(player, 'renderFrame').mockImplementation(() => {});
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(() => 0);
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      player.store.seek(s(4));
      player.play();
      now = 1500;
      player._tick();
      expect(player.store.time).toBe(s(4.5));
      // Home while playing.
      player.store.seek(0);
      now = 1700;
      player._tick();
      expect(player.playing).toBe(true);
      expect(player.store.time).toBe(s(0.2));
      // End while playing stops there.
      player.store.seek(s(10));
      now = 1750;
      player._tick();
      expect(player.playing).toBe(false);
      expect(player.store.time).toBe(s(10));
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('a player that was disposed', () => {
  it('stays stopped when something it was waiting for finishes later', () => {
    const p = fixture();
    onMain(p, clip('video', 0, 4));
    const store = new EditorStore(p);
    const player = new Player({ store, library: { mediaURL: () => 'blob:x', mediaBlob: async () => new Blob() }, canvas: document.createElement('canvas') });
    player.playing = true;
    player.dispose();
    const raf = vi.spyOn(globalThis, 'requestAnimationFrame');
    const seek = vi.spyOn(store, 'seek');
    player.invalidate();
    player._tick();
    player.play();
    expect(player.playing).toBe(false);
    expect(raf).not.toHaveBeenCalled();
    expect(seek).not.toHaveBeenCalled();
    raf.mockRestore();
  });
});

describe('deterministic unified transport state machine', () => {
  it('increments _epoch, cancels raf, pauses pool, and halts cleanly on pause()', () => {
    const p = fixture();
    onMain(p, clip('video', 0, 5));
    const { player } = setup(p);
    player.compositor = makeMockComp();
    player.state = 'playing';
    player.raf = 42;
    const cancelSpy = vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => {});
    const epochBefore = player._epoch;
    player.pause();
    expect(player.state).toBe('paused');
    expect(player.playing).toBe(false);
    expect(player._epoch).toBe(epochBefore + 1);
    expect(cancelSpy).toHaveBeenCalledWith(42);
    expect(player.raf).toBe(0);
    cancelSpy.mockRestore();
  });

  it('transitions cleanly through buffering -> playing with audio paused until ready, and tracks scrubbing', () => {
    const p = fixture();
    const c = clip('video', 0, 5);
    c.cutout = { feather: 25, shrink: 0, smooth: 40 };
    onMain(p, c);
    const { player, entries } = setup(p);
    player.playing = false;
    player.compositor = makeMockComp({ hasAlpha: () => false, totalBytes: 0, maxBytes: 1e9, dispose() {} });
    player.scheduler.startVideoProducer = vi.fn();

    player.play();
    expect(player.state).toBe('buffering');
    expect(player.playing).toBe(true);
    expect([...entries.values()].every((e) => e.el.paused)).toBe(true);

    const epoch = player._epoch;
    player._enterPlaying(epoch);
    expect(player.state).toBe('playing');
    expect([...entries.values()][0].el.paused).toBe(false);

    player.beginScrub();
    expect(player.state).toBe('scrubbing');
    expect(player.playing).toBe(false);
    expect([...entries.values()][0].el.paused).toBe(true);

    player.endScrub();
    expect(player.playing).toBe(true);
    player.pause();
    expect(player.state).toBe('paused');
  });

  it('transitions cleanly to paused and emits play:false at end of cutout playback without buffering livelock, and restarts on play()', () => {
    const p = fixture();
    const c = clip('video', 0, 3.44);
    c.cutout = { feather: 25, shrink: 0, smooth: 40 };
    onMain(p, c);
    const { player } = setup(p);
    player.compositor = makeMockComp({ hasAlpha: () => false, reconcile() {}, totalBytes: 0, maxBytes: 1e9, dispose() {} });
    player.scheduler.startVideoProducer = vi.fn();

    const playEvents = [];
    player.on('play', (ev) => playEvents.push(ev.playing));

    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      player.pool.audioCtx.state = 'suspended';
      player.state = 'playing';
      player.clockStart = 1000;
      player.timeStart = 3_400_000;
      player.clock.start(3_400_000, 1000, player.pool.audioCtx);

      now = 1060;
      player._tick();
      expect(player.state).toBe('paused');
      expect(player.playing).toBe(false);
      expect(playEvents).toEqual([false]);

      player.store.seek(3_433_333);
      player.play();
      expect(player.store.time).toBe(0);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('v1 TimelineClock, FrameCache, and PlayheadIndex', () => {
  it('locks TimelineClock to running AudioContext.currentTime, falls back monotonically, and quantizes frames', () => {
    const clock = new TimelineClock();
    const audioCtx = { state: 'running', currentTime: 10.0 };
    clock.start(1_000_000, 500, audioCtx);
    audioCtx.currentTime = 10.5;
    expect(clock.currentUs(900, audioCtx)).toBeCloseTo(1_500_000, -1);
    const q = clock.quantize(1_512_000, 30);
    expect(q.frameIdx).toBe(45);
    expect(q.timeUs).toBe(1_500_000);

    audioCtx.state = 'suspended';
    clock.start(0, 1000, audioCtx);
    expect(clock.currentUs(1250, audioCtx)).toBe(250_000);
  });

  it('keys FrameCache strictly by (sourceId, frameIdx), separates meta, caps <= 256MB, and evicts farthest with canvas release', () => {
    expect(MAX_VIDEO_CACHE_BYTES).toBe(256 * 1024 * 1024);
    const fc = new FrameCache({ maxBytes: 100_000 });
    fc.protectedRadius = 20;
    const c10 = { width: 100, height: 100 };
    const c2000 = { width: 100, height: 100 };
    const c11 = { width: 100, height: 100 };

    fc.setPlayhead('assetA', 10);
    fc.set('assetA', 10, { canvas: c10, sec: 0.333, ts: 0.333 });
    fc.set('assetA', 2000, { canvas: c2000, sec: 66.667, ts: 66.667 });
    fc.set('assetA', 11, { canvas: c11, sec: 0.367, ts: 0.367 });

    expect(fc.has('assetA', 2000)).toBe(false);
    expect(c2000.width).toBe(0);
    expect(c2000.height).toBe(0);
    expect(fc.has('assetA', 10)).toBe(true);
    expect(fc.has('assetA', 11)).toBe(true);
    expect(fc.getMeta('assetA', 2000)?.frameIdx).toBe(2000);
    expect(fc.getExact('assetA', 10)?.canvas).toBe(c10);
    expect(fc.frameBytes).toBeLessThanOrEqual(100_000);

    // Deleting lastCoherent falls back in O(1) via PlayheadIndex tailKey
    fc.deleteKey('assetA|10');
    expect(fc.getLastCoherent('assetA')?.canvas).toBe(c11);
    fc.dispose();
  });

  it('PlayheadIndex prefers other-source eviction when playhead is protected, and distant same-source beyond penalty', () => {
    const idx = new PlayheadIndex();
    idx.add('a|10', 'a', 10);
    idx.add('a|12', 'a', 12);
    idx.add('b|5', 'b', 5);
    expect(idx.pickEvictKey({ keepKey: 'a|12', playheadId: 'a', playheadFrameIdx: 12, protectedRadius: 48 })).toBe('b|5');

    idx.add('a|5000', 'a', 5000);
    expect(idx.pickEvictKey({ keepKey: 'a|12', playheadId: 'a', playheadFrameIdx: 12, protectedRadius: 48, otherSourcePenalty: 2000 })).toBe('a|5000');
  });

  it('projectStructSig is order-independent over assets and ignores shader-only slider edits', () => {
    const p1 = fixture();
    const p2 = fixture();
    p1.assets = { z: { id: 'z', hash: 'hz', duration: 10 }, a: { id: 'a', hash: 'ha', duration: 5 } };
    p2.assets = { a: { id: 'a', hash: 'ha', duration: 5 }, z: { id: 'z', hash: 'hz', duration: 10 } };
    expect(projectStructSig(p1)).toBe(projectStructSig(p2));

    const c = clip('video', 0, 5, { cutout: { feather: 10, shrink: 0, smooth: 0 } });
    onMain(p1, c);
    const sig1 = projectStructSig(p1);
    c.cutout.feather = 80;
    expect(projectStructSig(p1)).toBe(sig1);
    c.start = s(1);
    expect(projectStructSig(p1)).not.toBe(sig1);
  });
});

describe('v2 Multi-Track and FX Optimization', () => {
  it('assigns distinct WebGL texture keys (fc:<clipId>) to simultaneous multi-track clips sharing one assetId', () => {
    const p = fixture();
    const cMain = clip('video', 0, 10, { id: 'cMain', assetId: 'vid' });
    const cPip = clip('video', 0, 10, { id: 'cPip', assetId: 'vid', in: 4 * 1e6 });
    onMain(p, cMain);
    p.tracks.unshift({ id: 'tOverlay', kind: 'video', locked: false, hidden: false, muted: false, clips: [cPip] });
    const { player } = setup(p);

    const canvasA = { width: 640, height: 360 };
    const canvasB = { width: 640, height: 360 };
    player.frameCache.set('vid', 30, { canvas: canvasA, sec: 1.0, ts: 1.0 });
    player.frameCache.set('vid', 150, { canvas: canvasB, sec: 5.0, ts: 5.0 });

    const asset = p.assets.vid;
    const infoMain = player._resolve({ kind: 'media', clip: cMain, asset, sourceTime: 1e6, trackIndex: 1 });
    const infoPip = player._resolve({ kind: 'media', clip: cPip, asset, sourceTime: 5e6, trackIndex: 0 });

    expect(infoMain.key).toBe('fc:cMain');
    expect(infoPip.key).toBe('fc:cPip');
    expect(infoMain.key).not.toBe(infoPip.key);
    expect(infoMain.source).toBe(canvasA);
    expect(infoPip.source).toBe(canvasB);
  });

  it('pre-warms project FX/transition/blend shaders and sweeps stale pooled FBO targets cleanly', () => {
    const compiled = [];
    const deleted = [];
    const fakeComp = {
      lost: false,
      gl: {},
      frame: 200,
      programs: new Map(),
      _program(k) { compiled.push(k); return { prog: k, u: new Map() }; },
      _transitionProgram(id) { compiled.push(`tr:${id}`); },
    };
    const p = fixture();
    const c = clip('video', 0, 10, {
      id: 'cFx',
      blend: 'screen',
      transition: { id: 'mix', duration: 500_000 },
      effects: [{ id: 'vignette', params: { strength: 50 } }],
    });
    onMain(p, c);
    p.tracks.unshift({ id: 'tFlt', kind: 'filter', clips: [{ id: 'f1', filter: 'teal-orange' }] });
    Compositor.prototype.warmProjectPrograms.call(fakeComp, p);

    expect(compiled).toEqual(expect.arrayContaining(['layer', 'copy', 'blend', 'grade', 'clipfx-place', 'fx:vignette', 'tr:mix']));

    const stale = { fb: 'fb1', tex: 'tex1', used: 20, _slot: 'a', _dimKey: 100 };
    const fresh = { fb: 'fb2', tex: 'tex2', used: 190, _slot: 'a', _dimKey: 200 };
    const slotMap = new Map([[100, stale], [200, fresh]]);
    const poolComp = {
      frame: 200,
      gl: { deleteFramebuffer: (x) => deleted.push(x), deleteTexture: (x) => deleted.push(x) },
      clipFxPool: new Map([['a:10x10', stale], ['a:20x20', fresh]]),
      _poolBySlot: new Map([['a', slotMap]]),
    };
    sweepClipFx(poolComp, 120);
    expect(deleted).toEqual(['fb1', 'tex1']);
    expect(poolComp.clipFxPool.has('a:10x10')).toBe(false);
    expect(poolComp.clipFxPool.has('a:20x20')).toBe(true);
    expect(slotMap.has(100)).toBe(false);
    expect(slotMap.has(200)).toBe(true);
  });
});

describe('v3 Heavy AI Cutout Unification & Zero-Reinference Sliders', () => {
  it('shares FrameCache sourceCanvas directly with MatteCache.getAlphaPacket without duplicating video pixels', () => {
    const p = fixture();
    const c = clip('video', 0, 10, { id: 'cCut', assetId: 'vid', cutout: { feather: 25, shrink: 0, smooth: 40 } });
    onMain(p, c);
    const { player } = setup(p);

    const sharedCanvas = { width: 1280, height: 720 };
    player.frameCache.set('vid', 30, { canvas: sharedCanvas, sec: 1.0, ts: 1.0 });

    const mc = {
      alphas: new Map([['vid|30', { key: 'vid|30', assetId: 'vid', frameIdx: 30, w: 512, h: 512, modelAlpha: new Uint8Array(512 * 512), version: 7 }]]),
      setPlayhead: vi.fn(),
      getAlphaPacket(clipId, assetId, idx, layer, info) {
        const al = this.alphas.get(`${assetId}|${idx}`);
        return al ? { key: al.key, clipId, w: al.w, h: al.h, bytes: al.modelAlpha, version: al.version, sourceCanvas: info.sourceCanvas, sec: info.sec } : null;
      },
      reconcile: vi.fn(),
      dispose: vi.fn(),
    };
    player.compositor = makeMockComp(mc);

    const res = player._resolve({ kind: 'media', clip: c, asset: p.assets.vid, sourceTime: 1e6, trackIndex: 0 });
    expect(res).toBeTruthy();
    expect(res.key).toBe('vid:cCut');
    expect(res.source).toBe(sharedCanvas);

    // Slider-only edits must NOT abort background wave (bgGen) or re-reconcile.
    const genBefore = player.scheduler.bgGen;
    mc.reconcile.mockClear();
    player.store.update('Edit Cutout Slider', (proj) => {
      proj.tracks[0].clips[0].cutout = { feather: 70, shrink: 12, smooth: 40 };
    });
    expect(player.scheduler.bgGen).toBe(genBefore);
    expect(mc.reconcile).not.toHaveBeenCalled();

    // Non-structural property edits do not trigger cache reconciliation.
    player.store.update('Non-structural tweak', (proj) => {
      proj.tracks[0].clips[0].opacity = 0.5;
    }, { structural: false });
    expect(mc.reconcile).not.toHaveBeenCalled();
  });

  it('updates _hasCutout when cutout is toggled via { structural: false } (editClip path)', () => {
    const p = fixture();
    onMain(p, clip('video', 0, 10, { id: 'cToggle', assetId: 'vid' }));
    const store = new EditorStore(p);
    const player = new Player({ store, library: { mediaURL: () => 'blob:x', mediaBlob: async () => new Blob() }, canvas: document.createElement('canvas') });
    players.push(player);
    const mc = { setPlayhead: vi.fn(), hasAlpha: vi.fn(() => false), reconcile: vi.fn(), dispose: vi.fn() };
    player.compositor = makeMockComp(mc);

    expect(player._hasCutout).toBe(false);
    player.store.update('Remove background', (proj) => {
      proj.tracks[0].clips[0].cutout = { feather: 12, shrink: 10, smooth: 70 };
    }, { structural: false });
    expect(player._hasCutout).toBe(true);
    expect(mc.reconcile).toHaveBeenCalledTimes(1);

    mc.reconcile.mockClear();
    player.store.update('Keep background', (proj) => {
      delete proj.tracks[0].clips[0].cutout;
    }, { structural: false });
    expect(player._hasCutout).toBe(false);
    expect(mc.reconcile).toHaveBeenCalledTimes(1);
  });

  it('never spins synchronously in startVideoProducer when _hasCutout is stale or inferFromCanvas returns null', async () => {
    const p = fixture();
    onMain(p, clip('video', 0, 10, { id: 'cSpin', assetId: 'vid', cutout: { feather: 12, shrink: 10, smooth: 70 } }));
    const store = new EditorStore(p);
    const player = new Player({ store, library: { mediaURL: () => 'blob:x', mediaBlob: async () => new Blob() }, canvas: document.createElement('canvas') });
    players.push(player);

    // Pre-populate video frames without alpha, then force stale _hasCutout = false
    for (let i = 0; i < 4; i++) player.frameCache.set('vid', i, { canvas: { width: 1280, height: 720 }, sec: i / 30, ts: i / 30 });
    let inferCalls = 0;
    const mc = {
      totalBytes: 0,
      maxBytes: 256 * 1024 * 1024,
      setPlayhead: vi.fn(),
      hasAlpha: () => false,
      inferFromCanvas: vi.fn(async () => {
        inferCalls++;
        return null;
      }),
      reconcile: vi.fn(),
      dispose: vi.fn(),
    };
    player.compositor = makeMockComp(mc);
    player._hasCutout = false;
    player.frames.isFailed = () => false;

    const t0 = performance.now();
    player.play();
    expect(player.state).toBe('buffering');
    expect(performance.now() - t0).toBeLessThan(200);

    await new Promise((r) => setTimeout(r, 40));
    expect(mc.inferFromCanvas).toHaveBeenCalled();
    expect(inferCalls).toBeLessThan(10);
    player.pause();
  });
});

describe('Audio continuity & scrub-resume (unified WebCodecs mode)', () => {
  it('never re-seeks or micro-nudges playbackRate on steady-speed playback despite async play() startup latency and quantized frame ticks', () => {
    const p = fixture();
    onMain(p, clip('video', 0, 10, { id: 'cAud', assetId: 'vid' }));
    const store = new EditorStore(p);
    const player = new Player({ store, library: { mediaURL: () => 'blob:x', mediaBlob: async () => new Blob() }, canvas: document.createElement('canvas') });
    players.push(player);
    player.compositor = makeMockComp({ setPlayhead: () => {}, hasAlpha: () => true, reconcile: () => {}, dispose: () => {} });

    let now = 1000;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const rafQueue = [];
    const rafSpy = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => { rafQueue.push(cb); return rafQueue.length; });
    const cafSpy = vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => {});

    let elTime = 0;
    let seeks = 0;
    const rateChanges = [];
    let rateVal = 1;
    const el = {
      paused: true, readyState: 4, seeking: false, duration: 10, plays: 0, pauses: 0,
      play() { this.paused = false; this.plays++; return Promise.resolve(); },
      pause() { this.paused = true; this.pauses++; },
    };
    Object.defineProperty(el, 'currentTime', { get: () => elTime, set: (v) => { elTime = v; seeks++; } });
    Object.defineProperty(el, 'playbackRate', { get: () => rateVal, set: (v) => { rateVal = v; rateChanges.push(v); } });

    const entry = { id: 1, el, clipId: 'cAud', gain: { gain: { value: 0, setTargetAtTime(v) { this.value = v; } } } };
    player.pool.audioCtx = { state: 'running', currentTime: 0, close: () => Promise.resolve() };
    player.pool.claim = () => entry;
    player.pool.seek = (e, sec) => { e.el.currentTime = sec; };
    player.pool.endFrame = () => {};

    for (let i = 0; i < 4; i++) player.frameCache.set('vid', i, { canvas: { width: 1280, height: 720 }, sec: i / 30, ts: i / 30 });

    player.play();
    expect(player.state).toBe('playing');

    let seeksAfterStart = 0;
    for (let step = 1; step <= 30; step++) {
      now += 33.333;
      player.pool.audioCtx.currentTime = step * 0.033333;
      if (now >= 1120) elTime = Math.max(0, player.pool.audioCtx.currentTime - 0.12);
      const cb = rafQueue.shift();
      if (cb) cb();
      if (step === 1) seeksAfterStart = seeks;
    }

    expect(seeks).toBe(seeksAfterStart);
    expect(rateChanges.every((r) => r === 1)).toBe(true);
    expect(el.pauses).toBe(0);

    nowSpy.mockRestore();
    rafSpy.mockRestore();
    cafSpy.mockRestore();
  });

  it('holds last coherent visual frame on transient matte miss without pausing audio, and aligns tightly on endScrub()', () => {
    const p = fixture();
    const c = clip('video', 0, 10, { id: 'cCutAud', assetId: 'vid', cutout: { feather: 12, shrink: 10, smooth: 70 } });
    onMain(p, c);
    const store = new EditorStore(p);
    const player = new Player({ store, library: { mediaURL: () => 'blob:x', mediaBlob: async () => new Blob() }, canvas: document.createElement('canvas') });
    players.push(player);

    let elTime = 0;
    let pauses = 0;
    const el = {
      paused: true, readyState: 4, seeking: false, duration: 10, playbackRate: 1,
      play() { this.paused = false; return Promise.resolve(); },
      pause() { this.paused = true; pauses++; },
    };
    Object.defineProperty(el, 'currentTime', { get: () => elTime, set: (v) => { elTime = v; } });
    const entry = { id: 1, el, clipId: 'cCutAud', gain: { gain: { value: 0, setTargetAtTime(v) { this.value = v; } } } };
    player.pool.audioCtx = { state: 'running', currentTime: 0, close: () => Promise.resolve() };
    player.pool.claim = () => entry;
    player.pool.seek = (e, sec) => { e.el.currentTime = sec; };
    player.pool.endFrame = () => {};

    const coherentCanvas = { width: 1280, height: 720 };
    const mc = {
      setPlayhead: () => {},
      hasAlpha: (_aid, idx) => idx < 3,
      getAlphaPacket: () => null,
      getCoherentAlphaPacket: () => ({ key: 'vid|2', clipId: 'cCutAud', w: 512, h: 512, bytes: new Uint8Array(512 * 512), version: 1, sourceCanvas: coherentCanvas, sec: 2 / 30 }),
      reconcile: () => {},
      dispose: () => {},
    };
    player.compositor = makeMockComp(mc);

    elTime = 2.0;
    player.beginScrub();
    store.seek(2_150_000);
    player.renderFrame(player.time);
    expect(elTime).toBe(2.0);

    player.endScrub();
    player.renderFrame(player.time);
    expect(elTime).toBeCloseTo(2.15, 2);

    player.state = 'playing';
    player.timeStart = 0;
    player.clockStart = performance.now();
    player.clock.start(0, player.clockStart, player.pool.audioCtx);
    player.pool.audioCtx.currentTime = 0.17;
    el.paused = false;
    elTime = 0.17;
    const pausesBefore = pauses;
    player._tick();
    expect(player.state).toBe('playing');
    expect(pauses).toBe(pausesBefore);
    const res = player._resolve({ kind: 'media', clip: c, asset: p.assets.vid, sourceTime: 170_000, trackIndex: 0 });
    expect(res?.source).toBe(coherentCanvas);
  });

  it('auto-resumes playback on endScrub() when playing before, stays paused when paused before, and clears resume on explicit pause()', () => {
    const p = fixture();
    onMain(p, clip('image', 0, 10));
    const { player } = setup(p);
    player.playing = false;
    player.compositor = makeMockComp();

    // Case 1: Playing before scrub -> resumes from dropped position on endScrub.
    player.store.seek(s(1));
    player.play();
    expect(player.playing).toBe(true);
    player.beginScrub();
    // Double beginScrub() must preserve _resumeAfterScrub.
    player.beginScrub();
    expect(player.state).toBe('scrubbing');
    expect(player.playing).toBe(false);
    player.store.seek(s(4));
    player.endScrub();
    expect(player.playing).toBe(true);
    expect(player.store.time).toBe(s(4));
    // Double endScrub() is a safe no-op.
    player.endScrub();
    expect(player.playing).toBe(true);

    // Case 2: Paused before scrub -> stays paused after endScrub.
    player.pause();
    expect(player.state).toBe('paused');
    player.beginScrub();
    player.store.seek(s(2));
    player.endScrub();
    expect(player.state).toBe('paused');
    expect(player.store.time).toBe(s(2));

    // Case 3: Explicit pause() clears _resumeAfterScrub when called during scrub.
    player.play();
    player.beginScrub();
    player.pause();
    player.endScrub();
    expect(player.state).toBe('paused');
  });

  it('never freezes startVideoProducer when MatteCache crosses 92%-100% and closes superseded stream pools', async () => {
    const p = fixture();
    const c = clip('video', 0, 10, { id: 'c92', assetId: 'vid', cutout: { feather: 12, shrink: 10, smooth: 0 } });
    onMain(p, c);
    const { player } = setup(p);
    player.playing = false;

    const alphas = new Set();
    const mc = {
      totalBytes: 95 * 1024 * 1024,
      maxBytes: 100 * 1024 * 1024, // 95% full! Previously permanently deadlocked startVideoProducer.
      setPlayhead: vi.fn(),
      hasAlpha: (aid, idx) => alphas.has(`${aid}|${idx}`),
      inferFromCanvas: vi.fn(async (_layer, opts) => {
        alphas.add(`${opts.assetId}|${opts.frameIdx}`);
        mc.totalBytes = 100 * 1024 * 1024; // Push to 100%
        return { key: `${opts.assetId}|${opts.frameIdx}`, bytes: new Uint8Array(4), w: 2, h: 2 };
      }),
      reconcile: vi.fn(),
      dispose: vi.fn(),
    };
    player.compositor = makeMockComp(mc);
    let streamCloses = 0;
    player.frames.isFailed = () => false;
    player.frames.openStream = async () => ({
      at: async (sec) => ({ canvas: { width: 64, height: 64 }, ts: sec }),
      close: async () => { streamCloses++; },
    });

    player.play();
    await new Promise((r) => setTimeout(r, 80));
    expect(mc.inferFromCanvas.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(player.state).toBe('playing');

    // Superseding producer via _restartClock must close the prior stream pool immediately.
    const closesBefore = streamCloses;
    player._restartClock(s(2));
    await new Promise((r) => setTimeout(r, 20));
    expect(streamCloses).toBeGreaterThan(closesBefore);
    player.pause();
  });

  it('compacts PlayheadIndex lazy heaps on non-playhead buckets and when playheadId is null', () => {
    const idx = new PlayheadIndex();
    idx.add('other|0', 'other', 0);
    idx.add('active|0', 'active', 0);
    // Churn non-playhead bucket heavily while picking with playheadId = 'active'.
    for (let i = 1; i <= 200; i++) {
      idx.add(`other|${i}`, 'other', i);
      idx.delete(`other|${i - 1}`, 'other');
    }
    const otherBucket = idx.buckets.get('other');
    expect(otherBucket.minHeap.length).toBeLessThanOrEqual(64);
    expect(otherBucket.maxHeap.length).toBeLessThanOrEqual(64);

    // Also verify compaction on pickEvictKey with playheadId = null.
    idx.pickEvictKey({ playheadId: null, playheadFrameIdx: -1 });
    expect(idx.buckets.get('other').minHeap.length).toBeLessThanOrEqual(64);
  });
});

describe('cutout cache playback guard', () => {
  afterEach(() => {
    clearCutoutProgress();
  });

  function setupCutoutBaking(done = 5, total = 30) {
    const p = fixture();
    const c = clip('video', 0, 5);
    c.cutout = { feather: 25, shrink: 0, smooth: 40 };
    onMain(p, c);
    const { player } = setup(p);
    player.playing = false;
    player.compositor = makeMockComp({ hasAlpha: () => false, totalBytes: 0, maxBytes: 1e9, dispose() {} });
    player.scheduler.startVideoProducer = vi.fn();
    const cancelBg = vi.spyOn(player.scheduler, 'cancelBackground');
    const ensureBg = vi.spyOn(player.scheduler, 'ensureBgPreanalyze').mockImplementation(() => {});
    const asset = p.assets[c.assetId];
    setCutoutProgress(asset, { done, total, status: 'analyzing', bakeState: 'baking' });
    return { player, c, asset, cancelBg, ensureBg };
  }

  it('waits without interrupting baking when Play is pressed during active bake, then auto-plays at 100%', async () => {
    const { player, asset, cancelBg, ensureBg } = setupCutoutBaking(5, 30);
    const waitEvents = [];
    player.on('cutout-wait', (e) => waitEvents.push(e.waiting));

    player.play();
    expect(player.waitingForCutout).toBe(true);
    expect(player.playing).toBe(false);
    expect(player.state).toBe('paused');
    expect(cancelBg).not.toHaveBeenCalled();
    expect(ensureBg).toHaveBeenCalledWith(0);
    expect(waitEvents).toEqual([true]);

    setCutoutProgress(asset, { done: 30, total: 30, status: 'ready', bakeState: 'ready' });
    await Promise.resolve();
    expect(player.waitingForCutout).toBe(false);
    expect(player.playing).toBe(true);
    expect(waitEvents).toEqual([true, false]);
  });

  it('stays paused on Cancel and does not auto-play when baking completes', async () => {
    const { player, asset } = setupCutoutBaking(5, 30);
    player.play();
    expect(player.waitingForCutout).toBe(true);

    player.cancelWaitingForCutout();
    expect(player.waitingForCutout).toBe(false);
    expect(player.playing).toBe(false);

    setCutoutProgress(asset, { done: 30, total: 30, status: 'ready', bakeState: 'ready' });
    await Promise.resolve();
    expect(player.playing).toBe(false);
  });

  it('supports Play anyway override immediately while baking', () => {
    const { player } = setupCutoutBaking(5, 30);
    player.play();
    expect(player.waitingForCutout).toBe(true);

    player.playAnyway();
    expect(player.waitingForCutout).toBe(false);
    expect(player.playing).toBe(true);
  });

  it('cancels waiting when user scrubs away or toggles cutout off', async () => {
    const { player, c, asset } = setupCutoutBaking(5, 30);
    player.play();
    expect(player.waitingForCutout).toBe(true);

    player.store.seek(s(1));
    expect(player.waitingForCutout).toBe(false);
    setCutoutProgress(asset, { done: 30, total: 30, status: 'ready', bakeState: 'ready' });
    await Promise.resolve();
    expect(player.playing).toBe(false);

    // Toggle cutout off while waiting
    setCutoutProgress(asset, { done: 10, total: 30, status: 'analyzing', bakeState: 'baking' });
    player.play();
    expect(player.waitingForCutout).toBe(true);
    player.store.update('Remove cutout', (proj) => {
      proj.tracks[0].clips.find((x) => x.id === c.id).cutout = null;
    });
    expect(player.waitingForCutout).toBe(false);
    expect(player.playing).toBe(false);
  });

  it('plays immediately when cutout is 100% cached', () => {
    const { player, asset } = setupCutoutBaking(30, 30);
    setCutoutProgress(asset, { done: 30, total: 30, status: 'ready', bakeState: 'ready' });
    player.play();
    expect(player.waitingForCutout).toBe(false);
    expect(player.playing).toBe(true);
  });

  it('ensureBgPreanalyze does not abort an already-active bake', () => {
    const { player, cancelBg } = setupCutoutBaking(5, 30);
    cancelBg.mockClear();
    player.scheduler.ensureBgPreanalyze.mockRestore();
    player.scheduler._activeBakeKey = 'active-key';
    player.scheduler.ensureBgPreanalyze(0);
    expect(cancelBg).not.toHaveBeenCalled();
  });
});

describe('Wave 1 engine regressions', () => {
  afterEach(() => {
    clearDenoisedCache();
    vi.unstubAllGlobals();
  });

  it('silences previously active entries when out of range and guards missing audioCtx', () => {
    const p = fixture();
    const [a, b] = onMain(p, clip('video', 0, 2), clip('video', 4, 2));
    const { player, entries, frame } = setup(p);
    frame(s(1));
    const entryA = entries.get(a.id);
    expect(entryA.gain.gain.value).toBe(1);

    // Move into gap where clip a is no longer heard; endFrame is a no-op in setup().
    frame(s(3));
    expect(entryA.gain.gain.value).toBe(0);

    // Reusing the same entry object for a newly active clip must not zero its gain.
    const shared = { el: entryA.el, clipId: a.id, gain: { gain: { value: 0, setTargetAtTime(v) { this.value = v; } } } };
    player.pool.claim = (c) => { shared.clipId = c.id; return shared; };
    frame(s(1));
    expect(shared.gain.gain.value).toBe(1);
    frame(s(4.5));
    expect(shared.gain.gain.value).toBe(1);

    // Missing audioCtx must not throw when syncing an audible clip.
    player.pool.audioCtx = null;
    expect(() => frame(s(4.6))).not.toThrow();
    expect(entries.has(b.id)).toBe(false);
  });

  it('anchors TimelineClock smoothly across lazy resume and mid-playback suspend', () => {
    const clock = new TimelineClock();
    const audioCtx = { state: 'suspended', currentTime: 0.05 };
    clock.start(0, 1000, audioCtx);
    expect(clock.currentUs(1500, audioCtx)).toBe(500_000);

    // Audio context lazily starts with currentTime < elapsedSec (0.05 < 0.6).
    audioCtx.state = 'running';
    expect(clock.currentUs(1600, audioCtx)).toBe(600_000);
    audioCtx.currentTime = 0.15;
    expect(clock.currentUs(1700, audioCtx)).toBe(700_000);

    // Audio context drifts/lags slightly behind wall clock, then suspends.
    audioCtx.currentTime = 0.25;
    expect(clock.currentUs(2200, audioCtx)).toBe(800_000);
    audioCtx.state = 'suspended';
    expect(clock.currentUs(2250, audioCtx)).toBe(800_000);
    expect(clock.currentUs(2350, audioCtx)).toBe(900_000);

    // Resuming again stays continuous from the wall-clock position.
    audioCtx.state = 'running';
    audioCtx.currentTime = 0.3;
    expect(clock.currentUs(2450, audioCtx)).toBe(1_000_000);
    audioCtx.currentTime = 0.4;
    expect(clock.currentUs(2550, audioCtx)).toBe(1_100_000);
  });

  it('keeps wet denoise preview working when AudioWorklet fails or throws on construction', () => {
    const makeNode = () => ({
      gain: { value: 0 },
      playbackRate: { value: 1 },
      buffer: null,
      connected: [],
      connect(dest) { this.connected.push(dest); return dest; },
      disconnect() { this.connected = []; },
      start() {},
      stop() {},
    });
    const ctx = {
      currentTime: 0,
      createGain: makeNode,
      createBuffer: (nch, frames, sr) => ({
        numberOfChannels: nch,
        length: frames,
        duration: frames / sr,
        sampleRate: sr,
        copyToChannel() {},
      }),
      createBufferSource: makeNode,
      audioWorklet: { addModule: vi.fn(() => Promise.reject(new Error('worklet blocked'))) },
    };
    const entry = {
      id: 1,
      clipId: 'c1',
      el: { paused: false, ended: false, currentTime: 0, playbackRate: 1 },
      src: makeNode(),
      gain: makeNode(),
    };
    const pool = { audioCtx: ctx, elements: [entry] };
    const graph = new AudioGraph(pool);
    const cacheKey = 'dpdfnet-test-key';
    setMemoryCachedDenoised(cacheKey, { pcm: new Float32Array(128).fill(0.2), channels: 1, sampleRate: 48000 });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // Case 1: worklet already failed, clip has both Enhance (FX chain) and denoise.
    graph.failed = true;
    const fxAndDenoiseClip = {
      id: 'c1',
      audioFx: {
        enhance: { on: true, amount: 60 },
        denoise: { on: true, amount: 100, cacheKey, ready: true },
      },
    };
    expect(() => graph.apply(entry, fxAndDenoiseClip)).not.toThrow();
    expect(entry.wet?.routed).toBe(true);
    expect(entry.wet?.bus.connected).toContain(entry.gain);
    expect(entry.wet?.toFx).toBe(false);

    // Case 2: worklet claims loaded, but AudioWorkletNode constructor throws.
    vi.stubGlobal('AudioWorkletNode', class {
      constructor() { throw new Error('AudioWorkletNode boom'); }
    });
    graph.failed = false;
    graph.loaded = true;
    const wetOnlyClip = { id: 'c1', audioFx: { denoise: { on: true, amount: 100, cacheKey, ready: true } } };
    graph.apply(entry, wetOnlyClip);
    expect(entry.wet?.routed).toBe(true);
    expect(() => graph.apply(entry, fxAndDenoiseClip)).not.toThrow();
    expect(graph.failed).toBe(true);
    expect(entry.wet?.routed).toBe(true);
    expect(entry.wet?.bus.connected).toContain(entry.gain);
    expect(warnSpy).toHaveBeenCalled();

    // Case 3: if wet is removed and FX constructor throws, src reconnects directly to gain.
    const graph2 = new AudioGraph(pool);
    graph2.loaded = true;
    graph2.apply(entry, wetOnlyClip);
    expect(entry.wet?.routed).toBe(true);
    expect(() => graph2.apply(entry, { id: 'c1', audioFx: { enhance: { on: true, amount: 60 } } })).not.toThrow();
    expect(entry.src.connected).toContain(entry.gain);
    graph.dispose();
    graph2.dispose();
  });
});

describe('Wave 2 context-loss, buffering, and stall recovery', () => {
  it('pauses on webglcontextlost, emits buffering transitions, blocks play until restored, and resumes cleanly', () => {
    const p = fixture();
    onMain(p, clip('video', 0, 5));
    const { player } = setup(p);
    player.playing = false;
    player.compositor = makeMockComp();
    player.scheduler.startVideoProducer = vi.fn();

    const events = [];
    player.on('buffering', (e) => events.push(['buffering', e.buffering]));
    player.on('webglcontextlost', () => events.push(['lost']));
    player.on('webglcontextrestored', () => events.push(['restored']));

    player.play();
    expect(player.state).toBe('buffering');
    expect(player.buffering).toBe(true);
    expect(events).toEqual([['buffering', true]]);

    // Context loss pauses, clears buffering, and emits webglcontextlost.
    const ev = new Event('webglcontextlost', { cancelable: true });
    player.canvas.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    expect(player.contextLost).toBe(true);
    expect(player.compositor.lost).toBe(true);
    expect(player.state).toBe('paused');
    expect(player.buffering).toBe(false);
    expect(events).toEqual([['buffering', true], ['buffering', false], ['lost']]);

    // play() is ignored while context is lost.
    player.play();
    expect(player.playing).toBe(false);

    // Restoring clears lost state and emits webglcontextrestored.
    const invalidate = vi.spyOn(player, 'invalidate').mockImplementation(() => {});
    player.canvas.dispatchEvent(new Event('webglcontextrestored'));
    expect(player.contextLost).toBe(false);
    expect(player.compositor.lost).toBe(false);
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(events.at(-1)).toEqual(['restored']);
  });

  it('warns instead of silently forcing playback when buffering stalls past timeout', async () => {
    const p = fixture();
    onMain(p, clip('video', 0, 5));
    const { player } = setup(p);
    player.playing = false;
    player.compositor = makeMockComp();
    player.frames.isFailed = () => false;
    player.frames.openStream = async () => null;
    player.frames.decodeExact = async () => null;

    let fakeNow = 1000;
    const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      player.play();
      expect(player.state).toBe('buffering');
      // Advance past MAX_BUFFERING_WAIT_MS (2500ms) while decoder keeps returning null.
      fakeNow = 4000;
      await new Promise((r) => setTimeout(r, 40));
      expect(player.state).toBe('playing');
      expect(player.buffering).toBe(false);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0][0]).toMatch(/Buffering stalled/i);
    } finally {
      player.pause();
      dateSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });
});
