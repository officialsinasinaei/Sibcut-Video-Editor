import { describe, it, expect, vi, afterEach } from 'vitest';
import { Compositor, CacheRegistry } from '../src/engine/compositor.js';
import { drawLayerWithExtras, bindLayerMask, MASK_UNIT } from '../src/engine/layer-extras.js';
import { drawLayerWithEffects } from '../src/engine/fx-render.js';
import { PoseCache, isPoseShotCut, bindBodyLayer, getBodyDetection, onBodyDetection } from '../src/engine/body-render.js';
import { processSource } from '../src/engine/source-fx.js';
import { styleSignature, rasterizeText, TextCache } from '../src/engine/text.js';
import { MediaService, isBlackFrame } from '../src/media/media-service.js';
import { DEFAULT_TEXT_STYLE, makeClip } from '../src/model/project.js';
import { mockContext } from './canvas-mock.js';
import { s } from './helpers.js';

function createTrackedGl() {
  const counts = {};
  const calls = [];
  const bump = (k, ...args) => {
    counts[k] = (counts[k] || 0) + 1;
    calls.push([k, ...args]);
  };
  let nextId = 1;
  const gl = {
    TEXTURE0: 0x84c0,
    TEXTURE_2D: 0x0de1,
    TEXTURE_3D: 0x806f,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    TEXTURE_WRAP_R: 0x8072,
    LINEAR: 0x2601,
    CLAMP_TO_EDGE: 0x812f,
    RGBA: 0x1908,
    RGBA8: 0x8058,
    RGBA16F: 0x881a,
    UNSIGNED_BYTE: 0x1401,
    FLOAT: 0x1406,
    BLEND: 0x0be2,
    DEPTH_TEST: 0x0b71,
    ONE: 1,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    FRAMEBUFFER: 0x8d40,
    COLOR_ATTACHMENT0: 0x8ce0,
    COLOR_BUFFER_BIT: 0x4000,
    ARRAY_BUFFER: 0x8892,
    STATIC_DRAW: 0x88e4,
    TRIANGLE_STRIP: 0x0005,
    UNPACK_FLIP_Y_WEBGL: 0x9240,
    UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
    UNPACK_COLORSPACE_CONVERSION_WEBGL: 0x9243,
    UNPACK_ALIGNMENT: 0x0cf5,
    BROWSER_DEFAULT_WEBGL: 0x9244,
    createBuffer: () => ({ id: nextId++ }),
    bindBuffer: (...a) => bump('bindBuffer', ...a),
    bufferData: (...a) => bump('bufferData', ...a),
    createVertexArray: () => ({ id: nextId++ }),
    bindVertexArray: (...a) => bump('bindVertexArray', ...a),
    enableVertexAttribArray: (...a) => bump('enableVertexAttribArray', ...a),
    vertexAttribPointer: (...a) => bump('vertexAttribPointer', ...a),
    createTexture: () => { bump('createTexture'); return { id: nextId++ }; },
    deleteTexture: (...a) => bump('deleteTexture', ...a),
    createFramebuffer: () => { bump('createFramebuffer'); return { id: nextId++ }; },
    deleteFramebuffer: (...a) => bump('deleteFramebuffer', ...a),
    bindFramebuffer: (...a) => bump('bindFramebuffer', ...a),
    framebufferTexture2D: (...a) => bump('framebufferTexture2D', ...a),
    texStorage2D: (...a) => bump('texStorage2D', ...a),
    texImage2D: (...a) => bump('texImage2D', ...a),
    texSubImage2D: (...a) => bump('texSubImage2D', ...a),
    texImage3D: (...a) => bump('texImage3D', ...a),
    texParameteri: (...a) => bump('texParameteri', ...a),
    activeTexture: (...a) => bump('activeTexture', ...a),
    bindTexture: (...a) => bump('bindTexture', ...a),
    pixelStorei: (...a) => bump('pixelStorei', ...a),
    enable: (...a) => bump('enable', ...a),
    disable: (...a) => bump('disable', ...a),
    blendFunc: (...a) => bump('blendFunc', ...a),
    clearColor: (...a) => bump('clearColor', ...a),
    clear: (...a) => bump('clear', ...a),
    viewport: (...a) => bump('viewport', ...a),
    useProgram: (...a) => bump('useProgram', ...a),
    drawArrays: (...a) => bump('drawArrays', ...a),
    uniform1f: () => {},
    uniform1i: () => {},
    uniform2f: () => {},
    uniform2fv: () => {},
    uniform3f: () => {},
    uniform3fv: () => {},
    uniform4f: () => {},
    uniform4fv: () => {},
    uniformMatrix3fv: () => {},
    getParameter: vi.fn(() => 0x84c0),
    isEnabled: vi.fn(() => false),
    getExtension: () => null,
    deleteProgram: () => {},
  };
  return { gl, counts, calls };
}

