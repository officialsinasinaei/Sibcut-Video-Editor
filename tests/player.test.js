// The live preview's playback of media elements (jsdom: elements are stand-ins).
import { describe, it, expect, afterEach, vi } from 'vitest';
import { EditorStore } from '../src/model/store.js';
import { Player } from '../src/engine/player.js';
import { TimelineClock } from '../src/engine/timeline-clock.js';
import { FrameCache, MAX_VIDEO_CACHE_BYTES } from '../src/engine/frame-cache.js';
import { Compositor } from '../src/engine/compositor.js';
import { sweepClipFx } from '../src/engine/fx-render.js';
import { MediaPool } from '../src/engine/media-pool.js';
import { evaluate } from '../src/engine/scene.js';
import { addClip, setTransition, setSpeed } from '../src/model/timeline.js';
import { createCompound, breakApart } from '../src/model/compound.js';
import { fixture, clip, onMain, s } from './helpers.js';

const players = [];
afterEach(() => {
  for (const p of players.splice(0)) p.dispose();
});

/** A player whose pool hands out fake elements: { el, gain } per clip id. */
function setup(project) {
  const store = new EditorStore(project);
  const player = new Player({ store, library: { mediaURL: () => 'blob:x' }, canvas: document.createElement('canvas') });
  players.push(player);
  const entries = new Map();
  const pool = player.pool;
  pool.audioCtx = { currentTime: 0, close: () => Promise.resolve() };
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
  const frame = (t) => player._syncMedia(t, evaluate(store.project, t));
  return { player, entries, frame };
}

