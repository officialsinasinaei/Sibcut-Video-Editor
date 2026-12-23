/**
 * WebGL2 compositor. Draws the layer list from scene.evaluate() into a canvas:
 * background, media and text layers with per-layer grading, blend modes,
 * transitions, then global filter, adjustment and effect passes. Works the
 * same for the on-screen player and the offscreen exporter.
 */
import {
  QUAD_VS, FULL_VS, LAYER_FS, COPY_FS, BLUR_FS, GRADE_FS, BLEND_FS, PLACE_FS, BLEND_MODE_INDEX,
  transitionShader,
} from './shaders.js';
import { FILTERS } from '../model/catalog.js';
import { packGrade, effectiveAdjust, bakeCurves } from '../model/color.js';
import { getLut } from './luts.js';
import { bindLayerMask, drawLayerWithExtras } from './layer-extras.js';
import { bindLayerMatte } from './cutout.js';
import { effectPass, drawLayerWithEffects, freeClipFx, sweepClipFx, warmEffectProgram } from './fx-render.js';
import { withFilterLook } from '../model/filter-looks.js';
import {
  retouchAmounts, skinFixAmounts, eyeFixAmounts, faceShapeAmounts, hairColorOn, bodyShapeAmounts, makeupAmounts,
} from '../model/retouch.js';
import { betweenTexture } from './slow-motion.js';
import { processSource } from './source-fx.js';

const FILTER_BY_ID = new Map(FILTERS.map((f) => [f.id, f]));
const GRADE_KEYS = ['brightness', 'contrast', 'saturation', 'exposure', 'temperature', 'tint', 'highlights', 'shadows', 'fade', 'vignette', 'grain', 'sharpen', 'vibrance', 'whites', 'blacks', 'brilliance', 'clarity'];
const GRADE_UNIFORM_KEYS = GRADE_KEYS.map((k) => `u_${k}`);
/** Texture units of the grading lookups (layers use 0, blends and transitions 0 and 1). */
const CURVES_UNIT = 4;
const LUT_UNIT = 5;
const ZERO_CROP = { l: 0, t: 0, r: 0, b: 0 };

function hexToRgbInto(hex, out) {
  const n = parseInt(String(hex || '#000000').slice(1), 16);
  out[0] = ((n >> 16) & 255) / 255;
  out[1] = ((n >> 8) & 255) / 255;
  out[2] = (n & 255) / 255;
  return out;
}

function hexToRgb(hex) {
  return hexToRgbInto(hex, [0, 0, 0]);
}

/**
 * Fill `out` with combined grading parameters for an Adjust set plus an optional
 * filter at an intensity and the clip's optional grade (zero-allocation path).
 */
function gradeParamsInto(adjust, filter, grade, out, shadowTintScratch, highlightTintScratch) {
  out.mono = 0;
  out.splitAmount = 0;
  shadowTintScratch[0] = 0; shadowTintScratch[1] = 0; shadowTintScratch[2] = 0;
  highlightTintScratch[0] = 1; highlightTintScratch[1] = 1; highlightTintScratch[2] = 1;
  out.shadowTint = shadowTintScratch;
  out.highlightTint = highlightTintScratch;
  out.ext = packGrade(grade);
  const a = effectiveAdjust(adjust, grade);
  for (let i = 0; i < GRADE_KEYS.length; i++) {
    const k = GRADE_KEYS[i];
    out[k] = a?.[k] || 0;
  }
  if (filter) {
    const f = FILTER_BY_ID.get(filter.id);
    const amt = (filter.intensity ?? 100) / 100;
    if (f) {
      for (let i = 0; i < GRADE_KEYS.length; i++) {
        const k = GRADE_KEYS[i];
        if (f.p[k]) out[k] += f.p[k] * amt;
      }
      if (f.p.mono) out.mono = f.p.mono * amt;
      if (f.p.splitAmount) {
        out.splitAmount = f.p.splitAmount * amt;
        if (f.p.shadowTint) hexToRgbInto(f.p.shadowTint, out.shadowTint);
        if (f.p.highlightTint) hexToRgbInto(f.p.highlightTint, out.highlightTint);
      }
      if (f.hsl || f.curves) out.ext = withFilterLook(out.ext, f, amt);
    }
  }
  return out;
}

/**
 * Combined grading parameters for an Adjust set plus an optional filter at
 * an intensity and the clip's optional grade (section bypass, HSL, curves,
 * wheels, LUT: packed into ext, null when none of it is active).
 */
export function gradeParams(adjust, filter, grade = null) {
  return gradeParamsInto(adjust, filter, grade, {}, [0, 0, 0], [1, 1, 1]);
}

const NEUTRAL = gradeParams(null, null);

export class CacheRegistry {
  constructor() {
    this._map = new Map();
  }

  get(name, create) {
    let entry = this._map.get(name);
    if (entry === undefined && create) {
      entry = create();
      this._map.set(name, entry);
    }
    return entry;
  }

  peek(name) {
    return this._map.get(name);
  }

  set(name, value) {
    this._map.set(name, value);
    return value;
  }

  sweep(maxAgeMs) {
    for (const v of this._map.values()) v?.sweep?.(maxAgeMs);
  }

  dispose() {
    for (const v of this._map.values()) v?.dispose?.();
    this._map.clear();
  }
}