function createComp(gl, resolve = () => null) {
  const c = Object.assign(Object.create(Compositor.prototype), {
    gl,
    width: 1280,
    height: 720,
    projW: 1280,
    projH: 720,
    programs: new Map(),
    textures: new Map(),
    caches: new CacheRegistry(),
    curveTextures: new Map(),
    lutTextures: new Map(),
    frame: 0,
    lost: false,
    resolve,
    vao: { id: 99 },
    _activeProg: null,
    _boundFb: undefined,
    _vpW: -1,
    _vpH: -1,
    _activeUnit: 0,
    _bound2d: new Array(16).fill(undefined),
    _boundLut: null,
    _blendEnabled: null,
    _blendFunc: null,
    _flipY: true,
    _unpackAlign: 4,
    _program: () => ({ prog: { id: 1 }, u: new Map() }),
  });
  return c;
}

const flush = async () => { for (let i = 0; i < 16; i++) await Promise.resolve(); };

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Compositor GL state cache & single-slot _bound2d', () => {
  it('avoids sync getParameter/isEnabled calls across render, layer-extras, and source-fx', () => {
    const { gl, counts } = createTrackedGl();
    const src = { displayWidth: 1920, displayHeight: 1080 };
    const comp = createComp(gl, () => ({ key: 'v:1', source: src, dynamic: true }));

    // Prime blend and active unit state via render()
    comp.render([], { settings: { background: { type: 'color', color: '#000000' } }, time: 0 });
    expect(gl.getParameter).not.toHaveBeenCalled();
    expect(gl.isEnabled).not.toHaveBeenCalled();

    // drawLayerWithExtras reads comp._blendEnabled instead of gl.isEnabled(gl.BLEND)
    comp._setBlend(true);
    const layer = {
      kind: 'media',
      clip: { id: 'c1', type: 'video' },
      x: 0, y: 0, scale: 1, sx: 1, sy: 1, skew: 0, rotation: 0, opacity: 1, blur: 0,
      width: 1920, height: 1080,
      crop: { l: 0, t: 0, r: 0, b: 0 },
      extras: { canvas: { type: 'color', color: '#112233' } },
    };
    drawLayerWithExtras(comp, layer, 0);
    expect(gl.isEnabled).not.toHaveBeenCalled();
    expect(gl.getParameter).not.toHaveBeenCalled();

    // processSource reads comp._activeUnit and comp._blendEnabled without sync stalls
    const entry = { tex: { id: 42 }, w: 640, h: 360, version: 1, ok: true };
    comp._activeUnit = 2;
    processSource(comp, {
      ...layer,
      enhance: { strength: 0.5 },
    }, { key: 'v:1', source: src, width: 640, height: 360, version: 1 }, entry, 0);
    expect(gl.getParameter).not.toHaveBeenCalled();
    expect(gl.isEnabled).not.toHaveBeenCalled();
    expect(comp._activeUnit).toBe(2);

    // Redundant state sets are skipped
    const enableBefore = counts.enable || 0;
    const disableBefore = counts.disable || 0;
    comp._setBlend(true);
    comp._setBlend(true);
    comp._setBlend(false);
    comp._setBlend(false);
    expect((counts.enable || 0) - enableBefore).toBeLessThanOrEqual(1);
    expect((counts.disable || 0) - disableBefore).toBe(1);

    const activeBefore = counts.activeTexture || 0;
    comp._setActiveUnit(2);
    comp._setActiveUnit(2);
    comp._setActiveUnit(3);
    comp._setActiveUnit(3);
    expect((counts.activeTexture || 0) - activeBefore).toBe(1);

    comp._setPixelStore(true, 4);
    const psBefore = counts.pixelStorei || 0;
    comp._setPixelStore(true, 4);
    expect((counts.pixelStorei || 0) - psBefore).toBe(0);
    comp._setPixelStore(false, 1);
    comp._setPixelStore(false, 1);
    expect((counts.pixelStorei || 0) - psBefore).toBe(2);
  });

  it('updates only the active unit slot in _bound2d on upload, _target, and matte upload', () => {
    const { gl, counts } = createTrackedGl();
    const comp = createComp(gl);
    const sentinel = { id: 777 };
    comp._bound2d[1] = sentinel;
    comp._bound2d[5] = sentinel;
    comp._bound2d[6] = sentinel;
    comp._activeUnit = 0;

    // Upload on unit 0 preserves units 1, 5, 6
    const e1 = comp._texture({ key: 'k0', source: { width: 10, height: 10 }, width: 10, height: 10, version: 1 });
    expect(comp._bound2d[0]).toBe(e1.tex);
    expect(comp._bound2d[1]).toBe(sentinel);
    expect(comp._bound2d[5]).toBe(sentinel);
    expect(comp._bound2d[6]).toBe(sentinel);

    // _target updates only the active unit slot
    comp._activeUnit = 2;
    const t = comp._target('testTarget');
    expect(comp._bound2d[2]).toBe(t.tex);
    expect(comp._bound2d[0]).toBe(e1.tex);
    expect(comp._bound2d[1]).toBe(sentinel);
    expect(comp._bound2d[5]).toBe(sentinel);

    // matte: upload updates only unit 7 without calling activeTexture
    const activeBefore = counts.activeTexture || 0;
    const matte = comp._texture({ key: 'matte:clip1', source: { width: 8, height: 8 }, width: 8, height: 8, version: 1 });
    expect(comp._bound2d[7]).toBe(matte.tex);
    expect(comp._bound2d[0]).toBe(e1.tex);
    expect(comp._bound2d[1]).toBe(sentinel);
    expect(comp._bound2d[2]).toBe(t.tex);
    expect(counts.activeTexture || 0).toBe(activeBefore);
  });

  it('uses VideoFrame displayWidth/displayHeight directly for zero-copy upload', () => {
    const { gl, calls } = createTrackedGl();
    const comp = createComp(gl);
    const vf1 = { displayWidth: 3840, displayHeight: 2160, codedWidth: 3840, codedHeight: 2176 };
    const vf2 = { displayWidth: 3840, displayHeight: 2160, codedWidth: 3840, codedHeight: 2176 };
    const vf3 = { displayWidth: 1920, displayHeight: 1080, codedWidth: 1920, codedHeight: 1088 };

    comp.frame = 1;
    const e1 = comp._texture({ key: 'vf:clip', source: vf1, dynamic: true });
    expect(e1.w).toBe(3840);
    expect(e1.h).toBe(2160);
    expect(e1.srcW).toBe(3840);
    expect(e1.srcH).toBe(2160);
    const firstUpload = calls.find((c) => c[0] === 'texImage2D');
    expect(firstUpload[6]).toBe(vf1);

    // Same display dimensions -> texSubImage2D directly with vf2 (zero-copy)
    comp.frame = 2;
    comp._texture({ key: 'vf:clip', source: vf2, dynamic: true });
    const subUpload = calls.find((c) => c[0] === 'texSubImage2D');
    expect(subUpload[7]).toBe(vf2);

    // Changed display dimensions -> texImage2D with vf3
    comp.frame = 3;
    const e3 = comp._texture({ key: 'vf:clip', source: vf3, dynamic: true });
    expect(e3.w).toBe(1920);
    expect(e3.h).toBe(1080);
    const allTexImage = calls.filter((c) => c[0] === 'texImage2D');
    expect(allTexImage).toHaveLength(2);
    expect(allTexImage[1][6]).toBe(vf3);
  });

  it('bindLayerMask uses tracked active unit and updates only MASK_UNIT', () => {
    const { gl } = createTrackedGl();
    const comp = createComp(gl);
    const sentinel = { id: 555 };
    comp._bound2d[1] = sentinel;
    comp._activeUnit = 0;
    comp._maskRaster = {
      get: () => ({ canvas: { width: 100, height: 100 }, width: 100, height: 100, key: 'm1' }),
    };
    const p = { prog: {}, u: new Map(), ivals: new Map(), vals: new Map() };
    bindLayerMask(comp, p, {
      kind: 'media',
      clip: { id: 'c1' },
      masks: [{ type: 'rect' }],
      width: 100,
      height: 100,
    }, { w: 100, h: 100 });
    expect(comp._activeUnit).toBe(0);
    expect(comp._bound2d[MASK_UNIT]).toBeDefined();
    expect(comp._bound2d[1]).toBe(sentinel);
  });

  it('evicts least-recently-used curveTextures in O(1) without sorting', () => {
    const { gl, counts } = createTrackedGl();
    const comp = createComp(gl);
    const curves = { rgb: [[0, 0], [1, 1]], r: [[0, 0], [1, 1]], g: [[0, 0], [1, 1]], b: [[0, 0], [1, 1]] };

    for (let i = 0; i < 32; i++) {
      comp.frame = i + 1;
      comp._curvesTexture({ curvesKey: `k${i}`, curves });
    }
    // Touch k0 so k1 becomes the oldest LRU entry
    comp.frame = 33;
    comp._curvesTexture({ curvesKey: 'k0', curves });

    // Inserting k32 must evict k1, not k0
    comp.frame = 34;
    comp._curvesTexture({ curvesKey: 'k32', curves });
    expect(comp.curveTextures.size).toBe(32);
    expect(comp.curveTextures.has('k0')).toBe(true);
    expect(comp.curveTextures.has('k1')).toBe(false);
    expect(comp.curveTextures.has('k32')).toBe(true);
    expect(counts.deleteTexture).toBe(1);
  });
});

