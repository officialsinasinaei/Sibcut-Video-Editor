import { describe, it, expect, vi, afterEach } from 'vitest';
import { EditorStore } from '../src/model/store.js';
import { createTimelineCanvases, videoWaveHeight, readTimelineColors } from '../src/ui/timeline/timeline-canvases.js';
import { setPref } from '../src/ui/prefs.js';
import { fixture, clip, onMain, s } from './helpers.js';

function createRecordingCtx2D() {
  const ops = [];
  let fillStyle = '';
  let strokeStyle = '';
  let lineWidth = 1;
  let globalAlpha = 1;
  const stack = [];
  return {
    ops,
    get fillStyle() { return fillStyle; },
    set fillStyle(v) { fillStyle = v; },
    get strokeStyle() { return strokeStyle; },
    set strokeStyle(v) { strokeStyle = v; },
    get lineWidth() { return lineWidth; },
    set lineWidth(v) { lineWidth = v; },
    get globalAlpha() { return globalAlpha; },
    set globalAlpha(v) { globalAlpha = v; },
    setTransform: vi.fn((...args) => ops.push({ op: 'setTransform', args })),
    clearRect: vi.fn((...args) => ops.push({ op: 'clearRect', args })),
    fillRect: vi.fn((x, y, w, h) => ops.push({ op: 'fillRect', x, y, w, h, fillStyle, globalAlpha })),
    save: vi.fn(() => {
      stack.push({ fillStyle, strokeStyle, lineWidth, globalAlpha });
      ops.push({ op: 'save' });
    }),
    restore: vi.fn(() => {
      const prev = stack.pop();
      if (prev) ({ fillStyle, strokeStyle, lineWidth, globalAlpha } = prev);
      ops.push({ op: 'restore' });
    }),
    beginPath: vi.fn(() => ops.push({ op: 'beginPath' })),
    closePath: vi.fn(() => ops.push({ op: 'closePath' })),
    rect: vi.fn((x, y, w, h) => ops.push({ op: 'rect', x, y, w, h })),
    clip: vi.fn(() => ops.push({ op: 'clip' })),
    moveTo: vi.fn((x, y) => ops.push({ op: 'moveTo', x, y })),
    lineTo: vi.fn((x, y) => ops.push({ op: 'lineTo', x, y })),
    fill: vi.fn(() => ops.push({ op: 'fill', fillStyle, globalAlpha })),
    stroke: vi.fn(() => ops.push({ op: 'stroke', strokeStyle, lineWidth, globalAlpha })),
    drawImage: vi.fn((...args) => ops.push({ op: 'drawImage', args })),
    createLinearGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
  };
}

function makeHarness({ project, rows, mediaOverrides = {}, pps = 40, scrollLeft = 0, clientWidth = 800 }) {
  const rafCallbacks = [];
  vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
    rafCallbacks.push(cb);
    return rafCallbacks.length;
  });
  vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => {});

  const store = new EditorStore(project);
  const listeners = new Map();
  const media = {
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event)?.delete(fn);
    },
    emit(event, payload) {
      listeners.get(event)?.forEach((fn) => fn(payload));
    },
    thumb: vi.fn(() => null),
    peaks: vi.fn(),
    peaksNow: vi.fn(() => null),
    ...mediaOverrides,
  };

  const clipEls = new Map();
  const contexts = new Map();
  for (const row of rows) {
    for (const c of row.track.clips) {
      const ctx2d = createRecordingCtx2D();
      contexts.set(c.id, ctx2d);
      clipEls.set(c.id, {
        node: { isConnected: true },
        cv: { width: 0, height: 0, style: {}, getContext: vi.fn(() => ctx2d) },
      });
    }
  }

  const scroller = { scrollLeft, clientWidth };
  const el = document.createElement('div');
  const canvases = createTimelineCanvases({
    el,
    scroller,
    store,
    media,
    getRows: () => rows,
    getClipEls: () => clipEls,
    getPps: () => pps,
    timeToX: (t) => (t / s(1)) * pps,
  });

  const flush = () => {
    canvases.queueCanvases();
    while (rafCallbacks.length) rafCallbacks.shift()();
  };

  return { store, media, clipEls, contexts, scroller, canvases, flush, colors: readTimelineColors(el) };
}