export class Compositor {
  /**
   * @param canvas HTMLCanvasElement or OffscreenCanvas
   * @param resolve (layer) => { key, source, width, height, version?, dynamic?, natural?, between? } | null
   */
  constructor(canvas, { resolve, preserveDrawingBuffer = false, onContextLost = null, onContextRestored = null } = {}) {
    this.canvas = canvas;
    this.resolve = resolve;
    this.onContextLost = onContextLost;
    this.onContextRestored = onContextRestored;
    const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, stencil: false, premultipliedAlpha: true, preserveDrawingBuffer, powerPreference: 'high-performance' });
    if (!gl) throw new Error('WebGL2 is not available');
    this.gl = gl;
    this.programs = new Map();
    this.textures = new Map();
    this.caches = new CacheRegistry();
    this._uploadErrors = new Set();
    this.frame = 0;
    this.lost = false;
    this.width = 0;
    this.height = 0;
    this.projW = 1920;
    this.projH = 1080;
    // Pre-allocated per-frame scratch objects/arrays to keep render() allocation-free.
    this._mat3 = new Float32Array(9);
    this._rgb = [0, 0, 0];
    this._v4 = new Float32Array(4);
    this._v3 = new Float32Array(3);
    this._box = { cx: 0, cy: 0, w: 0, h: 0, skew: 0 };
    this._fxTiming = { time: 0, duration: 0 };
    this._shadowTint = [0, 0, 0];
    this._highlightTint = [1, 1, 1];
    this._gradeOut = gradeParams(null, null);
    this._bgFake = {
      kind: 'media', x: 0, y: 0, rotation: 0, opacity: 1, blur: 0, scale: 1, sx: 1, sy: 1, skew: 0,
      masks: null, extras: null, enhance: null, crop: ZERO_CROP,
      cutout: null, retouch: null, colorTarget: null,
      faceShape: null, hairColor: null, bodyShape: null, makeup: null, effects: null,
    };
    this._activeProg = null;
    this._boundFb = undefined;
    this._vpW = -1;
    this._vpH = -1;
    this._activeUnit = -1;
    this._bound2d = new Array(16).fill(undefined);
    this._boundLut = null;
    this._blendEnabled = null;
    this._blendFunc = null;
    this._flipY = null;
    this._unpackAlign = null;
    this._onContextLost = (e) => {
      e.preventDefault();
      this.lost = true;
      this.onContextLost?.(e);
    };
    this._onContextRestored = (e) => {
      this.lost = false;
      this.programs.clear();
      this.textures.clear();
      this._uploadErrors?.clear();
      this.targets = null;
      freeClipFx(this, { lost: true });
      this._init();
      this.onContextRestored?.(e);
    };
    if (canvas.addEventListener) {
      canvas.addEventListener('webglcontextlost', this._onContextLost);
      canvas.addEventListener('webglcontextrestored', this._onContextRestored);
    }
    this._init();
  }

  _invalidateGlState() {
    this._activeProg = null;
    this._boundFb = undefined;
    this._vpW = -1;
    this._vpH = -1;
    this._activeUnit = -1;
    this._boundLut = null;
    this._blendEnabled = null;
    this._blendFunc = null;
    this._flipY = null;
    this._unpackAlign = null;
    if (this._bound2d) this._bound2d.fill(undefined);
  }

  _setBlend(enabled) {
    const on = Boolean(enabled);
    if (this._blendEnabled === on) return;
    this._blendEnabled = on;
    const gl = this.gl;
    if (on) gl.enable(gl.BLEND);
    else gl.disable(gl.BLEND);
  }

  _setBlendFunc(src, dst) {
    const cur = this._blendFunc;
    if (cur && cur[0] === src && cur[1] === dst) return;
    if (cur) { cur[0] = src; cur[1] = dst; }
    else this._blendFunc = [src, dst];
    this.gl.blendFunc(src, dst);
  }

  _setActiveUnit(unit) {
    if (this._activeUnit === unit) return;
    this._activeUnit = unit;
    this.gl.activeTexture(this.gl.TEXTURE0 + unit);
  }

  _setPixelStore(flipY, unpackAlign) {
    const gl = this.gl;
    if (this._flipY !== flipY) {
      this._flipY = flipY;
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, flipY);
    }
    if (this._unpackAlign !== unpackAlign) {
      this._unpackAlign = unpackAlign;
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, unpackAlign);
    }
  }

  _init() {
    this._invalidateGlState();
    const gl = this.gl;
    this.quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-0.5, -0.5, 0.5, -0.5, -0.5, 0.5, 0.5, 0.5]), gl.STATIC_DRAW);
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.BROWSER_DEFAULT_WEBGL);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    this._flipY = true;
    this._unpackAlign = 4;
    this.curveTextures = new Map(); // curves key -> { tex, used }
    this.lutTextures = new Map(); // lut id -> { tex, version, used }
    // Placeholders so the lookup samplers always have a texture of their type on their unit.
    this.blankCurves = this._floatTexture2D(new Float32Array([0, 0, 0, 0, 1, 1, 1, 1]), 2);
    this.blankLut = this._floatTexture3D(new Float32Array(8 * 4).fill(0), 2);
    this._bindLookups(this.blankCurves, this.blankLut);
  }

  /** Upload with the 2D image unpack flags off (they are invalid for 3D and float arrays). */
  _rawUpload(fn) {
    this._setPixelStore(false, 1);
    try {
      fn();
    } finally {
      this._setPixelStore(true, 4);
    }
  }

  _floatTexture2D(data, width, tex = null) {
    const gl = this.gl;
    tex ||= gl.createTexture();
    this._setActiveUnit(CURVES_UNIT);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    if (this._bound2d) this._bound2d[CURVES_UNIT] = tex;
    this._rawUpload(() => gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, width, 1, 0, gl.RGBA, gl.FLOAT, data));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return tex;
  }

  _floatTexture3D(data, size, tex = null) {
    const gl = this.gl;
    tex ||= gl.createTexture();
    this._setActiveUnit(LUT_UNIT);
    gl.bindTexture(gl.TEXTURE_3D, tex);
    this._boundLut = tex;
    this._rawUpload(() => gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA16F, size, size, size, 0, gl.RGBA, gl.FLOAT, data));
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
    return tex;
  }

  _bindLookups(curves, lut) {
    const gl = this.gl;
    this._bindTex(CURVES_UNIT, curves);
    if (this._boundLut !== lut) {
      this._setActiveUnit(LUT_UNIT);
      gl.bindTexture(gl.TEXTURE_3D, lut);
      this._boundLut = lut;
    }
    this._setActiveUnit(0);
  }

  /** Baked curves texture for a packed grade (cached by the curve points, O(1) LRU eviction). */
  _curvesTexture(ext) {
    let e = this.curveTextures.get(ext.curvesKey);
    if (e) {
      // Move to most-recently-used tail in O(1).
      this.curveTextures.delete(ext.curvesKey);
      this.curveTextures.set(ext.curvesKey, e);
    } else {
      if (this.curveTextures.size >= 32) {
        const oldestKey = this.curveTextures.keys().next().value;
        const oldest = this.curveTextures.get(oldestKey);
        this.gl.deleteTexture(oldest.tex);
        this.curveTextures.delete(oldestKey);
      }
      e = { tex: this._floatTexture2D(bakeCurves(ext.curves), 256), used: 0 };
      this.curveTextures.set(ext.curvesKey, e);
    }
    e.used = this.frame;
    return e.tex;
  }

  /** 3D texture for a loaded LUT, or null while it is not loaded. */
  _lutTexture(lut) {
    let e = this.lutTextures.get(lut.id);
    if (e && e.version === lut.version) {
      e.used = this.frame;
      return e.tex;
    }
    const tex = this._floatTexture3D(lut.data, lut.size, e?.tex);
    e = { tex, version: lut.version, used: this.frame };
    this.lutTextures.set(lut.id, e);
    return tex;
  }

  /** Set output size (pixels) and the project size (layout units). */
  resize(width, height, projW, projH) {
    width = Math.max(2, Math.round(width));
    height = Math.max(2, Math.round(height));
    this.projW = projW;
    this.projH = projH;
    if (width === this.width && height === this.height) return;
    this.width = width;
    this.height = height;
    this.canvas.width = width;
    this.canvas.height = height;
    this._freeTargets();
  }

  /**
   * Output pixels per project pixel (1 when exporting at the project's size,
   * below 1 in the preview). Blur radii and other sizes in pixels are scaled
   * by it so effects look the same at every resolution.
   */
  get pxScale() {
    return this.width / (this.projW || this.width || 1);
  }

  _freeTargets() {
    if (!this.targets) return;
    const gl = this.gl;
    for (const t of Object.values(this.targets)) {
      gl.deleteFramebuffer(t.fb);
      gl.deleteTexture(t.tex);
    }
    this.targets = null;
  }

  _target(name, scale = 1) {
    this.targets ||= {};
    const w = Math.max(2, Math.round(this.width * scale));
    const h = Math.max(2, Math.round(this.height * scale));
    let t = this.targets[name];
    if (t && t.w === w && t.h === h) return t;
    const gl = this.gl;
    if (t) {
      gl.deleteFramebuffer(t.fb);
      gl.deleteTexture(t.tex);
    }
    const tex = gl.createTexture();
    const unit = this._activeUnit >= 0 ? this._activeUnit : 0;
    this._setActiveUnit(unit);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    if (this._bound2d) this._bound2d[unit] = tex;
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, w, h);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    this._boundFb = fb;
    t = { fb, tex, w, h };
    this.targets[name] = t;
    return t;
  }

  _program(key, vs, fs) {
    let p = this.programs.get(key);
    if (p) return p;
    const gl = this.gl;
    const compile = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        const log = gl.getShaderInfoLog(s);
        gl.deleteShader(s);
        throw new Error(`Shader ${key}: ${log}`);
      }
      return s;
    };
    const prog = gl.createProgram();
    gl.attachShader(prog, compile(gl.VERTEX_SHADER, vs));
    gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, fs));
    gl.bindAttribLocation(prog, 0, 'a_pos');
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(`Program ${key}: ${gl.getProgramInfoLog(prog)}`);
    const uniforms = new Map();
    const n = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) {
      const info = gl.getActiveUniform(prog, i);
      uniforms.set(info.name.replace(/\[0\]$/, ''), gl.getUniformLocation(prog, info.name));
    }
    p = { prog, u: uniforms, vals: new Map(), ivals: new Map() };
    this.programs.set(key, p);
    return p;
  }

  _use(p) {
    if (this._activeProg !== p.prog) {
      this._activeProg = p.prog;
      this.gl.useProgram(p.prog);
    }
    return p;
  }

  _set(p, name, a, b, c, d) {
    const loc = p.u.get(name);
    if (loc === undefined || loc === null) return;
    const gl = this.gl;
    const vals = p.vals;
    if (b !== undefined) {
      if (d !== undefined) {
        let cur = vals.get(name);
        if (cur && cur.length === 4) {
          if (cur[0] === a && cur[1] === b && cur[2] === c && cur[3] === d) return;
          cur[0] = a; cur[1] = b; cur[2] = c; cur[3] = d;
        } else {
          cur = [a, b, c, d];
          vals.set(name, cur);
        }
        if (gl.uniform4f) gl.uniform4f(loc, a, b, c, d);
        else {
          const v4 = this._v4 || (this._v4 = new Float32Array(4));
          v4[0] = a; v4[1] = b; v4[2] = c; v4[3] = d;
          gl.uniform4fv(loc, v4);
        }
      } else if (c !== undefined) {
        let cur = vals.get(name);
        if (cur && cur.length === 3) {
          if (cur[0] === a && cur[1] === b && cur[2] === c) return;
          cur[0] = a; cur[1] = b; cur[2] = c;
        } else {
          cur = [a, b, c];
          vals.set(name, cur);
        }
        if (gl.uniform3f) gl.uniform3f(loc, a, b, c);
        else {
          const v3 = this._v3 || (this._v3 = new Float32Array(3));
          v3[0] = a; v3[1] = b; v3[2] = c;
          gl.uniform3fv(loc, v3);
        }
      } else {
        let cur = vals.get(name);
        if (cur && cur.length === 2) {
          if (cur[0] === a && cur[1] === b) return;
          cur[0] = a; cur[1] = b;
        } else {
          cur = [a, b];
          vals.set(name, cur);
        }
        gl.uniform2f(loc, a, b);
      }
      return;
    }
    if (Array.isArray(a) || a instanceof Float32Array) {
      const len = a.length;
      let cur = vals.get(name);
      if (cur && cur.length === len) {
        let same = true;
        for (let i = 0; i < len; i++) {
          if (cur[i] !== a[i]) { same = false; break; }
        }
        if (same) return;
        for (let i = 0; i < len; i++) cur[i] = a[i];
      } else {
        cur = new Array(len);
        for (let i = 0; i < len; i++) cur[i] = a[i];
        vals.set(name, cur);
      }
      if (len === 9) gl.uniformMatrix3fv(loc, false, a);
      else if (len === 4) gl.uniform4fv(loc, a);
      else if (len === 3) gl.uniform3fv(loc, a);
      else if (len === 2) gl.uniform2fv(loc, a);
      return;
    }
    if (typeof a === 'boolean') {
      const iv = a ? 1 : 0;
      if (p.ivals.get(name) === iv) return;
      p.ivals.set(name, iv);
      gl.uniform1i(loc, iv);
    } else {
      if (vals.get(name) === a) return;
      vals.set(name, a);
      gl.uniform1f(loc, a);
    }
  }

  _seti(p, name, v) {
    const loc = p.u.get(name);
    if (loc === undefined || loc === null) return;
    if (p.ivals.get(name) === v) return;
    p.ivals.set(name, v);
    this.gl.uniform1i(loc, v);
  }

  _bindTex(unit, tex) {
    const bound = this._bound2d;
    if (bound && bound[unit] === tex) return;
    this._setActiveUnit(unit);
    if (bound) bound[unit] = tex;
    this.gl.bindTexture(this.gl.TEXTURE_2D, tex);
  }

  _draw() {
    this.gl.drawArrays(this.gl.TRIANGLE_STRIP, 0, 4);
  }

  _into(target) {
    const fb = target ? target.fb : null;
    const vw = target ? target.w : this.width;
    const vh = target ? target.h : this.height;
    const gl = this.gl;
    this._bound = target || null;
    this.bound = this._bound; // per-clip effects return to the caller's target
    if (this._boundFb !== fb) {
      this._boundFb = fb;
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    }
    if (this._vpW !== vw || this._vpH !== vh) {
      this._vpW = vw;
      this._vpH = vh;
      gl.viewport(0, 0, vw, vh);
    }
  }

  /** Upload (or reuse) the texture for a resolved source. */
  _texture(info) {
    // A slowed clip between two source frames: the in-between frame (slow-motion.js).
    if (info.between) {
      const out = betweenTexture(this, info);
      this._invalidateGlState();
      return out;
    }
    const gl = this.gl;
    // cutout.js binds MATTE_UNIT (7) directly via gl.activeTexture before calling _texture.
    const rawUnit = typeof info.unit === 'number'
      ? info.unit
      : (info.key?.startsWith?.('matte:') ? 7 : null);
    const unit = rawUnit !== null ? rawUnit : (this._activeUnit >= 0 ? this._activeUnit : 0);
    if (rawUnit === null) this._setActiveUnit(unit);
    let entry = this.textures.get(info.key);
    // A playing video is uploaded once per rendered frame, however often the frame draws it
    // (each motion blur sample, the blurred backdrop behind it, a transition's two sides).
    const needsUpload = !entry || (info.dynamic ? entry.uploaded !== this.frame : entry.version !== info.version);
    if (!entry) {
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      if (this._bound2d) this._bound2d[unit] = tex;
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      entry = { tex, version: null, w: 0, h: 0, srcW: 0, srcH: 0, used: 0 };
      this.textures.set(info.key, entry);
    }
    if (needsUpload || (this._bound2d && this._bound2d[unit] !== entry.tex)) {
      gl.bindTexture(gl.TEXTURE_2D, entry.tex);
      if (this._bound2d) this._bound2d[unit] = entry.tex;
    }
    if (needsUpload) {
      const src = info.source;
      // Prefer displayWidth/displayHeight for WebCodecs VideoFrame (zero-copy GPU upload).
      const srcW = src?.displayWidth || src?.videoWidth || src?.naturalWidth || src?.width || info.width || 0;
      const srcH = src?.displayHeight || src?.videoHeight || src?.naturalHeight || src?.height || info.height || 0;
      try {
        if (entry.ok && srcW > 0 && entry.srcW === srcW && entry.srcH === srcH && typeof gl.texSubImage2D === 'function') {
          gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, src);
        } else {
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
        }
        entry.version = info.version;
        entry.uploaded = this.frame;
        entry.w = info.width || srcW;
        entry.h = info.height || srcH;
        entry.srcW = srcW;
        entry.srcH = srcH;
        entry.ok = true;
      } catch (err) {
        // A frame that is not ready yet (or a tainted source) keeps the last good upload.
        const errors = this._uploadErrors || (this._uploadErrors = new Set());
        const errKey = `${info.key}:${err?.name || 'Error'}:${err?.message || String(err)}`;
        if (!errors.has(errKey)) {
          errors.add(errKey);
          console.warn(`[Compositor] Texture upload failed for "${info.key}":`, err?.message || err);
        }
        if (!entry.ok) return null;
      }
    }
    entry.used = this.frame;
    return entry;
  }

  /** Pre-compile WebGL programs referenced by `project` so FX, transitions, and blends never stutter on first paint. */
  warmProjectPrograms(project) {
    if (this.lost || !this.gl || !project?.tracks) return;
    try {
      this._program('layer', QUAD_VS, LAYER_FS);
      this._program('copy', FULL_VS, COPY_FS);
      let needBlend = false;
      let needGrade = false;
      let needClipPlace = false;
      const fxIds = new Set();
      const trIds = new Set();
      const visitTracks = (tracks) => {
        for (const track of tracks || []) {
          if (!track || track.kind === 'audio' || track.hidden) continue;
          if (track.kind === 'filter' || track.kind === 'adjust') needGrade = true;
          for (const c of track.clips || []) {
            if (!c || c.disabled) continue;
            if (c.blend && c.blend !== 'normal') needBlend = true;
            if (track.kind === 'effect' && c.effect) fxIds.add(c.effect);
            if (c.effects?.length) {
              needClipPlace = true;
              for (const fx of c.effects) if (fx?.id) fxIds.add(fx.id);
            }
            if (c.transition?.id) trIds.add(c.transition.id);
            for (const sl of c.transitionSlices || []) if (sl?.id) trIds.add(sl.id);
            if (c.sequence?.tracks) visitTracks(c.sequence.tracks);
          }
        }
      };
      visitTracks(project.tracks);
      if (needBlend) this._program('blend', FULL_VS, BLEND_FS);
      if (needGrade) this._program('grade', FULL_VS, GRADE_FS);
      if (needClipPlace) this._program('clipfx-place', QUAD_VS, PLACE_FS);
      for (const id of fxIds) warmEffectProgram(this, id);
      for (const id of trIds) this._transitionProgram(id);
    } catch {
      /* headless or partial mock GL in unit tests */
    }
  }

  /** Drop textures not used for a while (sources that left the timeline). */
  _gcTextures() {
    if (this.frame % 120 !== 0) return;
    for (const [key, e] of this.textures) {
      if (this.frame - e.used > 240) {
        this.gl.deleteTexture(e.tex);
        this.textures.delete(key);
      }
    }
    sweepClipFx(this, 120);
    this.caches.sweep();
  }

  releaseTexture(key) {
    const e = this.textures.get(key);
    if (e) {
      this.gl.deleteTexture(e.tex);
      this.textures.delete(key);
    }
  }

  /** mat3 (column major) placing a unit quad at the layer's box in clip space. */
  _matrix(cx, cy, w, h, rotationDeg, skew = 0) {
    const W = this.projW;
    const H = this.projH;
    const a = (rotationDeg * Math.PI) / 180;
    const c = Math.cos(a);
    const s = Math.sin(a);
    const m = this._mat3 || (this._mat3 = new Float32Array(9));
    m[0] = (2 * w * c) / W;
    m[1] = (-2 * w * s) / H;
    m[2] = 0;
    m[3] = (2 * (h * s - skew * c)) / W;
    m[4] = (2 * (h * c + skew * s)) / H;
    m[5] = 0;
    m[6] = (2 * cx) / W - 1;
    m[7] = 1 - (2 * cy) / H;
    m[8] = 1;
    return m;
  }

  /** Fill `out` with the layer box in project pixels (zero-allocation). */
  _layerBox(layer, info, out) {
    const W = this.projW;
    const H = this.projH;
    let bw;
    let bh;
    if (layer.kind === 'media') {
      const crop = layer.crop || ZERO_CROP;
      const dimensions = layer.pictureSize || info || layer;
      const sw = (dimensions.width || layer.width) * (1 - crop.l - crop.r);
      const sh = (dimensions.height || layer.height) * (1 - crop.t - crop.b);
      const fit = Math.min(W / sw, H / sh);
      bw = sw * fit;
      bh = sh * fit;
    } else {
      bw = info?.projW || 100;
      bh = info?.projH || 100;
    }
    out.cx = W / 2 + layer.x * W;
    out.cy = H / 2 + layer.y * H;
    out.w = bw * layer.scale * (layer.sx ?? 1);
    out.h = bh * layer.scale * (layer.sy ?? 1);
    out.skew = layer.skew ? bh * layer.scale * layer.skew : 0;
    return out;
  }

  /** Layer box in project pixels. */
  layerBox(layer, info) {
    const out = { cx: 0, cy: 0, w: 0, h: 0 };
    (this._layerBox || Compositor.prototype._layerBox).call(this, layer, info, out);
    if (!layer.skew) delete out.skew;
    return out;
  }

  _setGrade(p, g, time) {
    for (let i = 0; i < GRADE_KEYS.length; i++) this._set(p, GRADE_UNIFORM_KEYS[i], g[GRADE_KEYS[i]]);
    this._set(p, 'u_mono', g.mono);
    this._set(p, 'u_splitAmount', g.splitAmount);
    this._set(p, 'u_shadowTint', g.shadowTint);
    this._set(p, 'u_highlightTint', g.highlightTint);
    this._set(p, 'u_time', time);
    // Lookup samplers live on their own units; they must never share unit 0 with u_tex.
    this._seti(p, 'u_curves', CURVES_UNIT);
    this._seti(p, 'u_lut', LUT_UNIT);
    const x = g.ext;
    this._seti(p, 'u_hslOn', x?.hsl ? 1 : 0);
    if (x?.hsl) {
      const loc = p.u.get('u_hsl');
      if (loc) this.gl.uniform3fv(loc, x.hsl);
    }
    this._seti(p, 'u_wheelsOn', x?.wheels ? 1 : 0);
    if (x?.wheels) {
      this._set(p, 'u_lift', x.wheels.lift);
      this._set(p, 'u_gamma', x.wheels.gamma);
      this._set(p, 'u_gain', x.wheels.gain);
      this._set(p, 'u_offset', x.wheels.offset);
    }
    const lut = x?.lut ? getLut(x.lut.id) : null;
    this._seti(p, 'u_curvesOn', x?.curves ? 1 : 0);
    this._seti(p, 'u_lutOn', lut ? 1 : 0);
    if (!x?.curves && !lut) return;
    const curvesTex = x.curves ? this._curvesTexture(x) : this.blankCurves;
    const lutTex = lut ? this._lutTexture(lut) : this.blankLut;
    if (lut) {
      this._set(p, 'u_lutSize', lut.size);
      this._set(p, 'u_lutMix', x.lut.mix);
      this._set(p, 'u_lutMin', lut.domainMin);
      this._set(p, 'u_lutMax', lut.domainMax);
    }
    this._bindLookups(curvesTex, lutTex);
  }

  /** Draw one visual layer into the bound target (premultiplied output). */
  _drawLayer(layer, time) {
    // Motion blur, noise reduction, relight and the clip's canvas fill (layer-extras.js).
    if (layer.extras && !layer.inner) return drawLayerWithExtras(this, layer, time);
    const info = this.resolve(layer);
    if (!info || !info.source) return false;
    let entry = this._texture(info);
    if (!entry) return false;
    // Object removal and enhance work on the source picture itself (source-fx.js).
    if (layer.removal || layer.enhance) {
      entry = processSource(this, layer, info, entry, time);
      this._invalidateGlState();
    }
    const gl = this.gl;
    const p = this._use(this._program('layer', QUAD_VS, LAYER_FS));
    const box = this._layerBox(layer, info, this._box || (this._box = { cx: 0, cy: 0, w: 0, h: 0, skew: 0 }));
    this._set(p, 'u_matrix', this._matrix(box.cx, box.cy, box.w, box.h, layer.rotation, box.skew));
    const crop = layer.kind === 'media' && layer.crop ? layer.crop : ZERO_CROP;
    this._set(p, 'u_uvRect', crop.l, crop.b, 1 - crop.l - crop.r, 1 - crop.t - crop.b);
    this._set(p, 'u_flip', layer.flipH ? 1 : 0, layer.flipV ? 1 : 0);
    this._set(p, 'u_opacity', layer.opacity);
    this._set(p, 'u_texel', 1 / Math.max(1, entry.w), 1 / Math.max(1, entry.h));
    this._set(p, 'u_blur', layer.blur > 0 ? layer.blur * 4 * Math.max(1, entry.w / 640) : 0);
    this._seti(p, 'u_premultiplied', 0);
    const g = layer.kind === 'media'
      ? gradeParamsInto(
          layer.adjust,
          layer.filter,
          layer.grade,
          this._gradeOut || (this._gradeOut = gradeParams(null, null)),
          this._shadowTint || (this._shadowTint = [0, 0, 0]),
          this._highlightTint || (this._highlightTint = [1, 1, 1]),
        )
      : NEUTRAL;
    this._setGrade(p, g, time);
    const ch = layer.chroma;
    this._seti(p, 'u_chroma', ch && ch.strength > 0 ? 1 : 0);
    if (ch) {
      this._set(p, 'u_keyColor', hexToRgbInto(ch.color, this._rgb || (this._rgb = [0, 0, 0])));
      this._set(p, 'u_keyStrength', ch.strength);
      this._set(p, 'u_keySpill', ch.spill || 0);
    }
    const cmp = this.retouchCompare;
    let cmpMode = 0;
    let cmpSplit = 0.5;
    if (cmp) {
      if (cmp.bypass) cmpMode = 1;
      else if (typeof cmp.split === 'number' && Number.isFinite(cmp.split)) {
        cmpMode = 2;
        cmpSplit = Math.min(1, Math.max(0, cmp.split));
      }
    }
    if (p.u.has('u_retouchCompare')) this._seti(p, 'u_retouchCompare', cmpMode);
    if (p.u.has('u_retouchSplit')) this._set(p, 'u_retouchSplit', cmpSplit);
    bindLayerMask(this, p, layer, box);
    const hasActiveRetouch = Boolean(layer.retouch && (retouchAmounts(layer.retouch) || skinFixAmounts(layer.retouch) || eyeFixAmounts(layer.retouch)));
    const hasActiveFace = Boolean(layer.faceShape && faceShapeAmounts(layer.faceShape));
    const hasActiveHair = Boolean(layer.hairColor && hairColorOn(layer.hairColor));
    const hasActiveBody = Boolean(layer.bodyShape && bodyShapeAmounts(layer.bodyShape));
    const hasActiveMakeup = Boolean(layer.makeup && makeupAmounts(layer.makeup));
    const touchedMatte = Boolean(layer.kind === 'media' && layer.clip && (
      layer.cutout || hasActiveRetouch || layer.colorTarget ||
      hasActiveFace || hasActiveHair || hasActiveBody || hasActiveMakeup
    ));
    bindLayerMatte(this, p, layer, info);
    if (touchedMatte) {
      // cutout/face/body helpers bind on units 7+ via raw gl.activeTexture and leave unit 0 active.
      this._activeUnit = 0;
      this._flipY = null;
      this._unpackAlign = null;
      if (this._bound2d) this._bound2d[0] = undefined;
    }
    this._bindTex(0, entry.tex);
    this._seti(p, 'u_tex', 0);
    gl.bindVertexArray(this.vao);
    this._draw();
    return true;
  }

  /** Transition program; a dissolve stands in (with one warning) if one fails to build. */
  _transitionProgram(id) {
    this.brokenTransitions ||= new Set();
    if (!this.brokenTransitions.has(id)) {
      try {
        return this._program(`tr:${id}`, FULL_VS, transitionShader(id));
      } catch (err) {
        this.brokenTransitions.add(id);
        console.warn(`Transition ${id} is unavailable:`, err?.message || err);
      }
    }
    return this._program('tr:mix', FULL_VS, transitionShader('mix'));
  }

  /** Draw a visual layer, through its own effect stack when it has one (see fx-render.js). */
  _drawVisual(layer, time) {
    return layer.effects?.length ? drawLayerWithEffects(this, layer, time) : this._drawLayer(layer, time);
  }

  _fullPass(p) {
    this.gl.bindVertexArray(this.vao);
    this._draw();
    return p;
  }

  /** Copy (blend) a texture over the bound target. */
  _copy(tex, opacity = 1) {
    const p = this._use(this._program('copy', FULL_VS, COPY_FS));
    this._bindTex(0, tex);
    this._seti(p, 'u_tex', 0);
    this._set(p, 'u_opacity', opacity);
    this._fullPass(p);
  }

  _blurInto(srcTex, a, b, radius) {
    const p = this._use(this._program('blur', FULL_VS, BLUR_FS));
    this._seti(p, 'u_tex', 0);
    let from = srcTex;
    for (let i = 0; i < 3; i++) {
      this._into(a);
      this._setBlend(false);
      this._bindTex(0, from);
      this._set(p, 'u_dir', radius / a.w, 0);
      this._fullPass(p);
      this._into(b);
      this._bindTex(0, a.tex);
      this._set(p, 'u_dir', 0, radius / a.h);
      this._fullPass(p);
      from = b.tex;
    }
    return b;
  }

  _background(layers, settings, time) {
    const gl = this.gl;
    const bg = settings.background || { type: 'color', color: '#000000' };
    const acc = this._target('acc0');
    this._into(acc);
    const rgb = hexToRgbInto(bg.color, this._rgb || (this._rgb = [0, 0, 0]));
    if (bg.type !== 'blur') {
      gl.clearColor(rgb[0], rgb[1], rgb[2], 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      return;
    }
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    // Blur the bottom-most media layer scaled to cover the frame.
    let first = null;
    for (let i = 0; i < layers.length; i++) {
      if (layers[i].kind === 'media') { first = layers[i]; break; }
    }
    if (!first) {
      for (let i = 0; i < layers.length; i++) {
        if (layers[i].kind === 'transition') { first = layers[i].from; break; }
      }
    }
    if (!first) return;
    const small = this._target('bgSmall', 0.25);
    this._into(small);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    this._setBlend(false);
    const info = this.resolve(first);
    if (!info?.source) return;
    const W = this.projW;
    const H = this.projH;
    const dimensions = first.pictureSize || info;
    const cover = Math.max(W / dimensions.width, H / dimensions.height);
    // No enhance either: sharpening a picture that is then blurred shows nothing, and at this
    // size it kept evicting the clip's own enhanced frame, which was then redone every frame.
    const fake = this._bgFake || (this._bgFake = {
      kind: 'media', x: 0, y: 0, rotation: 0, opacity: 1, blur: 0, scale: 1, sx: 1, sy: 1, skew: 0,
      masks: null, extras: null, enhance: null, crop: ZERO_CROP,
      cutout: null, retouch: null, colorTarget: null,
      faceShape: null, hairColor: null, bodyShape: null, makeup: null, effects: null,
    });
    Object.assign(fake, first);
    const fit = Math.min(W / dimensions.width, H / dimensions.height);
    fake.x = 0; fake.y = 0; fake.rotation = 0; fake.opacity = 1; fake.blur = 0;
    fake.scale = cover / fit; fake.sx = 1; fake.sy = 1; fake.skew = 0;
    fake.masks = null; fake.extras = null; fake.enhance = null; fake.crop = ZERO_CROP;
    fake.cutout = null; fake.retouch = null; fake.colorTarget = null;
    fake.faceShape = null; fake.hairColor = null; fake.bodyShape = null; fake.makeup = null;
    fake.effects = null;
    this._drawLayer(fake, time);
    const blurred = this._blurInto(small.tex, this._target('bgA', 0.25), this._target('bgB', 0.25), (1 + (bg.blur ?? 0.5) * 3) * this.pxScale);
    this._into(acc);
    this._setBlend(false);
    this._copy(blurred.tex);
  }

  _drawTransitionSide(target, layer, time) {
    const gl = this.gl;
    this._into(target);
    this._setBlend(false);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    this._setBlend(true);
    this._setBlendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    this._drawVisual(layer, time);
  }

  /**
   * Render a frame. layers come from scene.evaluate (bottom to top).
   * Returns false if the context is lost.
   */
  render(layers, { settings, time = 0 } = {}) {
    if (this.lost) return false;
    const gl = this.gl;
    this.frame++;
    gl.bindVertexArray(this.vao);
    gl.disable(gl.DEPTH_TEST);
    this._background(layers, settings, time);
    let acc = this._target('acc0');
    let alt = this._target('acc1');
    for (let i = 0; i < layers.length; i++) {
      const layer = layers[i];
      if (layer.kind === 'media' || layer.kind === 'text' || layer.kind === 'sticker' || layer.kind === 'avatar') {
        const mode = BLEND_MODE_INDEX[layer.blend] || 0;
        if (mode === 0) {
          this._into(acc);
          this._setBlend(true);
          this._setBlendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
          this._drawVisual(layer, time);
        } else {
          const tmp = this._target('layer');
          this._into(tmp);
          this._setBlend(false);
          gl.clearColor(0, 0, 0, 0);
          gl.clear(gl.COLOR_BUFFER_BIT);
          this._setBlend(true);
          this._setBlendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
          this._drawVisual(layer, time);
          this._setBlend(false);
          this._into(alt);
          const p = this._use(this._program('blend', FULL_VS, BLEND_FS));
          this._bindTex(0, acc.tex);
          this._bindTex(1, tmp.tex);
          this._seti(p, 'u_dst', 0);
          this._seti(p, 'u_src', 1);
          this._seti(p, 'u_mode', mode);
          this._fullPass(p);
          const t = acc; acc = alt; alt = t;
        }
      } else if (layer.kind === 'transition') {
        const ta = this._target('trA');
        const tb = this._target('trB');
        this._drawTransitionSide(ta, layer.from, time);
        this._drawTransitionSide(tb, layer.to, time);
        this._into(acc);
        this._setBlend(true);
        this._setBlendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        const p = this._use(this._transitionProgram(layer.id));
        this._bindTex(0, ta.tex);
        this._bindTex(1, tb.tex);
        this._seti(p, 'u_from', 0);
        this._seti(p, 'u_to', 1);
        this._set(p, 'u_progress', layer.progress);
        this._set(p, 'u_res', this.width, this.height);
        this._set(p, 'u_px', this.pxScale);
        this._fullPass(p);
      } else if (layer.kind === 'filter' || layer.kind === 'adjust') {
        this._into(alt);
        this._setBlend(false);
        const p = this._use(this._program('grade', FULL_VS, GRADE_FS));
        const g = layer.kind === 'filter'
          ? gradeParamsInto(
              null,
              { id: layer.filter, intensity: layer.intensity },
              null,
              this._gradeOut || (this._gradeOut = gradeParams(null, null)),
              this._shadowTint || (this._shadowTint = [0, 0, 0]),
              this._highlightTint || (this._highlightTint = [1, 1, 1]),
            )
          : gradeParamsInto(
              layer.adjust,
              null,
              layer.grade,
              this._gradeOut || (this._gradeOut = gradeParams(null, null)),
              this._shadowTint || (this._shadowTint = [0, 0, 0]),
              this._highlightTint || (this._highlightTint = [1, 1, 1]),
            );
        this._setGrade(p, g, time);
        this._set(p, 'u_mix', 1);
        this._set(p, 'u_texel', 1 / acc.w, 1 / acc.h);
        this._set(p, 'u_px', this.pxScale);
        this._bindTex(0, acc.tex);
        this._seti(p, 'u_tex', 0);
        this._fullPass(p);
        const t = acc; acc = alt; alt = t;
      } else if (layer.kind === 'effect') {
        const duration = layer.duration ?? layer.clip?.duration ?? 0;
        const timing = this._fxTiming || (this._fxTiming = { time: 0, duration: 0 });
        timing.time = layer.local / 1e6;
        timing.duration = duration / 1e6;
        if (effectPass(this, layer.effect, layer.params, acc, alt, timing)) {
          const t = acc; acc = alt; alt = t;
        }
      }
    }
    // Present.
    this._into(null);
    this._setBlend(false);
    this._copy(acc.tex);
    this._gcTextures();
    return true;
  }

  /**
   * RGBA8 pixels of the last rendered frame (top row first). Call in the same
   * task as render(): without preserveDrawingBuffer the canvas is cleared
   * once it has been shown.
   */
  readPixels() {
    const gl = this.gl;
    const w = this.width;
    const hgt = this.height;
    const raw = new Uint8Array(w * hgt * 4);
    this._boundFb = null;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.readPixels(0, 0, w, hgt, gl.RGBA, gl.UNSIGNED_BYTE, raw);
    // GL rows run bottom-up.
    const out = new Uint8ClampedArray(raw.length);
    const row = w * 4;
    for (let y = 0; y < hgt; y++) out.set(raw.subarray((hgt - 1 - y) * row, (hgt - y) * row), y * row);
    return { width: w, height: hgt, data: out };
  }

  dispose() {
    const gl = this.gl;
    this._freeTargets();
    freeClipFx(this);
    this.caches.dispose();
    for (const e of [...this.curveTextures.values(), ...this.lutTextures.values()]) gl.deleteTexture(e.tex);
    this.curveTextures.clear();
    this.lutTextures.clear();
    for (const e of this.textures.values()) gl.deleteTexture(e.tex);
    this.textures.clear();
    for (const p of this.programs.values()) gl.deleteProgram(p.prog);
    this.programs.clear();
    if (this.canvas?.removeEventListener) {
      if (this._onContextLost) this.canvas.removeEventListener('webglcontextlost', this._onContextLost);
      if (this._onContextRestored) this.canvas.removeEventListener('webglcontextrestored', this._onContextRestored);
    }
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
}