describe('Text signature memoization & canvas reuse', () => {
  it('memoizes styleSignature without calling JSON.stringify and invalidates on mutation', () => {
    const spy = vi.spyOn(JSON, 'stringify');
    const style = { ...DEFAULT_TEXT_STYLE, size: 64, color: '#ffffff' };

    const s1 = styleSignature(style);
    const s2 = styleSignature(style);
    expect(s2).toBe(s1);
    expect(spy).not.toHaveBeenCalled();

    // Mutate existing property in place -> signature changes
    style.color = '#ff0000';
    const s3 = styleSignature(style);
    expect(s3).not.toBe(s1);
    expect(spy).not.toHaveBeenCalled();

    // Add property -> signature changes
    style.extraProp = 123;
    const s4 = styleSignature(style);
    expect(s4).not.toBe(s3);

    // Delete property -> signature returns to s3
    delete style.extraProp;
    expect(styleSignature(style)).toBe(s3);
    expect(spy).not.toHaveBeenCalled();
  });

  it('skips JSON.stringify in TextCache.get and reuses canvas on animated redraws and gradient fill', () => {
    const created = [];
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tag) => {
      const el = origCreateElement(tag);
      if (tag === 'canvas') {
        const ctx = mockContext();
        el.getContext = () => ctx;
        created.push(el);
      }
      return el;
    });

    const spy = vi.spyOn(JSON, 'stringify');
    const clip = makeClip('text', { start: 0, duration: s(4), text: 'Hello' });
    clip.style = { ...clip.style, fillType: 'linear', grad1: '#ff0000', grad2: '#0000ff' };
    const cache = new TextCache();
    const layer = {
      clip,
      scale: 1,
      reveal: 1,
      textAnim: [{ id: 'pop', phase: 'in', p: 0.2 }],
      textColor: null,
    };

    const r1 = cache.get(layer, 1);
    const afterFirst = created.length;
    // Animate to next frame (same raster dimensions)
    const r2 = cache.get({ ...layer, textAnim: [{ id: 'pop', phase: 'in', p: 0.5 }] }, 1);
    expect(r2.source).toBe(r1.source);
    expect(r2.version).toBeGreaterThan(r1.version);
    // Neither the main text canvas nor the gradient scratch canvas reallocated
    expect(created.length).toBe(afterFirst);
    expect(spy).not.toHaveBeenCalled();

    // Direct rasterizeText reuse check: same size reuses, different size reallocates
    const direct1 = rasterizeText(clip, 1, 1, false, { anim: layer.textAnim }, r1.source);
    expect(direct1.canvas).toBe(r1.source);
    const direct2 = rasterizeText(clip, 1, 2, false, { anim: layer.textAnim }, r1.source);
    expect(direct2.canvas).not.toBe(r1.source);
  });
});