describe('preview playback through transitions', () => {
  it('drives a retained partner at the retimed source rate and keeps its sound silent', () => {
    const p = fixture();
    const [a, b] = onMain(p, clip('video', 0, 2), clip('video', 2, 2, { in: s(3) }));
    setTransition(p, a.id, 'mix', s(1));
    const c = createCompound(p, [a.id, b.id], { ripple: false });
    c.in = s(1.6); c.duration = s(0.3);
    const [child] = breakApart(p, c.id);
    setSpeed(p, child.id, 2, { ripple: false });
    const { player, entries, frame } = setup(p);
    player._startWait = { ref: null };
    frame(s(0.1));
    const partner = entries.get(`${child.id}~transition:0`);
    expect(partner.el.currentTime).toBeCloseTo(2.8);
    expect(partner.el.playbackRate).toBeCloseTo(2);
    expect(partner.gain.gain.value).toBe(0);
    expect(player._startWait.ref.entry).toBe(entries.get(child.id));
  });
  it('silences the outgoing clip once its cut has passed, as the export does', () => {
    const p = fixture();
    const [a, b] = onMain(p, clip('video', 0, 5, { transition: { id: 'mix', duration: s(2) } }), clip('video', 5, 5, { in: s(2) }));
    const { entries, frame } = setup(p);
    frame(s(4.5));
    expect(entries.get(a.id).gain.gain.value).toBe(1);
    expect(entries.get(b.id).gain.gain.value).toBe(0);
    frame(s(5.5));
    // A is still drawn (fading out) but no longer heard.
    expect(entries.get(a.id).el.paused).toBe(false);
    expect(entries.get(a.id).gain.gain.value).toBe(0);
    expect(entries.get(b.id).gain.gain.value).toBe(1);
  });

  it('holds the first frame of an incoming clip without a head handle instead of looping it', () => {
    const p = fixture();
    const [, b] = onMain(p, clip('video', 0, 5, { transition: { id: 'mix', duration: s(2) } }), clip('video', 5, 5));
    const { entries, frame } = setup(p);
    for (const t of [4.1, 4.3, 4.5, 4.7, 4.9]) frame(s(t));
    const el = entries.get(b.id).el;
    expect(el.paused).toBe(true);
    expect(el.plays).toBe(0);
    expect(el.currentTime).toBe(0);
    frame(s(5.05));
    expect(el.paused).toBe(false);
  });

  it('plays the head handle of an incoming clip that has one', () => {
    const p = fixture();
    const [, b] = onMain(p, clip('video', 0, 5, { transition: { id: 'mix', duration: s(2) } }), clip('video', 5, 5, { in: s(3) }));
    const { entries, frame } = setup(p);
    frame(s(4.2));
    const el = entries.get(b.id).el;
    expect(el.paused).toBe(false);
    expect(el.currentTime).toBeCloseTo(2.2, 5);
  });

  it('holds the last frame of an outgoing clip that ends with its media', () => {
    const p = fixture(); // 'vid' is 10 s long
    const [a] = onMain(p, clip('video', 0, 5, { in: s(5), transition: { id: 'wipe-left', duration: s(2) } }), clip('video', 5, 5));
    const { entries, frame } = setup(p);
    frame(s(4.9));
    for (const t of [5.1, 5.3, 5.5, 5.7, 5.9]) frame(s(t));
    const e = entries.get(a.id);
    expect(e.el.paused).toBe(true);
    expect(e.el.currentTime).toBeCloseTo(9.999, 3);
    expect(e.gain.gain.value).toBe(0);
  });

  it('holds the last frame of a clip that runs past the end of its media instead of replaying it', () => {
    const p = fixture(); // 'vid' is 10 s long; the clip asks for 12 s of it (a shorter file replaced it)
    const [a] = onMain(p, clip('video', 0, 12));
    const { entries, frame } = setup(p);
    frame(s(9.9));
    expect(entries.get(a.id).el.paused).toBe(false);
    for (const t of [10.1, 10.5, 11, 11.5]) frame(s(t));
    const e = entries.get(a.id);
    // Playing on at the media's end would start the element over from its first frame.
    expect(e.el.paused).toBe(true);
    expect(e.el.plays).toBe(1);
    expect(e.el.currentTime).toBeCloseTo(9.999, 3);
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
    // Held there, not sought again every frame.
    expect(e.el.seeks).toBe(seeks);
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

describe('starting playback', () => {
  it('holds the clock until the video on screen has started, then runs with it', () => {
    const p = fixture();
    onMain(p, clip('video', 0, 5));
    const { player, entries, frame } = setup(p);
    player.playing = false;
    player.invalidate = () => {};
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      player.play();
      frame(0);
      const el = [...entries.values()][0].el;
      expect(el.paused).toBe(false);
      now = 1100; // 100 ms in, the video has not moved yet
      expect(player._heldTime(now)).toBe(0);
      now = 1150;
      el.currentTime = 0.05; // now it plays
      expect(player._heldTime(now)).toBe(50_000);
      now = 1200;
      el.currentTime = 0.1;
      expect(player._heldTime(now)).toBe(100_000);
      // After the start-up window the clock runs on its own.
      now = 2000;
      expect(player._heldTime(now)).toBe(null);
      expect(player.timeStart + (now - player.clockStart) * 1000).toBe(900_000);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('runs at once when no video is on screen', () => {
    const p = fixture();
    onMain(p, clip('image', 0, 5));
    const { player, frame } = setup(p);
    player.playing = false;
    player.invalidate = () => {};
    player.play();
    frame(0);
    expect(player._heldTime(performance.now())).toBe(null);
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

describe('warming up the next clip', () => {
  it('lets the element playing a split clip play on into its second half', () => {
    const p = fixture();
    const [, b] = onMain(p, clip('video', 0, 5), clip('video', 5, 5, { in: s(5) }));
    const { entries, frame } = setup(p);
    for (const t of [3.6, 4.2, 4.9]) frame(s(t));
    // No second element sought to the second half and left waiting.
    expect(entries.has(b.id)).toBe(false);
  });

  it('readies the next clip at the first frame its transition shows', () => {
    const p = fixture();
    const [a, b] = onMain(p, clip('video', 0, 5, { transition: { id: 'mix', duration: s(2) } }), clip('video', 5, 5, { in: s(3) }));
    const { entries, frame } = setup(p);
    frame(s(3));
    // The transition starts drawing b at 4 s, one second before its start: 2 s into the file.
    expect(entries.get(b.id).el.currentTime).toBeCloseTo(2, 5);
    expect(entries.get(b.id).el.paused).toBe(true);
    for (const t of [4.2, 5.5, 6.5]) frame(s(t));
    // Once a has left the screen it is not sought back to its start to be readied again.
    expect(entries.get(a.id).el.currentTime).toBeCloseTo(5.5, 5);
  });
});

describe('a player that was disposed', () => {
  it('stays stopped when something it was waiting for finishes later', () => {
    const p = fixture();
    onMain(p, clip('video', 0, 4));
    const store = new EditorStore(p);
    const player = new Player({ store, library: { mediaURL: () => 'blob:x' }, canvas: document.createElement('canvas') });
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

describe('a jump during playback on a file that seeks slowly', () => {
  /** Drive the real clock, element drive and seek bookkeeping against an element whose seeks take `latency` ms. */
  function simulate(latency, seconds = 6) {
    let now = 1000;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const el = {
      paused: false, seeking: false, duration: 600, playbackRate: 1, readyState: 4, pos: 2, target: 0, done: 0, seeks: 0,
      play() { this.paused = false; return Promise.resolve(); },
      pause() { this.paused = true; },
    };
    Object.defineProperty(el, 'currentTime', {
      get() { return this.seeking ? this.target : this.pos; },
      set(v) { this.target = v; this.seeking = true; this.done = now + latency; this.seeks++; },
    });
    const entry = { el, pendingSeek: null, gain: null };
    const pool = { seek: MediaPool.prototype.seek, seekLead: MediaPool.prototype.seekLead, _seeked: MediaPool.prototype._seeked };
    const p = Object.assign(Object.create(Player.prototype), { playing: true, store: { fps: 30 }, pool, audioGraph: { reset() {} }, invalidate() {} });
    const c = { id: 'c', start: 0, in: 0, duration: 600e6, speed: 1 };
    // The user clicks the timeline at 10 s while it plays.
    p.timeStart = 10e6;
    p.clockStart = now;
    p._holdClock();
    const dt = 1000 / 60;
    let lag = 0;
    for (let i = 0; i < seconds * 60; i++) {
      now += dt;
      if (el.seeking && now >= el.done) {
        el.seeking = false;
        el.pos = el.target;
        pool._seeked(entry);
      } else if (!el.paused && !el.seeking) el.pos += dt / 1000;
      const t = p._heldTime(now) ?? p.timeStart + (now - p.clockStart) * 1000;
      const w = p._startWait;
      if (w && !w.ref && !el.paused) w.ref = { entry, sec: t / 1e6, t, speed: 1 };
      p._drive(entry, c, t / 1e6, 30, true, t, false);
      if (p._startWait) p._startWait.synced = true;
      if (i > 4 * 60) lag = Math.max(lag, Math.abs(t / 1e6 - el.currentTime));
    }
    clock.mockRestore();
    return { seeks: el.seeks, seeking: el.seeking, lag };
  }

  it.each([60, 190, 230, 300, 600, 1200])('settles when a seek takes %i ms', (latency) => {
    const r = simulate(latency);
    expect(r.seeking).toBe(false);
    expect(r.seeks).toBeLessThanOrEqual(4);
    // Within what playback tolerates without seeking again.
    expect(r.lag).toBeLessThan(0.2);
  });
});

describe('deterministic cutout transport state machine', () => {
  it('increments _epoch, cancels raf, pauses pool, and halts cleanly on pause()', () => {
    const p = fixture();
    onMain(p, clip('video', 0, 5));
    const { player } = setup(p);
    player.compositor = { _matteCache: null, resize() {}, render() { return true; }, dispose() {} };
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
    player.compositor = { _matteCache: { hasFrame: () => false, totalBytes: 0, maxBytes: 1e9, dispose() {} }, resize() {}, render() { return true; }, dispose() {} };
    player._startVideoProducer = vi.fn();

    player.play();
    expect(player.state).toBe('buffering');
    expect(player.playing).toBe(true);
    // Audio elements remain strictly paused while buffering.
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
    expect(player.state).toBe('paused');
  });

  it('transitions cleanly to paused and emits play:false at end of cutout playback without buffering livelock, and restarts on play()', () => {
    const p = fixture();
    const c = clip('video', 0, 3.44);
    c.cutout = { feather: 25, shrink: 0, smooth: 40 };
    onMain(p, c);
    const { player } = setup(p);
    player.compositor = { _matteCache: { hasFrame: () => false, reconcile() {}, totalBytes: 0, maxBytes: 1e9, dispose() {} }, resize() {}, render() { return true; }, dispose() {} };
    player._startVideoProducer = vi.fn();

    const playEvents = [];
    player.on('play', (ev) => playEvents.push(ev.playing));

    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      player.state = 'playing';
      player.clockStart = 1000;
      player.timeStart = 3_400_000;
      player._startWait = null;

      // Cross end-of-clip (3_440_000us) even though boundary matte is uncached: must pause cleanly, never enter buffering.
      now = 1060;
      player._tick();
      expect(player.state).toBe('paused');
      expect(player.playing).toBe(false);
      expect(playEvents).toEqual([false]);

      // Stopping slightly inside final frame still rewinds cleanly to 0 on play().
      player.store.seek(3_433_333);
      player.play();
      expect(player.store.time).toBe(0);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('snapshots already-decoded video element immediately without blocking on FrameSource._open', async () => {
    const p = fixture();
    const c = clip('video', 0, 10);
    c.cutout = { feather: 25, shrink: 0, smooth: 0 };
    onMain(p, c);
    const { player, entries } = setup(p);
    await Promise.resolve(); // flush constructor microtask before attaching mock compositor
    player.playing = false;
    player.state = 'paused';
    const inferCalls = [];
    const decodeExactSpy = vi.spyOn(player.frames, 'decodeExact').mockResolvedValue(null);
    vi.spyOn(player.frames, 'isReady').mockReturnValue(false);
    vi.spyOn(player.frames, 'request').mockImplementation(() => {});

    player.compositor = {
      _matteCache: {
        setPlayhead: vi.fn(),
        hasFrame: () => false,
        hasAlpha: () => false,
        pairCanvas: vi.fn(),
        inferFromCanvas: async (_l, opts) => { inferCalls.push(opts); return { key: 'a|0', sourceCanvas: opts.sourceCanvas }; },
        reconcile() {},
        dispose() {},
      },
      resize() {},
      render() { return true; },
      dispose() {},
    };

    const fakeEl = { currentTime: 0, seeking: false, readyState: 4, videoWidth: 1920, videoHeight: 1080 };
    const origCreate = document.createElement.bind(document);
    const createSpy = vi.spyOn(document, 'createElement').mockImplementation((tag) => {
      if (tag === 'canvas') return { width: 0, height: 0, getContext: () => ({ drawImage: vi.fn() }) };
      return origCreate(tag);
    });
    player._frameElements = new Map([[c.id, { el: fakeEl }]]);
    try {
      player._requestCutoutFrame({ clip: c, cutout: c.cutout }, { id: 'a1', width: 1920, height: 1080 }, 0, 0);
      await player._cutoutJobs.get(c.id).inFlight;
      expect(inferCalls).toHaveLength(1);
      expect(inferCalls[0].priority).toBe('urgent');
      expect(decodeExactSpy).not.toHaveBeenCalled();
    } finally {
      createSpy.mockRestore();
      void entries;
    }
  });
});

describe('v1 TimelineClock and FrameCache Four Laws', () => {
  it('locks TimelineClock to running AudioContext.currentTime, falls back monotonically, and quantizes frames', () => {
    const clock = new TimelineClock();
    const audioCtx = { state: 'running', currentTime: 10.0 };
    clock.start(1_000_000, 500, audioCtx);
    audioCtx.currentTime = 10.5;
    // Ignores jittery performance.now when live AudioContext clock is running
    expect(clock.currentUs(900, audioCtx)).toBeCloseTo(1_500_000, -1);
    const q = clock.quantize(1_512_000, 30);
    expect(q.frameIdx).toBe(45);
    expect(q.timeUs).toBe(1_500_000);

    // Suspended audio context cleanly falls back to monotonic performance.now
    audioCtx.state = 'suspended';
    clock.start(0, 1000, audioCtx);
    expect(clock.currentUs(1250, audioCtx)).toBe(250_000);
  });

  it('keys FrameCache strictly by (sourceId, frameIdx), separates meta, caps <= 256MB, and evicts farthest with canvas release', () => {
    expect(MAX_VIDEO_CACHE_BYTES).toBe(256 * 1024 * 1024);
    // 100x100 RGBA canvas = 40,000 B -> maxBytes 100,000 B holds 2 pixel canvases while retaining lightweight meta
    const fc = new FrameCache({ maxBytes: 100_000 });
    fc.protectedRadius = 20;
    const c10 = { width: 100, height: 100 };
    const c2000 = { width: 100, height: 100 };
    const c11 = { width: 100, height: 100 };

    fc.setPlayhead('assetA', 10);
    fc.set('assetA', 10, { canvas: c10, sec: 0.333, ts: 0.333 });
    fc.set('assetA', 2000, { canvas: c2000, sec: 66.667, ts: 66.667 });
    fc.set('assetA', 11, { canvas: c11, sec: 0.367, ts: 0.367 });

    // Distant frame 2000 must be evicted & zeroed, protecting near-playhead 10 & 11
    expect(fc.has('assetA', 2000)).toBe(false);
    expect(c2000.width).toBe(0);
    expect(c2000.height).toBe(0);
    expect(fc.has('assetA', 10)).toBe(true);
    expect(fc.has('assetA', 11)).toBe(true);
    // Law 1: compact metadata survives pixel eviction
    expect(fc.getMeta('assetA', 2000)?.frameIdx).toBe(2000);
    // Law 3: any clip ID sharing assetA reuses exact (assetA, 10)
    expect(fc.getExact('assetA', 10)?.canvas).toBe(c10);
    expect(fc.frameBytes).toBeLessThanOrEqual(100_000);
    fc.dispose();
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
    player._useUnifiedVideoDecoder = () => true;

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
    player._useUnifiedVideoDecoder = () => true;

    const sharedCanvas = { width: 1280, height: 720 };
    player.frameCache.set('vid', 30, { canvas: sharedCanvas, sec: 1.0, ts: 1.0 });

    const mc = {
      alphas: new Map([['vid|30', { key: 'vid|30', assetId: 'vid', frameIdx: 30, w: 512, h: 512, modelAlpha: new Uint8Array(512 * 512), version: 7 }]]),
      frameBytes: 0,
      setPlayhead: vi.fn(),
      getAlphaPacket(clipId, assetId, idx, layer, info) {
        const al = this.alphas.get(`${assetId}|${idx}`);
        return al ? { key: al.key, clipId, w: al.w, h: al.h, bytes: al.modelAlpha, version: al.version, sourceCanvas: info.sourceCanvas, sec: info.sec } : null;
      },
      reconcile: vi.fn(),
      dispose: vi.fn(),
    };
    player.compositor = { _matteCache: mc, warmProjectPrograms: vi.fn(), resize: vi.fn(), render: () => true, dispose: vi.fn() };

    const res = player._resolve({ kind: 'media', clip: c, asset: p.assets.vid, sourceTime: 1e6, trackIndex: 0 });
    expect(res).toBeTruthy();
    expect(res.key).toBe('vid:cCut');
    expect(res.source).toBe(sharedCanvas);
    expect(mc.frameBytes).toBe(0);

    // Slider-only edits (Edge softness / Edge position / opacity) must NOT abort background wave (_bgGen) or re-reconcile
    const genBefore = player._bgGen;
    mc.reconcile.mockClear();
    player.store.update('Edit Cutout Slider', (proj) => {
      proj.tracks[0].clips[0].cutout = { feather: 70, shrink: 12, smooth: 40 };
    });
    expect(player._bgGen).toBe(genBefore);
    expect(mc.reconcile).not.toHaveBeenCalled();
  });
});

describe('Audio continuity & scrub-resume (unified WebCodecs mode)', () => {
  it('never re-seeks or micro-nudges playbackRate on steady-speed playback despite async play() startup latency and quantized frame ticks', () => {
    const p = fixture();
    onMain(p, clip('video', 0, 10, { id: 'cAud', assetId: 'vid' }));
    const store = new EditorStore(p);
    const player = new Player({ store, library: { mediaURL: () => 'blob:x', mediaBlob: async () => new Blob() }, canvas: document.createElement('canvas') });
    players.push(player);
    player._useUnifiedVideoDecoder = () => true;
    player.compositor = { _matteCache: { setPlayhead: () => {}, hasAlpha: () => true, reconcile: () => {}, dispose: () => {} }, warmProjectPrograms: () => {}, resize: () => {}, render: () => true, dispose: () => {} };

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

    // Seed initial frames so play() enters 'playing' immediately
    for (let i = 0; i < 4; i++) player.frameCache.set('vid', i, { canvas: { width: 1280, height: 720 }, sec: i / 30, ts: i / 30 });

    player.play();
    expect(player.state).toBe('playing');

    // Simulate 30 frames (1s) where el.play() takes 120ms to start advancing audio (elTime lags by 120ms),
    // and quantized visual frames step in 33.3ms chunks while audio clock advances continuously.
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
    player._useUnifiedVideoDecoder = () => true;

    let elTime = 0;
    let seeks = 0;
    let pauses = 0;
    const el = {
      paused: true, readyState: 4, seeking: false, duration: 10, playbackRate: 1,
      play() { this.paused = false; return Promise.resolve(); },
      pause() { this.paused = true; pauses++; },
    };
    Object.defineProperty(el, 'currentTime', { get: () => elTime, set: (v) => { elTime = v; seeks++; } });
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
    player.compositor = { _matteCache: mc, warmProjectPrograms: () => {}, resize: () => {}, render: () => true, dispose: () => {} };

    // Scrub to 2.15s while elTime was at 2.00s (150ms gap < old 250ms tol)
    elTime = 2.0;
    player.beginScrub();
    store.seek(2_150_000);
    player.renderFrame(player.time);
    expect(elTime).toBe(2.0); // still unseeked during active scrub

    player.endScrub();
    player.renderFrame(player.time);
    expect(elTime).toBeCloseTo(2.15, 2); // tightly aligned <= 20ms on endScrub!

    // During playing, a transient matte miss at frame 5 must NOT pause audio or enter buffering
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
    // Coherent frame fallback still resolves during playing
    const res = player._resolve({ kind: 'media', clip: c, asset: p.assets.vid, sourceTime: 170_000, trackIndex: 0 });
    expect(res?.source).toBe(coherentCanvas);
  });
});


