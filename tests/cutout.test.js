import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// The real model needs WebAssembly and a canvas; the panel only needs its state.
vi.mock('../src/media/segmenter.js', () => {
  let state = 'idle';
  const listeners = new Set();
  return {
    SEG_SIZE: 1920,
    computeMatteDims: (w, h) => ({ width: w || 640, height: h || 360, downsampleRatio: 0.25 }),
    createMatteSession: () => ({ id: 'mock-1', r: null, reset() { this.r = null; }, dispose() {} }),
    segmentFrame: () => Promise.resolve(null),
    executionProvider: () => 'ort-node-cpu',
    ready: vi.fn(() => {
      state = 'loading';
      for (const fn of listeners) fn(state);
      return Promise.resolve(false);
    }),
    segmenterState: () => state,
    segmenterError: () => 'nope',
    // Tests: the model download failed.
    failLoad: () => {
      state = 'failed';
      for (const fn of listeners) fn(state);
    },
    onSegmenterChange: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
});

import {
  CUTOUT_DEFAULT,
  normalizeCutout,
  normalizeStrokes,
  strokeOverride,
  applyOverride,
  matteWindow,
  stabilizeBytes,
  quantizeMatte,
  computeLetterboxRect,
  applyEdgeFadeBlack,
  unpadMatteBytes,
  cleanupLargestCC,
} from '../src/model/cutout.js';
import { normalizeClip, makeClip, createProject } from '../src/model/project.js';
import { captureAttributes, applyAttributes, attributeGroupsFor } from '../src/ui/organize-actions.js';
import { usesCutout } from '../src/engine/cutout.js';
import { LAYER_FS } from '../src/engine/shaders.js';
import { evaluate } from '../src/engine/scene.js';
import { EditorStore } from '../src/model/store.js';
import { createActions } from '../src/ui/actions.js';
import { createInspector } from '../src/ui/inspector/index.js';
import * as T from '../src/model/timeline.js';
import { US } from '../src/lib/time.js';

describe('cutout model', () => {
  it('normalizes settings and clamps them', () => {
    expect(CUTOUT_DEFAULT).toEqual({ feather: 12, shrink: 0, smooth: 30 });
    expect(normalizeCutout({})).toEqual(CUTOUT_DEFAULT);
    expect(normalizeCutout({ feather: 400, shrink: -90, smooth: 'x' })).toEqual({ feather: 100, shrink: -50, smooth: CUTOUT_DEFAULT.smooth });
  });

  it('computes letterbox rects, applies edge-fade-to-black padding, and unpads losslessly', () => {
    const port = computeLetterboxRect(484, 868, 512);
    expect(port).toMatchObject({ w: 285, h: 512, x: 113, y: 0 });
    const land = computeLetterboxRect(1920, 1080, 512);
    expect(land).toMatchObject({ w: 512, h: 288, x: 0, y: 112 });
    const sq = computeLetterboxRect(1080, 1080, 512);
    expect(sq).toMatchObject({ w: 512, h: 512, x: 0, y: 0 });

    // Edge-fade-to-black on a 10x4 canvas with content rect x=3, w=4, y=0, h=4.
    const rgba = new Uint8ClampedArray(10 * 4 * 4);
    for (let y = 0; y < 4; y++) {
      for (let x = 3; x < 7; x++) {
        const p = (y * 10 + x) * 4;
        rgba[p] = 200;
        rgba[p + 1] = 100;
        rgba[p + 2] = 50;
        rgba[p + 3] = 255;
      }
    }
    applyEdgeFadeBlack(rgba, 10, 4, { x: 3, y: 0, w: 4, h: 4 });
    // Outer left/right borders fade to pure black.
    expect(rgba[0]).toBe(0);
    expect(rgba[9 * 4]).toBe(0);
    // Pixels directly adjacent to content keep faded edge color (> 0, < edge).
    expect(rgba[2 * 4]).toBeGreaterThan(100);
    expect(rgba[2 * 4]).toBeLessThan(200);
    expect(rgba[7 * 4]).toBeGreaterThan(100);
    expect(rgba[7 * 4]).toBeLessThan(200);
    // Content pixels stay untouched.
    expect(rgba[3 * 4]).toBe(200);

    // Unpad bottom-up matte bytes accurately.
    const mat = new Uint8Array(4 * 4);
    // Put value 250 at top-down row 1, col 2 -> bottom-up row 2, col 2.
    mat[2 * 4 + 2] = 250;
    const up = unpadMatteBytes(mat, 4, 4, { x: 1, y: 1, w: 2, h: 2 }, { bottomUp: true });
    expect(up.width).toBe(2);
    expect(up.height).toBe(2);
    // Top-down row 0, col 1 of cropped rect -> bottom-up row 1, col 1.
    expect(up.bytes[1 * 2 + 1]).toBe(250);
  });

  it('keeps largest 8-connected component with 7x7 dilated soft edge and removes detached islands', () => {
    const w = 32;
    const h = 32;
    const bytes = new Uint8Array(w * h);
    // Main person body: 10x10 opaque block (100 px) at (4..13, 4..13)
    for (let y = 4; y <= 13; y++) {
      for (let x = 4; x <= 13; x++) bytes[y * w + x] = 250;
    }
    // Soft wispy hair pixel (0.25 = 64) 2px outside body -> inside 7x7 dilation (radius=3), must survive!
    bytes[2 * w + 8] = 64;
    // Detached floating vase island (3x3 opaque block) far away at (25..27, 25..27) -> must be zeroed!
    for (let y = 25; y <= 27; y++) {
      for (let x = 25; x <= 27; x++) bytes[y * w + x] = 240;
    }
    // Faint detached smudge (0.20 = 51) at (28, 2) -> must be zeroed!
    bytes[2 * w + 28] = 51;

    cleanupLargestCC(bytes, w, h, { thresh: 0.35, dilateRadius: 3 });

    expect(bytes[8 * w + 8]).toBe(250); // body kept
    expect(bytes[2 * w + 8]).toBe(64);  // soft hair edge inside dilation kept
    expect(bytes[26 * w + 26]).toBe(0); // detached vase killed
    expect(bytes[2 * w + 28]).toBe(0);  // detached smudge killed
  });

  it('keeps the field on video and image clips through a save', () => {
    const v = normalizeClip({ ...makeClip('video', { assetId: 'a', duration: US }), cutout: { feather: 10, shrink: 5, smooth: 0 } });
    expect(v.cutout).toEqual({ feather: 10, shrink: 5, smooth: 0 });
    const plain = normalizeClip(makeClip('image', { assetId: 'a', duration: US }));
    expect('cutout' in plain).toBe(false);
  });

  it('turns feather and shrink into a matte window', () => {
    const [lo, hi] = matteWindow({ feather: 0, shrink: 0 });
    expect(lo).toBeLessThan(0.5);
    expect(hi).toBeGreaterThan(0.5);
    expect(hi - lo).toBeLessThan(0.05);
    const [wl, wh] = matteWindow({ feather: 100, shrink: 0 });
    expect(wh - wl).toBeGreaterThan(0.5);
    // Shrinking needs more confidence to keep a pixel.
    expect(matteWindow({ feather: 20, shrink: 40 })[0]).toBeGreaterThan(matteWindow({ feather: 20, shrink: -40 })[0]);
    for (const c of [{ feather: 100, shrink: 50 }, { feather: 100, shrink: -50 }]) {
      const [a, b] = matteWindow(c);
      expect(a).toBeGreaterThanOrEqual(0);
      expect(b).toBeLessThanOrEqual(1);
      expect(b).toBeGreaterThan(a);
    }
  });

  it('steadies small flicker continuously but lets real motion through', () => {
    const bPrev = new Uint8ClampedArray([100, 0, 255]);
    const bNext = stabilizeBytes(new Uint8ClampedArray([110, 255, 250]), bPrev, 80);
    expect(bNext[0]).toBeGreaterThanOrEqual(100);
    expect(bNext[0]).toBeLessThan(104); // small jitter heavily damped
    expect(bNext[1]).toBeGreaterThan(240); // jump from 0 to 255 is real motion, passes through
    expect(stabilizeBytes(new Uint8ClampedArray([110]), new Uint8ClampedArray([100]), 0)[0]).toBe(110);
    expect(stabilizeBytes(new Uint8ClampedArray([110]), null, 80)[0]).toBe(110);

    // Same buffer reference and identical distinct buffer both exit cleanly with no change.
    const same = new Uint8Array(64).fill(128);
    expect(stabilizeBytes(same, same, 80, 8, 8)).toBe(same);
    expect(stabilizeBytes(new Uint8Array(same), same, 80, 8, 8)).toEqual(same);

    const bytes = new Uint8Array(3);
    quantizeMatte(new Float32Array([0.5, 0.0, 1.0]), bytes, new Float32Array([1.0, 0.0, -1.0]));
    expect(Array.from(bytes)).toEqual([255, 0, 0]);
  });

  it('locks isolated static-edge boiling while passing coherent 5x5 hand motion with zero lag', () => {
    const w = 12, h = 12;
    const prev = new Uint8Array(w * h).fill(128);
    const next = new Uint8Array(w * h).fill(128);
    // Isolated 1-px static boundary boil (+64/255 = +0.25) at (2, 2)
    next[2 * w + 2] = 192;
    // Coherent 5x5 moving hand patch (+110/255 = +0.43) centered at (8, 8)
    for (let y = 6; y <= 10; y++) {
      for (let x = 6; x <= 10; x++) next[y * w + x] = 238;
    }

    stabilizeBytes(next, prev, 70, w, h);
    // Isolated boil at (2, 2) is strongly locked (< 8% of +64 delta)
    expect(next[2 * w + 2] - 128).toBeLessThan(6);
    // Coherent 5x5 moving hand at (8, 8) passes through with zero motion lag
    expect(next[8 * w + 8]).toBe(238);
  });

  it('keeps valid brush strokes only', () => {
    expect(normalizeCutout({ strokes: [] })).toEqual(CUTOUT_DEFAULT);
    const s = normalizeStrokes([{ keep: 1, size: 9, pts: [[0.123456, 2], ['x', 0], [-1, 0.5]] }, { pts: [] }, null, { size: 0.1 }]);
    expect(s).toEqual([{ keep: true, size: 0.5, pts: [[0.1235, 1], [0, 0.5]] }]);
    expect(normalizeCutout({ strokes: s }).strokes).toEqual(s);
  });

  it('paints strokes into an override map, later strokes winning', () => {
    const W = 64;
    const ov = strokeOverride([{ keep: false, size: 0.25, pts: [[0.5, 0.5]] }], W, W, 1);
    const at = (o, u, v) => o[Math.floor(v * W) * W + Math.floor(u * W)];
    expect(at(ov, 0.5, 0.5)).toBe(-1);
    expect(at(ov, 0.1, 0.1)).toBe(0);
    // A line of keep across the middle overrides the remove dot.
    const both = strokeOverride([{ keep: false, size: 0.25, pts: [[0.5, 0.5]] }, { keep: true, size: 0.1, pts: [[0.1, 0.5], [0.9, 0.5]] }], W, W, 1);
    expect(at(both, 0.5, 0.5)).toBe(1);
    expect(at(both, 0.3, 0.5)).toBe(1);
    expect(at(both, 0.5, 0.4)).toBe(-1);
    // Wide frames squeeze the brush horizontally in the stretched map.
    const wide = strokeOverride([{ keep: true, size: 0.5, pts: [[0.5, 0.5]] }], W, W, 2);
    const span = (o, row) => [...o.subarray(row * W, row * W + W)].filter((v) => v > 0.5).length;
    expect(span(wide, W / 2)).toBeLessThan(span(strokeOverride([{ keep: true, size: 0.5, pts: [[0.5, 0.5]] }], W, W, 1), W / 2) * 0.6);
  });

  it('applies the override to matte values', () => {
    const data = new Uint8ClampedArray([0, 200, 100, 100]);
    applyOverride(data, new Float32Array([1, -1, 0.5, 0]));
    expect([...data]).toEqual([255, 0, 178, 100]);
  });

  it('is copied as its own attribute group', () => {
    const src = makeClip('video', { assetId: 'a', duration: US });
    src.cutout = { feather: 5, shrink: 10, smooth: 20 };
    expect(attributeGroupsFor(src).map((g) => g.id)).toContain('cutout');
    const dst = makeClip('image', { assetId: 'b', duration: US });
    applyAttributes(dst, captureAttributes(src), ['cutout'], src.duration);
    expect(dst.cutout).toEqual(src.cutout);
    expect(dst.cutout).not.toBe(src.cutout);
  });

  it('reaches the layer and tells the exporter to load the model', () => {
    const p = createProject();
    p.assets.a = { id: 'a', kind: 'video', name: 'v.mp4', duration: 5 * US, width: 640, height: 360, fps: 30, hasVideo: true };
    const c = makeClip('video', { assetId: 'a', duration: 2 * US });
    T.mainTrack(p).clips.push(c);
    expect(usesCutout(p)).toBe(false);
    c.cutout = { ...CUTOUT_DEFAULT };
    expect(usesCutout(p)).toBe(true);
    const layer = evaluate(p, US / 2).find((l) => l.clip?.id === c.id);
    expect(layer.cutout).toEqual(CUTOUT_DEFAULT);
    c.disabled = true;
    expect(usesCutout(p)).toBe(false);
  });

  it('applies the matte in the layer shader', () => {
    expect(LAYER_FS).toMatch(/uniform sampler2D u_matteTex/);
    expect(LAYER_FS).toMatch(/\* cut;/);
  });
});

describe('cutout panel', () => {
  let env;
  beforeEach(() => {
    HTMLCanvasElement.prototype.getContext = () => null;
    const p = createProject();
    p.assets.a = { id: 'a', kind: 'video', name: 'v.mp4', duration: 5 * US, width: 640, height: 360, fps: 30, hasVideo: true, hasAudio: false };
    const c = makeClip('video', { assetId: 'a', duration: 2 * US });
    T.mainTrack(p).clips.push(c);
    const store = new EditorStore(p);
    const ctx = { store };
    ctx.actions = createActions(ctx);
    const insp = createInspector(ctx);
    document.body.append(insp.el);
    store.select(c.id);
    env = { store, el: insp.el, id: c.id };
  });
  afterEach(() => env.el.remove());

  const tab = (name) => [...env.el.querySelectorAll('[role=tab]')].find((t) => t.textContent === name);
  const clip = () => T.findClip(env.store.project, env.id).clip;

  it('turns background removal on and off with undo, and remembers settings', async () => {
    tab('Cutout').click();
    const sw = env.el.querySelector('.video-tab [role=switch], .video-tab input[type=checkbox]');
    expect(sw).toBeTruthy();
    const slider = () => [...env.el.querySelectorAll('.field')].find((f) => f.querySelector('.field-label')?.textContent === 'Edge softness').querySelector('input[type=range]');
    expect(slider().disabled).toBe(false);
    expect(slider().closest('.chroma-params').classList.contains('is-off')).toBe(true);
    sw.click();
    expect(clip().cutout).toEqual(CUTOUT_DEFAULT);
    expect(slider().disabled).toBe(false);
    expect(slider().closest('.chroma-params').classList.contains('is-off')).toBe(false);
    const { ready } = await import('../src/media/segmenter.js');
    expect(ready).toHaveBeenCalled();
    expect(env.el.querySelector('.cutout-status').textContent).toMatch(/ready/);
    const s = slider();
    s.value = '70';
    s.dispatchEvent(new Event('input', { bubbles: true }));
    s.dispatchEvent(new Event('change', { bubbles: true }));
    expect(clip().cutout.feather).toBe(70);
    sw.click();
    expect(clip().cutout).toBeUndefined();
    sw.click();
    expect(clip().cutout.feather).toBe(70);
    env.store.undo();
    expect(clip().cutout).toBeUndefined();
  });

  it('auto-enables background removal when tweaking a slider while off', async () => {
    tab('Cutout').click();
    const s = [...env.el.querySelectorAll('.field')].find((f) => f.querySelector('.field-label')?.textContent === 'Edge softness').querySelector('input[type=range]');
    expect(clip().cutout).toBeUndefined();
    s.value = '55';
    s.dispatchEvent(new Event('input', { bubbles: true }));
    s.dispatchEvent(new Event('change', { bubbles: true }));
    expect(clip().cutout).toMatchObject({ feather: 55 });
    const sw = env.el.querySelector('.video-tab [role=switch]');
    expect(sw.getAttribute('aria-checked')).toBe('true');
  });

  it('disables brush refinement while its track is locked and restores it on unlock', () => {
    env.store.update('Enable cutout', p => { T.findClip(p, env.id).clip.cutout = { ...CUTOUT_DEFAULT }; });
    tab('Cutout').click();
    const refine = () => [...env.el.querySelectorAll('button')].find(b => b.textContent === 'Refine with brush...');
    expect(refine().disabled).toBe(false);
    env.store.update('Lock', p => { T.findClip(p, env.id).track.locked = true; });
    expect(refine().disabled).toBe(true);
    env.store.undo(); expect(refine().disabled).toBe(false);
  });

  it('offers Try again when background removal could not load', async () => {
    tab('Cutout').click();
    env.el.querySelector('.video-tab [role=switch], .video-tab input[type=checkbox]').click();
    const seg = await import('../src/media/segmenter.js');
    const again = () => [...env.el.querySelectorAll('button')].find((b) => b.textContent === 'Try again');
    expect(again().hidden).toBe(true);
    seg.failLoad();
    expect(env.el.querySelector('.cutout-status').textContent).toBe('nope');
    expect(again().hidden).toBe(false);
    seg.ready.mockClear();
    again().click();
    expect(seg.ready).toHaveBeenCalledWith({ retry: true });
    expect(env.el.querySelector('.cutout-status').textContent).toMatch(/ready/);
    expect(again().hidden).toBe(true);
  });

  it('shows and clears brush fixes', () => {
    env.store.update('x', (p) => {
      T.findClip(p, env.id).clip.cutout = { ...CUTOUT_DEFAULT, strokes: [{ keep: true, size: 0.1, pts: [[0.5, 0.5]] }, { keep: false, size: 0.1, pts: [[0.2, 0.2]] }] };
    });
    tab('Cutout').click();
    expect(env.el.querySelector('.cutout-fixes').textContent).toBe('2 fixes');
    const clear = [...env.el.querySelectorAll('button')].find((b) => b.textContent === 'Clear fixes');
    expect(clear.hidden).toBe(false);
    clear.click();
    expect(clip().cutout.strokes).toBeUndefined();
    expect(clip().cutout.feather).toBe(CUTOUT_DEFAULT.feather);
    expect(env.el.querySelector('.cutout-fixes').textContent).toBe('');
  });

  it('Remove background toggles the selected clips and opens the Cutout tab', () => {
    const ctx = { store: env.store };
    ctx.actions = createActions(ctx);
    ctx.inspector = { showVideoSub: vi.fn() };
    expect(ctx.actions.removeBackground()).toBe(true);
    expect(clip().cutout).toEqual(CUTOUT_DEFAULT);
    expect(ctx.inspector.showVideoSub).toHaveBeenCalledWith('cutout');
    ctx.actions.removeBackground();
    expect(clip().cutout).toBeUndefined();
    env.store.clearSelection();
    expect(ctx.actions.removeBackground()).toBe(false);
  });

  it('opens on the Cutout sub-tab when asked', () => {
    const ctx = { store: env.store };
    ctx.actions = createActions(ctx);
    const insp = createInspector(ctx);
    document.body.append(insp.el);
    insp.showVideoSub('cutout');
    const sel = [...insp.el.querySelectorAll('.video-tab .subtabs [role=tab]')].find((t) => t.getAttribute('aria-selected') === 'true');
    expect(sel.textContent).toBe('Cutout');
    insp.el.remove();
  });

  it('keeps keyboard focus after clearing the brush fixes', () => {
    const ctx = { store: env.store };
    ctx.actions = createActions(ctx);
    const insp = createInspector(ctx);
    document.body.append(insp.el);
    env.store.update('Fix', (p) => {
      T.findClip(p, env.store.selected.clip.id).clip.cutout = { ...CUTOUT_DEFAULT, strokes: [{ keep: true, size: 0.05, pts: [[0.5, 0.5]] }] };
    }, { structural: false });
    insp.showVideoSub('cutout');
    const clear = [...insp.el.querySelectorAll('button')].find((b) => b.textContent === 'Clear fixes');
    clear.focus();
    clear.click();
    expect(clip().cutout.strokes).toBeUndefined();
    expect(clear.hidden).toBe(true);
    expect(document.activeElement.textContent).toBe('Refine with brush...');
    insp.el.remove();
  });
});