describe('MediaService FFmpeg thumbnail fallback', () => {
  function stubWorkers() {
    const made = [];
    vi.stubGlobal('Worker', class {
      constructor() { made.push(this); }
      postMessage = vi.fn();
      terminate = vi.fn();
    });
    return made;
  }

  it('falls back to getDesktopThumbnail when WebCodecs cannot decode poster', async () => {
    const made = stubWorkers();
    const ffBmp = { id: 'ff', close: vi.fn() };
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ffBmp));
    const getDesktopThumbnail = vi.fn(async () => new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
    const asset = { id: 'hevc', hash: 'hevc-hash', kind: 'video', duration: 10_000_000, width: 3840, height: 2160, sourcePath: 'E:/Videos/GX010529.MP4' };
    const service = new MediaService({ mediaBlob: async () => new Blob(['x']) }, { getDesktopThumbnail, checkBlackFrame: () => false });

    const p = service.poster(asset);
    await flush();
    const { id } = made[0].postMessage.mock.calls[0][0];
    made[0].onmessage({ data: { id, ok: false, error: 'Cannot decode video' } });
    const result = await p;

    expect(result).toBe(ffBmp);
    expect(getDesktopThumbnail).toHaveBeenCalledWith(expect.objectContaining({
      sourcePath: 'E:/Videos/GX010529.MP4',
      height: 240,
    }));
    service.dispose();
    expect(ffBmp.close).toHaveBeenCalledTimes(1);
  });

  it('falls back to getDesktopThumbnail when WebCodecs returns a black poster frame', async () => {
    const made = stubWorkers();
    const blackBmp = { id: 'black', close: vi.fn() };
    const ffBmp = { id: 'ff', close: vi.fn() };
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ffBmp));
    const getDesktopThumbnail = vi.fn(async () => new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
    const asset = { id: 'prores', hash: 'prores-hash', kind: 'video', duration: 4_000_000, width: 1920, height: 1080, sourcePath: 'E:/Videos/jirapro1080.mov' };
    const service = new MediaService({ mediaBlob: async () => new Blob(['x']) }, { getDesktopThumbnail, checkBlackFrame: (b) => b === blackBmp });

    const p = service.poster(asset);
    await flush();
    const { id } = made[0].postMessage.mock.calls[0][0];
    made[0].onmessage({ data: { id, partial: { index: 0, bitmap: blackBmp } } });
    made[0].onmessage({ data: { id, ok: true } });
    const result = await p;

    expect(result).toBe(ffBmp);
    expect(blackBmp.close).toHaveBeenCalledTimes(1);
    expect(getDesktopThumbnail).toHaveBeenCalledTimes(1);
    service.dispose();
    expect(ffBmp.close).toHaveBeenCalledTimes(1);
  });

  it('falls back in timeline filmstrip _pump on decode error and black partial frames', async () => {
    vi.useFakeTimers();
    const made = stubWorkers();
    const blackBmp = { id: 'black', close: vi.fn() };
    const ffBmp1 = { id: 'ff1', close: vi.fn() };
    const ffBmp2 = { id: 'ff2', close: vi.fn() };
    const bmps = [ffBmp1, ffBmp2];
    vi.stubGlobal('createImageBitmap', vi.fn(async () => bmps.shift()));
    const getDesktopThumbnail = vi.fn(async () => new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
    const asset = { id: 'a1', hash: 'h1', kind: 'video', duration: 10_000_000, width: 1920, height: 1080, sourcePath: 'E:/clip.mp4' };
    const service = new MediaService({ mediaBlob: async () => new Blob(['x']) }, { getDesktopThumbnail, checkBlackFrame: (b) => b === blackBmp });

    // Case 1: black partial frame gets replaced
    service.thumb(asset, 0, 1);
    await vi.advanceTimersByTimeAsync(16);
    const id1 = made[0].postMessage.mock.calls[0][0].id;
    made[0].onmessage({ data: { id: id1, partial: { index: 0, bitmap: blackBmp } } });
    made[0].onmessage({ data: { id: id1, ok: true } });
    await flush();
    expect(service.thumb(asset, 0, 1)).toBe(ffBmp1);
    expect(blackBmp.close).toHaveBeenCalledTimes(1);

    // Case 2: decode error falls back to FFmpeg
    service.thumb(asset, 2, 1);
    await vi.advanceTimersByTimeAsync(16);
    const id2 = made[0].postMessage.mock.calls[1][0].id;
    made[0].onmessage({ data: { id: id2, ok: false, error: 'Cannot decode video' } });
    await flush();
    expect(service.thumb(asset, 2, 1)).toBe(ffBmp2);
    expect(getDesktopThumbnail).toHaveBeenCalledTimes(2);
    service.dispose();
    expect(ffBmp1.close).toHaveBeenCalledTimes(1);
    expect(ffBmp2.close).toHaveBeenCalledTimes(1);
  });

  it('detects black and transparent frames via isBlackFrame luminance sampling', () => {
    let pixel = [0, 0, 0, 255];
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tag) => {
      const el = origCreateElement(tag);
      if (tag === 'canvas') {
        el.getContext = () => ({
          clearRect() {},
          drawImage() {},
          getImageData: (_, __, w, h) => {
            const data = new Uint8ClampedArray(w * h * 4);
            for (let i = 0; i < data.length; i += 4) {
              data[i] = pixel[0]; data[i + 1] = pixel[1]; data[i + 2] = pixel[2]; data[i + 3] = pixel[3];
            }
            return { data };
          },
        });
      }
      return el;
    });
    expect(isBlackFrame({})).toBe(true);
    pixel = [255, 255, 255, 0];
    expect(isBlackFrame({})).toBe(true);
    pixel = [80, 90, 100, 255];
    expect(isBlackFrame({})).toBe(false);
  });
});