function constantPeaks(amp, { durationSec = 10, rate = 100, rmsAmp = amp * 0.5, withRms = true } = {}) {
  const n = Math.round(durationSec * rate);
  const data = new Float32Array(n * 2);
  const rms = withRms ? new Float32Array(n) : undefined;
  for (let i = 0; i < n; i++) {
    data[i * 2] = -amp;
    data[i * 2 + 1] = amp;
    if (rms) rms[i] = rmsAmp;
  }
  return rms ? { rate, data, rms, duration: durationSec } : { rate, data, duration: durationSec };
}

afterEach(() => {
  setPref('showVideoWaveforms', undefined);
  vi.restoreAllMocks();
});

describe('videoWaveHeight', () => {
  it('computes exact strip heights for base, overlay, large, small, and ineligible clips', () => {
    expect(videoWaveHeight(64, { trackSize: 'medium', hasAudio: true, showWaveform: true })).toBe(16);
    expect(videoWaveHeight(52, { trackSize: 'medium', hasAudio: true, showWaveform: true })).toBe(14);
    expect(videoWaveHeight(102, { trackSize: 'large', hasAudio: true, showWaveform: true })).toBe(29);
    expect(videoWaveHeight(64, { trackSize: 'small', hasAudio: true, showWaveform: true })).toBe(0);
    expect(videoWaveHeight(49, { trackSize: 'medium', hasAudio: true, showWaveform: true })).toBe(0); // bodyH 31 < 32
    expect(videoWaveHeight(200, { trackSize: 'large', hasAudio: true, showWaveform: true })).toBe(32); // capped
    expect(videoWaveHeight(64, { trackSize: 'medium', hasAudio: false, showWaveform: true })).toBe(0);
    expect(videoWaveHeight(64, { trackSize: 'medium', hasAudio: true, showWaveform: false })).toBe(0);
    expect(videoWaveHeight(64, { trackSize: 'medium', hasAudio: true, showWaveform: true, audioDetached: true })).toBe(0);
  });
});

