import { describe, it, expect } from 'vitest';
import { Compositor } from '../src/engine/compositor.js';
import { retouchKernelScale } from '../src/engine/retouch-pass.js';

function createMockGl(extensions = []) {
  const extSet = new Set(extensions);
  const texStorageCalls = [];
  const programsCompiled = [];
  let nextId = 1;

  const gl = {
    ARRAY_BUFFER: 0x8892,
    STATIC_DRAW: 0x88E4,
    FLOAT: 0x1406,
    UNPACK_FLIP_Y_WEBGL: 0x9240,
    UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
    UNPACK_COLORSPACE_CONVERSION_WEBGL: 0x9243,
    BROWSER_DEFAULT_WEBGL: 0x9244,
    UNPACK_ALIGNMENT: 0x0CF5,
    TEXTURE0: 0x84C0,
    ACTIVE_TEXTURE: 0x84E0,
    TEXTURE_2D: 0x0DE1,
    TEXTURE_3D: 0x806F,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    TEXTURE_WRAP_R: 0x8072,
    LINEAR: 0x2601,
    CLAMP_TO_EDGE: 0x812F,
    RGBA: 0x1908,
    RGBA8: 0x8058,
    RGBA16F: 0x881A,
    UNSIGNED_BYTE: 0x1401,
    FRAMEBUFFER: 0x8D40,
    COLOR_ATTACHMENT0: 0x8CE0,
    VERTEX_SHADER: 0x8B31,
    FRAGMENT_SHADER: 0x8B30,
    COMPILE_STATUS: 0x8B81,
    LINK_STATUS: 0x8B82,
    ACTIVE_UNIFORMS: 0x8B86,
    TRIANGLE_STRIP: 0x0005,
    BLEND: 0x0BE2,
    DEPTH_TEST: 0x0B71,
    ONE: 1,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    COLOR_BUFFER_BIT: 0x4000,

    _texStorageCalls: texStorageCalls,
    _programsCompiled: programsCompiled,

    getExtension: (name) => (extSet.has(name) ? {} : null),
    createBuffer: () => ({ id: nextId++ }),
    bindBuffer: () => {},
    bufferData: () => {},
    createVertexArray: () => ({ id: nextId++ }),
    bindVertexArray: () => {},
    enableVertexAttribArray: () => {},
    vertexAttribPointer: () => {},
    pixelStorei: () => {},
    createTexture: () => ({ id: nextId++ }),
    deleteTexture: () => {},
    activeTexture: () => {},
    bindTexture: () => {},
    texImage2D: () => {},
    texImage3D: () => {},
    texStorage2D: (target, levels, internalformat, w, h) => {
      texStorageCalls.push({ internalformat, w, h });
    },
    texParameteri: () => {},
    createFramebuffer: () => ({ id: nextId++ }),
    deleteFramebuffer: () => {},
    bindFramebuffer: () => {},
    framebufferTexture2D: () => {},
    viewport: () => {},
    createShader: (type) => ({ id: nextId++, type }),
    shaderSource: (s, src) => { s.src = src; },
    compileShader: () => {},
    getShaderParameter: () => true,
    getShaderInfoLog: () => '',
    deleteShader: () => {},
    createProgram: () => ({ id: nextId++ }),
    attachShader: (p, s) => {
      if (s.type === gl.FRAGMENT_SHADER) programsCompiled.push(s.src);
    },
    bindAttribLocation: () => {},
    linkProgram: () => {},
    getProgramParameter: (p, param) => (param === gl.LINK_STATUS ? true : 0),
    getProgramInfoLog: () => '',
    deleteProgram: () => {},
    getActiveUniform: () => ({ name: 'u_tex' }),
    getUniformLocation: () => ({}),
    useProgram: () => {},
    uniform1i: () => {},
    uniform1f: () => {},
    uniform2f: () => {},
    uniform2fv: () => {},
    uniform3fv: () => {},
    uniform4fv: () => {},
    uniformMatrix3fv: () => {},
    drawArrays: () => {},
    enable: () => {},
    disable: () => {},
    isEnabled: () => false,
    blendFunc: () => {},
    clearColor: () => {},
    clear: () => {},
    getParameter: (p) => (p === gl.ACTIVE_TEXTURE ? gl.TEXTURE0 : 0),
  };
  return gl;
}

function createMockCanvas(gl) {
  return {
    width: 1920,
    height: 1080,
    getContext: () => gl,
  };
}