describe('Retouch compositor integration & PoseCache regressions', () => {
  it('preserves faceShape, hairColor, bodyShape, and makeup inside fx-render inner layer', () => {
    const { gl } = createTrackedGl();
    const seenLayers = [];
    const src = { width: 640, height: 360 };
    const comp = createComp(gl, () => ({ key: 'v:1', source: src, width: 640, height: 360, version: 1 }));
    comp._drawLayer = (l) => {
      seenLayers.push({
        faceShape: l.faceShape,
        hairColor: l.hairColor,
        bodyShape: l.bodyShape,
        makeup: l.makeup,
      });
      return true;
    };
    const baseLayer = {
      kind: 'media',
      clip: { id: 'c1', type: 'video' },
      x: 0, y: 0, scale: 1, sx: 1, sy: 1, skew: 0, rotation: 0, opacity: 1, blur: 0,
      width: 640, height: 360,
      effects: [{ id: 'blur', params: { strength: 0 } }],
    };
    const faceShape = { slim: 20, faces: 'all' };
    const hairColor = { color: '#ff0000', strength: 40 };
    const bodyShape = { slim: 30, people: 'all' };
    const makeup = { blush: 25, blushColor: '#da6b78' };
    drawLayerWithEffects(comp, { ...baseLayer, faceShape, hairColor, bodyShape, makeup }, 0);
    // Subsequent layer without retouch fields must NOT inherit stale values from _innerLayer.
    drawLayerWithEffects(comp, { ...baseLayer }, 0);
    expect(seenLayers[0]).toEqual({ faceShape, hairColor, bodyShape, makeup });
    expect(seenLayers[1]).toEqual({ faceShape: null, hairColor: null, bodyShape: null, makeup: null });
  });

  it('clears cutout, retouch, face/hair/body/makeup, colorTarget, and effects in blurred _background', () => {
    const { gl } = createTrackedGl();
    let bgLayer = null;
    const src = { width: 640, height: 360 };
    const comp = createComp(gl, () => ({ key: 'v:1', source: src, width: 640, height: 360, version: 1 }));
    comp._drawLayer = (l) => { bgLayer = { ...l }; return true; };
    comp._blurInto = (_tex, a) => a;
    comp._copy = () => {};
    comp._background([{
      kind: 'media',
      clip: { id: 'c1', type: 'video' },
      width: 640, height: 360,
      cutout: { smooth: 50 },
      retouch: { smooth: 40 },
      colorTarget: 'person',
      faceShape: { slim: 20 },
      hairColor: { color: '#8a3b1f', strength: 50 },
      bodyShape: { slim: 30 },
      makeup: { blush: 30 },
      effects: [{ id: 'blur', params: { strength: 50 } }],
    }], { background: { type: 'blur', blur: 0.5 } }, 0);
    expect(bgLayer).not.toBeNull();
    for (const k of ['cutout', 'retouch', 'colorTarget', 'faceShape', 'hairColor', 'bodyShape', 'makeup', 'effects']) {
      expect(bgLayer[k]).toBeNull();
    }
  });

  it('skips GL state invalidation for zeroed retouch objects and binds retouch compare uniforms', () => {
    const { gl } = createTrackedGl();
    const src = { width: 640, height: 360 };
    const comp = createComp(gl, () => ({ key: 'v:1', source: src, width: 640, height: 360, version: 1 }));
    const uniformInts = {};
    const uniformFloats = {};
    const uMap = new Map([['u_retouchCompare', { id: 1 }], ['u_retouchSplit', { id: 2 }]]);
    comp._program = () => ({ prog: { id: 1 }, u: uMap, vals: new Map(), ivals: new Map() });
    comp._seti = (_p, name, v) => { uniformInts[name] = v; };
    comp._set = (_p, name, v) => { uniformFloats[name] = v; };
    comp._layerBox = () => ({ cx: 640, cy: 360, w: 640, h: 360, skew: 0 });
    comp._matrix = () => new Float32Array(9);
    comp.retouchCompare = { bypass: false, split: 0.35 };
    comp._bound2d[0] = { id: 999 };
    comp._flipY = true;
    comp._drawLayer({
      kind: 'media',
      clip: { id: 'c1', type: 'video' },
      width: 640, height: 360, x: 0, y: 0, scale: 1, rotation: 0, opacity: 1, blur: 0,
      bodyShape: { slim: 0, waist: 0, legs: 0, head: 0, shoulders: 0, arms: 0, people: 'all' },
      faceShape: { slim: 0, eyes: 0, nose: 0, smile: 0, chin: 0, faces: 'all' },
      retouch: { smooth: 0, even: 0, brighten: 0, sharpen: 0 },
      hairColor: { color: '#8a3b1f', strength: 0 },
      makeup: {},
    }, 0);
    // Empty zeroed retouch objects must not force _flipY/_bound2d[0] invalidation.
    expect(comp._flipY).toBe(true);
    expect(uniformInts.u_retouchCompare).toBe(2);
    expect(uniformFloats.u_retouchSplit).toBeCloseTo(0.35, 5);

    comp.retouchCompare = { bypass: true, split: 0.35 };
    comp._drawLayer({
      kind: 'media',
      clip: { id: 'c1', type: 'video' },
      width: 640, height: 360, x: 0, y: 0, scale: 1, rotation: 0, opacity: 1, blur: 0,
    }, 0);
    expect(uniformInts.u_retouchCompare).toBe(1);
  });

  it('bypasses body warp when retouch.bypass or compare.bypass is set without creating MatteCache', () => {
    const { gl } = createTrackedGl();
    const comp = createComp(gl);
    const sets = {};
    const p = { prog: {}, u: new Map(), ivals: new Map(), vals: new Map() };
    comp._seti = (_p, k, v) => { sets[k] = v; };
    const layer = {
      kind: 'media',
      clip: { id: 'bypass-clip', type: 'video' },
      width: 640, height: 360,
      bodyShape: { slim: 50, people: 'all' },
      retouch: { master: 100, bypass: { bodyShape: true } },
    };
    const info = { key: 'v:1', source: { width: 640, height: 360 }, width: 640, height: 360, version: 1 };
    bindBodyLayer(comp, p, layer, info);
    expect(sets.u_bodyOn).toBe(0);
    expect(comp.caches.peek('matte')).toBeUndefined();

    // master=0 also skips body warp completely.
    bindBodyLayer(comp, p, { ...layer, retouch: { master: 0 } }, info);
    expect(sets.u_bodyOn).toBe(0);

    // compare.bypass=true skips body warp even with master=100.
    comp.retouchCompare = { bypass: true, split: null };
    bindBodyLayer(comp, p, { ...layer, retouch: { master: 100 } }, info);
    expect(sets.u_bodyOn).toBe(0);
  });

  it('detects pose shot cuts and sweeps stale/excess PoseCache entries with detection API', () => {
    const a = new Uint8Array(8 * 8 * 3).fill(10);
    const b = new Uint8Array(8 * 8 * 3).fill(20);
    const c = new Uint8Array(8 * 8 * 3).fill(220);
    expect(isPoseShotCut(a, b)).toBe(false);
    expect(isPoseShotCut(a, c)).toBe(true);

    const cache = new PoseCache();
    const unsub = onBodyDetection(() => {});
    expect(typeof unsub).toBe('function');
    expect(getBodyDetection('missing-clip')).toBeNull();

    const now = Date.now();
    for (let i = 0; i < 70; i++) {
      cache.entries.set(`clip-${i}`, { lastUsed: now - (i === 0 ? 120_000 : 0) });
    }
    cache.sweep(60_000);
    expect(cache.entries.has('clip-0')).toBe(false);
    expect(cache.entries.size).toBeLessThanOrEqual(64);
    cache.dispose();
    unsub();
  });
});
