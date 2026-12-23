import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mockContext } from './canvas-mock.js';

function makeMockCanvas(w = 512, h = 512, fillRgba = [128, 128, 128, 255]) {
  const ctx = mockContext();
  ctx.save = () => {};
  ctx.restore = () => {};
  ctx.translate = () => {};
  ctx.scale = () => {};
  ctx.clearRect = () => {};
  ctx.drawImage = vi.fn();
  ctx.getImageData = vi.fn((_, __, gw, gh) => {
    const data = new Uint8ClampedArray(gw * gh * 4);
    for (let i = 0; i < data.length; i += 4) {
      data[i] = fillRgba[0];
      data[i + 1] = fillRgba[1];
      data[i + 2] = fillRgba[2];
      data[i + 3] = fillRgba[3];
    }
    return { data, width: gw, height: gh };
  });
  return {
    width: w,
    height: h,
    getContext: vi.fn(() => ctx),
    __ctx: ctx,
  };
}

function makeParseResult(size = 8, { skin = 200, lips = 100, mouth = 80, hair = 150, brows = 90, eyes = 120, neck = 110, faceUnion = 220, hasFace = true, hairLuma = 0.2 } = {}) {
  const len = size * size * 4;
  const masks = new Uint8Array(len);
  const features = new Uint8Array(len);
  for (let i = 0; i < len; i += 4) {
    masks[i] = skin;
    masks[i + 1] = lips;
    masks[i + 2] = mouth;
    masks[i + 3] = hair;
    features[i] = brows;
    features[i + 1] = eyes;
    features[i + 2] = neck;
    features[i + 3] = faceUnion;
  }
  return {
    width: size,
    height: size,
    masks,
    features,
    hasFace,
    faceCoverage: hasFace ? 0.35 : 0,
    hairCoverage: hair > 0 ? 0.2 : 0,
    hairLuma,
    faceBox: hasFace ? [0.25, 0.15, 0.75, 0.8] : null,
    backend: 'cpu',
    elapsedMs: 12,
  };
}

function stubDesktopFaceParse(faceParse) {
  window.sibcutDesktop = { isDesktop: true, faceParse };
}

function clearDesktopFaceParse() {
  if (typeof window !== 'undefined') delete window.sibcutDesktop;
}

const flush = async (n = 12) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

beforeEach(() => {
  vi.resetModules();
  clearDesktopFaceParse();
  vi.unstubAllGlobals();
});

afterEach(() => {
  clearDesktopFaceParse();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('face-parser availability & lifecycle', () => {
  it('returns unavailable cleanly on web / without sibcutDesktop.faceParse', async () => {
    const fp = await import('../src/media/face-parser.js');
    expect(fp.FACE_PARSE_SIZE).toBe(512);
    expect(fp.faceParseAvailable()).toBe(false);
    expect(fp.faceParseState()).toBe('unavailable');
    expect(await fp.faceParseReady()).toBe(false);
    const cache = fp.createFaceParseCache();
    expect(cache.get({ clip: { id: 'c1' }, sourceTime: 0 }, { key: 'v1', source: {}, width: 640, height: 360 })).toBeNull();
    cache.dispose();
  });

  it('transitions idle -> loading -> ready and emits state changes', async () => {
    const info = vi.fn().mockResolvedValue({ available: true, backend: 'cpu' });
    stubDesktopFaceParse({ info, run: vi.fn() });
    const fp = await import('../src/media/face-parser.js');
    const seen = [];
    const off = fp.onFaceParseChange((s) => seen.push(s));

    expect(fp.faceParseAvailable()).toBe(true);
    expect(fp.faceParseState()).toBe('idle');
    expect(await fp.faceParseReady()).toBe(true);
    expect(fp.faceParseState()).toBe('ready');
    expect(fp.faceParseError()).toBeNull();
    expect(seen).toEqual(['loading', 'ready']);
    off();
  });

  it('handles unavailable info and failed startup with retry recovery', async () => {
    const info = vi.fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ available: true, backend: 'dml' });
    stubDesktopFaceParse({ info, run: vi.fn() });
    const fp = await import('../src/media/face-parser.js');

    expect(await fp.faceParseReady()).toBe(false);
    expect(fp.faceParseState()).toBe('failed');
    expect(fp.faceParseError()).toBe('boom');
    expect(fp.faceParseAvailable()).toBe(false);

    // Without retry it stays failed.
    expect(await fp.faceParseReady()).toBe(false);
    expect(info).toHaveBeenCalledTimes(1);

    // With retry it recovers.
    expect(await fp.faceParseReady({ retry: true })).toBe(true);
    expect(fp.faceParseState()).toBe('ready');
    expect(fp.faceParseAvailable()).toBe(true);
  });
});