describe('Compositor float FBO capability & fallback', () => {
  it('enables RGBA16F targets when EXT_color_buffer_float is supported', () => {
    const gl = createMockGl(['EXT_color_buffer_float']);
    const comp = new Compositor(createMockCanvas(gl), { resolve: () => null });
    comp.resize(1280, 720, 1920, 1080);
    expect(comp.supportsFloatFbo).toBe(true);
    comp._target('acc0');
    expect(gl._texStorageCalls.at(-1).internalformat).toBe(gl.RGBA16F);
  });

  it('enables RGBA16F targets when EXT_color_buffer_half_float is supported', () => {
    const gl = createMockGl(['EXT_color_buffer_half_float']);
    const comp = new Compositor(createMockCanvas(gl), { resolve: () => null });
    comp.resize(1280, 720, 1920, 1080);
    expect(comp.supportsFloatFbo).toBe(true);
    comp._target('acc0');
    expect(gl._texStorageCalls.at(-1).internalformat).toBe(gl.RGBA16F);
  });

  it('falls back safely to RGBA8 when float FBO extensions are absent', () => {
    const gl = createMockGl([]);
    const comp = new Compositor(createMockCanvas(gl), { resolve: () => null });
    comp.resize(1280, 720, 1920, 1080);
    expect(comp.supportsFloatFbo).toBe(false);
    comp._target('acc0');
    expect(gl._texStorageCalls.at(-1).internalformat).toBe(gl.RGBA8);
  });
});

describe('Compositor bypassRetouch', () => {
  const makeLayer = () => ({
    kind: 'media',
    clip: { id: 'c1' },
    x: 0,
    y: 0,
    scale: 1,
    rotation: 0,
    opacity: 1,
    blur: 0,
    retouch: { smooth: 60, even: 40, brighten: 10, sharpen: 0 },
  });
  const makeInfo = () => ({
    key: 'vid:1',
    source: new Uint8Array(4 * 4 * 4),
    width: 1920,
    height: 1080,
    version: 1,
  });

  it('defaults bypassRetouch to false and runs retouch passes when active', () => {
    const gl = createMockGl(['EXT_color_buffer_float']);
    const comp = new Compositor(createMockCanvas(gl), { resolve: makeInfo });
    comp.personMatte = () => ({ canvas: {}, w: 64, h: 64, version: 1 });
    comp.resize(1920, 1080, 1920, 1080);
    expect(comp.bypassRetouch).toBe(false);
    comp._drawLayer(makeLayer(), 0);
    expect(comp.programs.has('retouch-lf')).toBe(true);
    expect(comp.programs.has('retouch-combine')).toBe(true);
    expect(comp.programs.has('layer')).toBe(true);
  });

  it('skips retouch passes when bypassRetouch is true while keeping layer draw intact', () => {
    const gl = createMockGl(['EXT_color_buffer_float']);
    const comp = new Compositor(createMockCanvas(gl), { resolve: makeInfo });
    comp.personMatte = () => ({ canvas: {}, w: 64, h: 64, version: 1 });
    comp.resize(1920, 1080, 1920, 1080);
    comp.bypassRetouch = true;
    comp._drawLayer(makeLayer(), 0);
    expect(comp.programs.has('retouch-lf')).toBe(false);
    expect(comp.programs.has('retouch-combine')).toBe(false);
    expect(comp.programs.has('layer')).toBe(true);
  });
});

describe('Resolution-independent kernel scaling', () => {
  it('scales linearly across 360p proxy, 1080p, and 4K without floor clamping', () => {
    const s360 = retouchKernelScale(360);
    const s1080 = retouchKernelScale(1080);
    const s4k = retouchKernelScale(2160);
    expect(s360.lfStepPx).toBeCloseTo(s1080.lfStepPx / 3, 6);
    expect(s4k.lfStepPx).toBeCloseTo(s1080.lfStepPx * 2, 6);
    expect(s360.evenStepPx).toBeCloseTo(s1080.evenStepPx / 3, 6);
    expect(s4k.spotR).toBeCloseTo(s1080.spotR * 2, 6);
  });

  it('parameterizes radii in face-width units including 4K close-ups (>10px spotR)', () => {
    const small = retouchKernelScale(540, 200);
    const large4k = retouchKernelScale(2160, 1200);
    expect(large4k.lfStepPx).toBeCloseTo(small.lfStepPx * 6, 6);
    expect(large4k.evenStepPx).toBeCloseTo(small.evenStepPx * 6, 6);
    expect(large4k.spotR).toBeGreaterThan(10);
    expect(large4k.spotR).toBeCloseTo(1200 * 0.012, 6);
  });
});