describe('timeline-canvases inline video waveforms', () => {
  it('clips filmstrip to filmH, draws divider + rectified dual-tone peak/RMS bars', () => {
    const p = fixture();
    const [v] = onMain(p, clip('video', 0, 5));
    const pk = constantPeaks(0.6, { durationSec: 10, rmsAmp: 0.3 });
    const thumbBmp = { width: 160, height: 90 };
    const h = makeHarness({
      project: p,
      rows: [{ track: p.tracks[0], y: 0, h: 64 }], // ch=46, waveH=16, filmH=30
      mediaOverrides: {
        thumb: vi.fn(() => thumbBmp),
        peaksNow: vi.fn(() => pk),
        peaksStatus: vi.fn(() => 'ready'),
      },
    });
    h.flush();
    const g = h.contexts.get(v.id);

    // Outer filmstrip clip rect must stop strictly at filmH = 30.
    const filmClip = g.ops.find((o) => o.op === 'rect' && o.x === 0 && o.y === 0 && o.h === 30);
    expect(filmClip).toBeTruthy();

    // Background + 1px divider hairline at y = 30.
    expect(g.ops.some((o) => o.op === 'fillRect' && o.y === 30 && o.h === 16 && o.fillStyle === h.colors.waveBg)).toBe(true);
    expect(g.ops.some((o) => o.op === 'fillRect' && o.y === 30 && o.h === 1 && o.fillStyle === h.colors.waveDivider)).toBe(true);

    // Dual-tone bottom-anchored bars (y + h === 46).
    const peakBars = g.ops.filter((o) => o.op === 'fillRect' && o.fillStyle === h.colors.wavePeak);
    const rmsBars = g.ops.filter((o) => o.op === 'fillRect' && o.fillStyle === h.colors.waveRms);
    expect(peakBars.length).toBeGreaterThan(0);
    expect(rmsBars.length).toBeGreaterThan(0);
    expect(peakBars[0].y + peakBars[0].h).toBeCloseTo(46, 3);
    expect(rmsBars[0].y + rmsBars[0].h).toBeCloseTo(46, 3);
    expect(peakBars[0].h).toBeGreaterThan(rmsBars[0].h);
    h.canvases.dispose();
  });

  it('draws loading shimmer while peaks load and repaints once peaks event fires', () => {
    const p = fixture();
    const [v] = onMain(p, clip('video', 0, 4));
    let status = 'loading';
    let current = null;
    const h = makeHarness({
      project: p,
      rows: [{ track: p.tracks[0], y: 0, h: 64 }],
      mediaOverrides: {
        peaksNow: vi.fn(() => current),
        peaksStatus: vi.fn(() => status),
      },
    });
    h.flush();
    const g = h.contexts.get(v.id);
    expect(g.createLinearGradient).toHaveBeenCalled();
    expect(g.ops.some((o) => o.op === 'fillRect' && o.y === 30 && o.h === 16 && o.fillStyle === h.colors.waveBg)).toBe(true);
    expect(g.ops.some((o) => o.op === 'fillRect' && o.fillStyle === h.colors.waveRms)).toBe(false);

    // Peaks arrive -> emits 'peaks' -> canvas repaints dual-tone waveform.
    status = 'ready';
    current = constantPeaks(0.5);
    g.ops.length = 0;
    h.media.emit('peaks', { assetId: v.assetId });
    h.flush();
    expect(g.ops.some((o) => o.op === 'fillRect' && o.fillStyle === h.colors.waveRms)).toBe(true);
    h.canvases.dispose();
  });

  it('collapses waveform strip when peaksStatus is empty, asset has no audio, detached, frozen, or toggled off', () => {
    const p = fixture();
    const [v] = onMain(p, clip('video', 0, 4));
    const h = makeHarness({
      project: p,
      rows: [{ track: p.tracks[0], y: 0, h: 64 }],
      mediaOverrides: {
        peaksNow: vi.fn(() => constantPeaks(0.5)),
        peaksStatus: vi.fn(() => 'empty'),
      },
    });
    h.flush();
    const g = h.contexts.get(v.id);
    expect(g.ops.some((o) => o.op === 'fillRect' && o.fillStyle === h.colors.waveBg)).toBe(false);
    expect(g.ops.some((o) => o.op === 'fillRect' && o.fillStyle === h.colors.waveRms)).toBe(false);

    // Detached clip never requests peaks.
    h.media.peaksNow.mockClear();
    h.media.peaksStatus.mockReturnValue('ready');
    v.audioDetached = true;
    h.flush();
    expect(h.media.peaksNow).not.toHaveBeenCalled();

    // Video-only asset never requests peaks.
    v.audioDetached = false;
    v.assetId = 'silent';
    h.flush();
    expect(h.media.peaksNow).not.toHaveBeenCalled();

    // Track toggle hides waveform.
    v.assetId = 'vid';
    p.tracks[0].showWaveform = false;
    h.flush();
    expect(h.media.peaksNow).not.toHaveBeenCalled();

    // Global pref hides video waveforms.
    p.tracks[0].showWaveform = true;
    setPref('showVideoWaveforms', false);
    h.flush();
    expect(h.media.peaksNow).not.toHaveBeenCalled();
    h.canvases.dispose();
  });
});