describe('FaceParseCache', () => {
  it('caches exact frame hits, deduplicates latest-wins, and fires frameReady', async () => {
    const pendingResolvers = [];
    const run = vi.fn(() => new Promise((resolve) => pendingResolvers.push(resolve)));
    const info = vi.fn().mockResolvedValue({ available: true, backend: 'cpu' });
    stubDesktopFaceParse({ info, run });
    const mockC = makeMockCanvas(512, 512);
    vi.doMock('../src/lib/canvas.js', () => ({ makeCanvas: (w, h) => makeMockCanvas(w, h) }));

    const fp = await import('../src/media/face-parser.js');
    expect(await fp.faceParseReady()).toBe(true);

    const frameReady = vi.fn();
    const off = fp.onFaceParseFrameReady(frameReady);
    const cache = fp.createFaceParseCache();

    const layer = { clip: { id: 'c1' }, sourceTime: 0, width: 1280, height: 720 };
    // First call kicks off frame 1.
    expect(cache.get(layer, { key: 'v1', source: mockC, width: 1280, height: 720, mediaTime: 0.0, dynamic: true })).toBeNull();
    await flush(4);
    expect(run).toHaveBeenCalledTimes(1);

    // While frame 1 is in-flight, user scrubs through frame 2 and frame 3 -> only frame 3 should run next (latest wins).
    cache.get({ ...layer, sourceTime: 33333 }, { key: 'v1', source: mockC, width: 1280, height: 720, mediaTime: 0.0333, dynamic: true });
    cache.get({ ...layer, sourceTime: 66666 }, { key: 'v1', source: mockC, width: 1280, height: 720, mediaTime: 0.0666, dynamic: true });
    expect(run).toHaveBeenCalledTimes(1);

    // Complete frame 1 (stale compared to pendingKey frame 3) -> pump starts frame 3 immediately.
    pendingResolvers[0](makeParseResult(8, { skin: 100 }));
    await flush(8);
    expect(run).toHaveBeenCalledTimes(2);
    expect(frameReady).toHaveBeenCalledTimes(0);

    // Complete frame 3 -> cache populates and emits frameReady.
    pendingResolvers[1](makeParseResult(8, { skin: 210 }));
    await flush(8);
    expect(frameReady).toHaveBeenCalledTimes(1);

    const hit = cache.get({ ...layer, sourceTime: 66666 }, { key: 'v1', source: mockC, width: 1280, height: 720, mediaTime: 0.0666, dynamic: true });
    expect(hit).toBeTruthy();
    expect(hit.masks[0]).toBe(210);
    // Exact cache hit (e.g. slider drag) never calls run again.
    expect(run).toHaveBeenCalledTimes(2);

    off();
    cache.dispose();
  });

  it('smooths consecutive forward frames with EMA and resets on backward scrub or shot cut', async () => {
    let nextLuma = [100, 100, 100, 255];
    vi.doMock('../src/lib/canvas.js', () => ({
      makeCanvas: (w, h) => makeMockCanvas(w, h, nextLuma),
    }));
    const run = vi.fn()
      .mockResolvedValueOnce(makeParseResult(4, { skin: 100, hairLuma: 0.2 }))
      .mockResolvedValueOnce(makeParseResult(4, { skin: 200, hairLuma: 0.4 }))
      .mockResolvedValueOnce(makeParseResult(4, { skin: 50, hairLuma: 0.8 }))
      .mockResolvedValueOnce(makeParseResult(4, { skin: 240, hairLuma: 0.1 }));
    stubDesktopFaceParse({ info: vi.fn().mockResolvedValue({ available: true, backend: 'cpu' }), run });

    const fp = await import('../src/media/face-parser.js');
    await fp.faceParseReady();
    const cache = fp.createFaceParseCache();
    const layer = { clip: { id: 'c1' }, sourceTime: 0, width: 640, height: 360 };
    const src = {};

    // Frame 0 (t=0.0) -> skin 100
    cache.get(layer, { key: 'v1', source: src, width: 640, height: 360, mediaTime: 0.0, dynamic: true });
    await flush();
    expect(cache.peek('c1').masks[0]).toBe(100);

    // Consecutive forward frame (t=0.04, same luma) -> EMA: 100*0.35 + 200*0.65 = 165
    cache.get({ ...layer, sourceTime: 40000 }, { key: 'v1', source: src, width: 640, height: 360, mediaTime: 0.04, dynamic: true });
    await flush();
    expect(cache.peek('c1').masks[0]).toBe(165);
    expect(cache.peek('c1').hairLuma).toBeCloseTo(0.2 * 0.35 + 0.4 * 0.65, 5);

    // Backward scrub (t=0.01) -> resets (no EMA blending with future frame)
    cache.get({ ...layer, sourceTime: 10000 }, { key: 'v1', source: src, width: 640, height: 360, mediaTime: 0.01, dynamic: true });
    await flush();
    expect(cache.peek('c1').masks[0]).toBe(50);

    // Shot cut (huge brightness jump from 100 -> 250) -> resets cleanly
    nextLuma[0] = 250; nextLuma[1] = 250; nextLuma[2] = 250;
    cache.get({ ...layer, sourceTime: 50000 }, { key: 'v1', source: src, width: 640, height: 360, mediaTime: 0.05, dynamic: true });
    await flush();
    expect(cache.peek('c1').masks[0]).toBe(240);

    cache.dispose();
  });

  it('evicts oldest entries beyond MAX_ENTRIES (16)', async () => {
    vi.doMock('../src/lib/canvas.js', () => ({ makeCanvas: (w, h) => makeMockCanvas(w, h) }));
    const run = vi.fn(() => Promise.resolve(makeParseResult(2)));
    stubDesktopFaceParse({ info: vi.fn().mockResolvedValue({ available: true, backend: 'cpu' }), run });

    const fp = await import('../src/media/face-parser.js');
    await fp.faceParseReady();
    const cache = fp.createFaceParseCache();

    for (let i = 0; i < 20; i++) {
      cache.get({ clip: { id: `c${i}` }, sourceTime: 0, width: 640, height: 360 }, { key: `v${i}`, source: {}, width: 640, height: 360 });
      await flush(6);
    }
    expect(cache.entries.size).toBe(16);
    expect(cache.peek('c0')).toBeNull();
    expect(cache.peek('c19')).toBeTruthy();
    cache.dispose();
  });
});

describe('semantic retouch desktop decoupling & shader integration', () => {
  it('decouples skin retouch from RVM person matte on desktop while keeping web fallback', async () => {
    const cutoutWeb = await import('../src/engine/cutout.js');
    expect(cutoutWeb.clipNeedsPersonMatte({ retouch: { smooth: 50, brighten: 94 } })).toBe(true);
    expect(cutoutWeb.clipNeedsPersonMatte({ cutout: { feather: 12 } })).toBe(true);

    vi.resetModules();
    stubDesktopFaceParse({ info: vi.fn().mockResolvedValue({ available: true, backend: 'cpu' }), run: vi.fn() });
    const cutoutDesk = await import('../src/engine/cutout.js');
    // Skin retouch alone no longer stalls on RVM cutout baking on desktop!
    expect(cutoutDesk.clipNeedsPersonMatte({ retouch: { smooth: 50, brighten: 94 } })).toBe(false);
    // Cutout, colorTarget, and body effects still use RVM.
    expect(cutoutDesk.clipNeedsPersonMatte({ cutout: { feather: 12 } })).toBe(true);
    expect(cutoutDesk.clipNeedsPersonMatte({ colorTarget: 'person' })).toBe(true);
    expect(cutoutDesk.clipNeedsPersonMatte({ effects: [{ id: 'body-outline' }] })).toBe(true);
  });

  it('binds BiSeNet masks on units 14 & 15, sets u_retouchOn without RVM, and reports parseHasFace honestly', async () => {
    vi.doMock('../src/lib/canvas.js', () => ({ makeCanvas: (w, h) => makeMockCanvas(w, h) }));
    const run = vi.fn().mockResolvedValue(makeParseResult(4, { hasFace: true, hair: 180 }));
    stubDesktopFaceParse({ info: vi.fn().mockResolvedValue({ available: true, backend: 'cpu' }), run });

    const fp = await import('../src/media/face-parser.js');
    await fp.faceParseReady();
    const fr = await import('../src/engine/face-render.js');
    const cutout = await import('../src/engine/cutout.js');
    const { CacheRegistry } = await import('../src/engine/compositor.js');

    const uniforms = {};
    const comp = {
      frame: 1,
      textures: new Map(),
      caches: new CacheRegistry(),
      _bound2d: new Array(16).fill(undefined),
      _activeUnit: 0,
      _rawUpload(fn) { fn(); },
      _seti(_, k, v) { uniforms[k] = v; },
      _set(_, k, ...vals) { uniforms[k] = vals.length === 1 ? vals[0] : vals; },
      gl: {
        TEXTURE0: 0, TEXTURE_2D: 1, TEXTURE_MIN_FILTER: 2, TEXTURE_MAG_FILTER: 3,
        TEXTURE_WRAP_S: 4, TEXTURE_WRAP_T: 5, CLAMP_TO_EDGE: 6, LINEAR: 7,
        RGBA: 8, UNSIGNED_BYTE: 9, R8: 10, RED: 11,
        activeTexture() {}, createTexture: () => ({ id: Math.random() }),
        bindTexture() {}, texParameteri() {}, texImage2D() {}, texSubImage2D() {},
        uniform4fv() {},
      },
    };
    const p = { u: new Map() };
    const layer = {
      kind: 'media',
      clip: { id: 'desk-1' },
      sourceTime: 0,
      width: 1280,
      height: 720,
      retouch: { smooth: 50, brighten: 94, eyeWhiten: 40, lips: 30, teeth: 20 },
    };
    const info = { key: 'v:1', source: {}, width: 1280, height: 720, mediaTime: 0, dynamic: true };

    const readyCb = vi.fn();
    const offReady = fr.onFaceModelsReady(readyCb);

    // First draw: triggers async BiSeNet parse, keeps u_retouchOn=1, u_matteOn=0, u_parseAvail=1, u_parseOn=0 (no wall blowout!)
    cutout.bindLayerMatte(comp, p, layer, info);
    expect(uniforms.u_retouchOn).toBe(1);
    expect(uniforms.u_matteOn).toBe(0);
    expect(uniforms.u_parseAvail).toBe(1);
    expect(uniforms.u_parseOn).toBe(0);
    expect(uniforms.u_parseMask).toBe(fr.FACE_PARSE_UNIT);
    expect(uniforms.u_parseFeat).toBe(fr.FACE_FEAT_UNIT);

    await flush(12);
    expect(readyCb).toHaveBeenCalledTimes(1);

    // Second draw: BiSeNet mask is cached -> u_parseOn=1, fixOn=1, eyeFxOn=1, parseHasFace=true!
    cutout.bindLayerMatte(comp, p, layer, info);
    expect(uniforms.u_parseOn).toBe(1);
    expect(uniforms.u_faceFixOn).toBe(1);
    expect(uniforms.u_eyeFxOn).toBe(1);
    const det = fr.getRetouchDetection('desk-1');
    expect(det).toMatchObject({ parseHasFace: true, parseState: 'ready', faceModelState: 'loading' });

    offReady();
    comp.caches.dispose();
  });

  it('declares semantic BiSeNet uniforms and mask paths in LAYER_FS', async () => {
    const { LAYER_FS } = await import('../src/engine/shaders.js');
    for (const u of [
      'u_parseOn', 'u_parseAvail', 'u_parseMask', 'u_parseFeat',
      'u_faceMaskOn', 'u_makeupMaskOn', 'u_hairMaskOn',
    ]) {
      expect(LAYER_FS).toMatch(new RegExp(`\\buniform\\s+(?:int|sampler2D)\\s+${u}\\b`));
    }
    expect(LAYER_FS).toMatch(/parseSkinW\(uv\)/);
    expect(LAYER_FS).toMatch(/u_parseAvail\s*==\s*1/);
    expect(LAYER_FS).toMatch(/smoothstep\(0\.22,\s*0\.68,\s*pm\.b\)/); // teeth
    expect(LAYER_FS).toMatch(/smoothstep\(0\.18,\s*0\.65,\s*pm\.g\)/); // lips
    expect(LAYER_FS).toMatch(/smoothstep\(0\.15,\s*0\.62,\s*pf\.r\)/); // brows
    expect(LAYER_FS).toMatch(/parseHairAt\(/); // hair
    expect(LAYER_FS).toMatch(/\buniform\s+vec4\s+u_parseRect\b/);
    expect(LAYER_FS).toMatch(/inParseRect\(/);
  });

  it('runs two-stage YuNet detect -> square 512x512 ROI parse and exposes parseRect + detectedBoxes', async () => {
    const drawCalls = [];
    vi.doMock('../src/lib/canvas.js', () => ({
      makeCanvas: (w, h) => {
        const c = makeMockCanvas(w, h);
        c.__ctx.drawImage = vi.fn((...args) => drawCalls.push({ w: c.width, h: c.height, args }));
        return c;
      },
    }));
    const detect = vi.fn().mockResolvedValue({
      faces: [
        { box: [0.4, 0.3, 0.2, 0.14], score: 0.93, kps: [] },
        { box: [0.1, 0.1, 0.05, 0.04], score: 0.72, kps: [] },
      ],
      elapsedMs: 5.6,
    });
    const run = vi.fn().mockResolvedValue(makeParseResult(8, { hasFace: true }));
    stubDesktopFaceParse({ info: vi.fn().mockResolvedValue({ available: true, backend: 'cpu' }), detect, run });

    const fp = await import('../src/media/face-parser.js');
    await fp.faceParseReady();
    // Square ROI on a 1080x1920 vertical frame: max(216, 268.8)*2.1 = 564
    const roi = fp.computeSquareRoi([0.4, 0.3, 0.2, 0.14], 1080, 1920);
    expect(roi[2]).toBe(roi[3]);
    expect(roi[2]).toBe(564);
    expect(roi[0]).toBeGreaterThanOrEqual(0);
    expect(roi[1]).toBeGreaterThanOrEqual(0);
    expect(roi[0] + roi[2]).toBeLessThanOrEqual(1080);
    expect(roi[1] + roi[3]).toBeLessThanOrEqual(1920);

    const cache = fp.createFaceParseCache();
    const layer = { clip: { id: 'vert-1' }, sourceTime: 0, width: 1080, height: 1920 };
    const src = { width: 1080, height: 1920 };
    cache.get(layer, { key: 'v1', source: src, width: 1080, height: 1920, mediaTime: 0, dynamic: true });
    await flush(16);

    // Aspect-preserved detect input: 360x640 (no squish!)
    expect(detect).toHaveBeenCalledTimes(1);
    expect(detect.mock.calls[0][0].width).toBe(360);
    expect(detect.mock.calls[0][0].height).toBe(640);

    // Cropped 512x512 ROI sent to BiSeNet with roi: [0,0,1,1]
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][0]).toMatchObject({ width: 512, height: 512, size: 512, roi: [0, 0, 1, 1] });
    const entry = cache.peek('vert-1');
    expect(entry.parseRect).toEqual(roi);
    expect(entry.detectedBoxes).toHaveLength(2);
    expect(entry.detectedBoxes[0].score).toBeCloseTo(0.93, 2);
    expect(fp.getDetectedFaceBoxes('vert-1')).toHaveLength(2);

    // Verify drawImage cropped using source-pixel ROI rect
    const roiDraw = drawCalls.find((d) => d.w === 512 && d.h === 512 && d.args.length === 9);
    expect(roiDraw).toBeTruthy();
    expect(roiDraw.args.slice(1, 5)).toEqual(roi);

    cache.dispose();
    expect(fp.getDetectedFaceBoxes('vert-1')).toEqual([]);
  });

  it('binds u_parseRect, u_srcSize, and ROI-scaled u_spotR when BiSeNet is active', async () => {
    vi.doMock('../src/lib/canvas.js', () => ({ makeCanvas: (w, h) => makeMockCanvas(w, h) }));
    const detect = vi.fn().mockResolvedValue({
      faces: [{ box: [0.4, 0.3, 0.2, 0.14], score: 0.94, kps: [] }],
      elapsedMs: 5,
    });
    const run = vi.fn().mockResolvedValue({
      ...makeParseResult(4, { hasFace: true }),
      faceBox: [0.25, 0.2, 0.75, 0.8],
    });
    stubDesktopFaceParse({ info: vi.fn().mockResolvedValue({ available: true, backend: 'cpu' }), detect, run });

    const fp = await import('../src/media/face-parser.js');
    await fp.faceParseReady();
    const fr = await import('../src/engine/face-render.js');
    const { CacheRegistry } = await import('../src/engine/compositor.js');

    const uniforms = {};
    const comp = {
      frame: 1,
      textures: new Map(),
      caches: new CacheRegistry(),
      _bound2d: new Array(16).fill(undefined),
      _activeUnit: 0,
      _rawUpload(fn) { fn(); },
      _seti(_, k, v) { uniforms[k] = v; },
      _set(_, k, ...vals) { uniforms[k] = vals.length === 1 ? vals[0] : vals; },
      gl: {
        TEXTURE0: 0, TEXTURE_2D: 1, TEXTURE_MIN_FILTER: 2, TEXTURE_MAG_FILTER: 3,
        TEXTURE_WRAP_S: 4, TEXTURE_WRAP_T: 5, CLAMP_TO_EDGE: 6, LINEAR: 7,
        RGBA: 8, UNSIGNED_BYTE: 9, R8: 10, RED: 11,
        activeTexture() {}, createTexture: () => ({ id: Math.random() }),
        bindTexture() {}, texParameteri() {}, texImage2D() {}, texSubImage2D() {},
        uniform4fv() {},
      },
    };
    const p = { u: new Map() };
    const layer = {
      kind: 'media',
      clip: { id: 'roi-bind' },
      sourceTime: 0,
      width: 1080,
      height: 1920,
      retouch: { smooth: 40, brighten: 50 },
    };
    const info = { key: 'v:1', source: { width: 1080, height: 1920 }, width: 1080, height: 1920, mediaTime: 0, dynamic: true };

    fr.bindFaceLayer(comp, p, layer, info);
    await flush(16);
    fr.bindFaceLayer(comp, p, layer, info);

    expect(uniforms.u_parseOn).toBe(1);
    expect(uniforms.u_srcSize).toEqual([1080, 1920]);
    expect(uniforms.u_parseRect).toEqual(fp.computeSquareRoi([0.4, 0.3, 0.2, 0.14], 1080, 1920));
    expect(uniforms.u_spotR).toBeCloseTo(0.5 * 564 * 0.02, 2);

    comp.caches.dispose();
  });

  it('resets EMA when parseRect shifts and falls back to res.roi when detect returns 0 faces', async () => {
    vi.doMock('../src/lib/canvas.js', () => ({ makeCanvas: (w, h) => makeMockCanvas(w, h) }));
    const detect = vi.fn()
      .mockResolvedValueOnce({ faces: [{ box: [0.1, 0.1, 0.2, 0.2], score: 0.9 }], elapsedMs: 4 })
      .mockResolvedValueOnce({ faces: [], elapsedMs: 4 });
    const run = vi.fn()
      .mockResolvedValueOnce(makeParseResult(4, { skin: 100 }))
      .mockResolvedValueOnce({ ...makeParseResult(4, { skin: 220 }), roi: [0.2, 0.25, 0.7, 0.75] });
    stubDesktopFaceParse({ info: vi.fn().mockResolvedValue({ available: true, backend: 'cpu' }), detect, run });

    const fp = await import('../src/media/face-parser.js');
    await fp.faceParseReady();
    const cache = fp.createFaceParseCache();
    const layer = { clip: { id: 'shift-1' }, sourceTime: 0, width: 1000, height: 1000 };
    const src = { width: 1000, height: 1000 };

    cache.get(layer, { key: 'v1', source: src, width: 1000, height: 1000, mediaTime: 0.0, dynamic: true });
    await flush(16);
    expect(cache.peek('shift-1').masks[0]).toBe(100);

    cache.get({ ...layer, sourceTime: 33333 }, { key: 'v1', source: src, width: 1000, height: 1000, mediaTime: 0.0333, dynamic: true });
    await flush(16);
    // Different parseRect -> no EMA ghosting (exact 220, not blended with 100)
    expect(cache.peek('shift-1').masks[0]).toBe(220);
    const pr = cache.peek('shift-1').parseRect;
    expect(pr[0]).toBeCloseTo(200, 5);
    expect(pr[1]).toBeCloseTo(250, 5);
    expect(pr[2]).toBeCloseTo(500, 5);
    expect(pr[3]).toBeCloseTo(500, 5);

    cache.dispose();
  });
});