describe('perceptual scaling, clipping highlights, RMS fallback, fades, mute, and audio tracks', () => {
  it('uses perceptual absolute scale (not auto-normalized) and hides samples below silence floor', () => {
    const p = fixture();
    const [quiet, loud, silent] = onMain(p, clip('video', 0, 2), clip('video', 2, 2), clip('video', 4, 2));
    quiet.assetId = 'q';
    loud.assetId = 'l';
    silent.assetId = 'z';
    p.assets.q = { id: 'q', kind: 'video', duration: s(4), hasAudio: true, width: 1280, height: 720 };
    p.assets.l = { id: 'l', kind: 'video', duration: s(4), hasAudio: true, width: 1280, height: 720 };
    p.assets.z = { id: 'z', kind: 'video', duration: s(4), hasAudio: true, width: 1280, height: 720 };
    const map = {
      q: constantPeaks(0.1, { durationSec: 4, withRms: false }),
      l: constantPeaks(0.8, { durationSec: 4, withRms: false }),
      z: constantPeaks(0.001, { durationSec: 4, withRms: false }),
    };
    const h = makeHarness({
      project: p,
      rows: [{ track: p.tracks[0], y: 0, h: 102 }], // waveH=29
      mediaOverrides: {
        peaksNow: vi.fn((a) => map[a.id]),
        peaksStatus: vi.fn(() => 'ready'),
      },
    });
    h.flush();
    const qBar = h.contexts.get(quiet.id).ops.find((o) => o.op === 'fillRect' && o.fillStyle === h.colors.waveRms);
    const lBar = h.contexts.get(loud.id).ops.find((o) => o.op === 'fillRect' && o.fillStyle === h.colors.waveRms);
    const zBar = h.contexts.get(silent.id).ops.find((o) => o.op === 'fillRect' && o.fillStyle === h.colors.waveRms);
    expect(qBar).toBeTruthy();
    expect(lBar).toBeTruthy();
    expect(lBar.h).toBeGreaterThan(qBar.h * 2);
    expect(zBar).toBeUndefined();
    h.canvases.dispose();
  });

  it('highlights post-volume warning (>= -1 dB) and clipping (>= 0 dB) tips', () => {
    const p = fixture();
    const [v] = onMain(p, clip('video', 0, 2, { volume: 1.0 }));
    const pk = constantPeaks(0.92, { durationSec: 10 }); // >= 0.89 warn, < 0.99 clip
    const h = makeHarness({
      project: p,
      rows: [{ track: p.tracks[0], y: 0, h: 102 }],
      mediaOverrides: {
        peaksNow: vi.fn(() => pk),
        peaksStatus: vi.fn(() => 'ready'),
      },
    });
    h.flush();
    const g = h.contexts.get(v.id);
    expect(g.ops.some((o) => o.op === 'fillRect' && o.fillStyle === h.colors.waveWarn)).toBe(true);
    expect(g.ops.some((o) => o.op === 'fillRect' && o.fillStyle === h.colors.waveClip)).toBe(false);

    // Boost volume so post-volume peak clips >= 0.99.
    v.volume = 1.2;
    g.ops.length = 0;
    h.flush();
    expect(g.ops.some((o) => o.op === 'fillRect' && o.fillStyle === h.colors.waveClip)).toBe(true);

    // Lower volume cleanly removes warn & clip highlights.
    v.volume = 0.5;
    g.ops.length = 0;
    h.flush();
    expect(g.ops.some((o) => o.op === 'fillRect' && o.fillStyle === h.colors.waveWarn)).toBe(false);
    expect(g.ops.some((o) => o.op === 'fillRect' && o.fillStyle === h.colors.waveClip)).toBe(false);
    h.canvases.dispose();
  });

  it('draws smooth fade ramps and attenuates waveform heights; clamps overlapping fades', () => {
    const p = fixture();
    const [v] = onMain(p, clip('video', 0, 4, { fadeIn: s(3), fadeOut: s(3) }));
    const pk = constantPeaks(0.7, { durationSec: 10 });
    const h = makeHarness({
      project: p,
      rows: [{ track: p.tracks[0], y: 0, h: 102 }],
      mediaOverrides: {
        peaksNow: vi.fn(() => pk),
        peaksStatus: vi.fn(() => 'ready'),
      },
    });
    h.flush();
    const g = h.contexts.get(v.id);
    const strokes = g.ops.filter((o) => o.op === 'stroke' && o.strokeStyle === h.colors.waveLine);
    expect(strokes).toHaveLength(2);
    const peakBars = g.ops.filter((o) => o.op === 'fillRect' && o.fillStyle === h.colors.wavePeak);
    const edgeBar = peakBars[0];
    const midBar = peakBars[Math.floor(peakBars.length / 2)];
    expect(midBar.h).toBeGreaterThan(edgeBar.h * 2);
    h.canvases.dispose();
  });

  it('dims waveform alpha when clip is muted, track is muted, or muted by solo', () => {
    const p = fixture();
    const [v] = onMain(p, clip('video', 0, 2));
    const audioTrack = { id: 'a1', kind: 'audio', clips: [clip('audio', 0, 2)], solo: false };
    p.tracks.push(audioTrack);
    const pk = constantPeaks(0.6);
    const h = makeHarness({
      project: p,
      rows: [{ track: p.tracks[0], y: 0, h: 64 }, { track: audioTrack, y: 70, h: 44 }],
      mediaOverrides: {
        peaksNow: vi.fn(() => pk),
        peaksStatus: vi.fn(() => 'ready'),
      },
    });
    h.flush();
    expect(h.contexts.get(v.id).ops.find((o) => o.op === 'fillRect' && o.fillStyle === h.colors.waveRms).globalAlpha).toBe(1);

    // Clip mute dims waveform.
    v.muted = true;
    h.contexts.get(v.id).ops.length = 0;
    h.flush();
    expect(h.contexts.get(v.id).ops.find((o) => o.op === 'fillRect' && o.fillStyle === h.colors.waveRms).globalAlpha).toBeCloseTo(0.35, 2);

    // Solo on audio track dims video track waveform even after unmuting clip.
    v.muted = false;
    audioTrack.solo = true;
    h.contexts.get(v.id).ops.length = 0;
    h.flush();
    expect(h.contexts.get(v.id).ops.find((o) => o.op === 'fillRect' && o.fillStyle === h.colors.waveRms).globalAlpha).toBeCloseTo(0.35, 2);
    expect(h.contexts.get(audioTrack.clips[0].id).ops.find((o) => o.op === 'fillRect' && o.fillStyle === h.colors.waveRms).globalAlpha).toBe(1);
    h.canvases.dispose();
  });

  it('keeps audio tracks symmetric with beats on top even when showVideoWaveforms is false', () => {
    setPref('showVideoWaveforms', false);
    const p = fixture();
    const ac = clip('audio', 0, 4, { beats: [s(1), s(2)] });
    const audioTrack = { id: 'a1', kind: 'audio', clips: [ac] };
    p.tracks.push(audioTrack);
    const pk = constantPeaks(0.6, { durationSec: 10, rmsAmp: 0.3 });
    const h = makeHarness({
      project: p,
      rows: [{ track: audioTrack, y: 0, h: 44 }], // ch = 28, mid = 14
      mediaOverrides: {
        peaksNow: vi.fn(() => pk),
        peaksStatus: vi.fn(() => 'ready'),
      },
    });
    h.flush();
    const g = h.contexts.get(ac.id);
    const peakBar = g.ops.find((o) => o.op === 'fillRect' && o.fillStyle === h.colors.wavePeak);
    expect(peakBar).toBeTruthy();
    // Symmetric around midline (14).
    expect((peakBar.y + peakBar.y + peakBar.h) / 2).toBeCloseTo(14, 1);

    const lastPeakIdx = g.ops.findLastIndex((o) => o.op === 'fillRect' && o.fillStyle === h.colors.waveRms);
    const firstBeatIdx = g.ops.findIndex((o) => o.op === 'fillRect' && o.fillStyle === h.colors.marker);
    expect(firstBeatIdx).toBeGreaterThan(lastPeakIdx);
    h.canvases.dispose();
  });

  it('warms peaks lazily only for visible eligible audio and video clips', () => {
    const p = fixture();
    const [visVid, offVid] = onMain(p, clip('video', 0, 2), clip('video', 100, 2));
    const silentVid = clip('video', 2, 2, { assetId: 'silent' });
    const detachedVid = clip('video', 4, 2, { audioDetached: true });
    p.tracks[0].clips.push(silentVid, detachedVid);
    const visAud = clip('audio', 0, 2);
    const offAud = clip('audio', 100, 2);
    visAud.assetId = 'aud-vis';
    offAud.assetId = 'aud-off';
    p.assets['aud-vis'] = { id: 'aud-vis', kind: 'audio', duration: s(4), hasAudio: true };
    p.assets['aud-off'] = { id: 'aud-off', kind: 'audio', duration: s(4), hasAudio: true };
    const audioTrack = { id: 'a1', kind: 'audio', clips: [visAud, offAud] };
    p.tracks.push(audioTrack);

    const h = makeHarness({
      project: p,
      rows: [{ track: p.tracks[0], y: 0, h: 64 }, { track: audioTrack, y: 70, h: 44 }],
      pps: 40,
      scrollLeft: 0,
      clientWidth: 600,
    });
    h.canvases.warmPeaks();
    const warmedIds = h.media.peaks.mock.calls.map(([a]) => a.id);
    expect(warmedIds).toContain(visVid.assetId);
    expect(warmedIds).toContain('aud-vis');
    expect(warmedIds).not.toContain('silent');
    expect(warmedIds).not.toContain('aud-off');
    expect(warmedIds).toHaveLength(2);
    void offVid;
    h.canvases.dispose();
  });
});
