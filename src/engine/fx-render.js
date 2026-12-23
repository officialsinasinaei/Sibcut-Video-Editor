/**
 * Effect rendering for the compositor: one full-frame effect pass (effect
 * tracks and clip stacks share it) and per-clip effect stacks.
 *
 * A clip with effects is drawn untransformed into its own buffer (its size on
 * screen, bucketed so animated scale does not reallocate every frame), the
 * effects run there in order, then the result is placed on the canvas with
 * the clip's position, scale, rotation, opacity and animation blur. Effects
 * therefore move with the clip, and blend modes and transitions see the
 * finished clip.
 */
import { poseMatrix, inverse, multiply, axes } from '../lib/geometry.js';
import * as shaders from './shaders.js';
import { FULL_VS, QUAD_VS, PLACE_FS, effectShader } from './shaders.js';
import { effectIsOff, effectParamDefs } from '../model/effect-params.js';
import { isBodyEffect } from '../model/body-effects.js';
import { bindPersonMatte, MATTE_UNIT } from './cutout.js';
import { drawClipCanvas } from './layer-extras.js';

const failed = new Set();
const UNIFORM_NAMES = new Map();
const SINGLE_KEYS = new Map();
const SUB_KEYS = new Map();
const HEX_RE = /^#[0-9a-f]{6}$/i;
const HEX_RGB_CACHE = new Map();
const PYR_SLOTS = ['pyr0', 'pyr1', 'pyr2', 'pyr3'];
const _pyrTargets = [null, null, null, null];
const _fxRgb = [0, 0, 0];
const _defaultTiming = { time: 0, duration: 0 };
const _timing = { time: 0, duration: 0 };
const _zeroCrop = { l: 0, t: 0, r: 0, b: 0 };
const _personOut = { tex: null, rect: new Float32Array(4), flip: [0, 0], texel: [0, 0] };
const _fxBox = { cx: 0, cy: 0, w: 0, h: 0, skew: 0 };
const _innerLayer = {
  kind: 'media', clip: null, asset: null, track: null,
  x: 0, y: 0, scale: 1, sx: 1, sy: 1, skew: 0, rotation: 0, opacity: 1, blur: 0,
  width: 0, height: 0, pictureSize: null,
  crop: null, flipH: false, flipV: false, blend: 'normal',
  adjust: null, filter: null, grade: null, chroma: null,
  masks: null, maskSpace: null, maskUse: null,
  cutout: null, retouch: null, colorTarget: null, removal: null, enhance: null,
  faceShape: null, hairColor: null, bodyShape: null, makeup: null,
  extras: null, effects: null, fxTime: 0, fxDur: 0, inner: false,
  text: null, sticker: null, avatar: null,
  sourceTime: 0, held: false, playbackRate: 1, local: 0, duration: 0,
};
const _innerExtras = { motion: null, denoise: null, relight: null };
const _motionScratch = [];
let _fixedInfo = null;
const _fixedResolve = () => _fixedInfo;

function parseFxRgb(v, def) {
  const s = typeof v === 'string' ? v : String(v);
  const valid = HEX_RE.test(s);
  const key = valid ? s : def;
  let cached = HEX_RGB_CACHE.get(key);
  if (cached) return cached;
  const n = parseInt(String(key).slice(1), 16);
  const rgb = [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  if (HEX_RGB_CACHE.size < 256) {
    HEX_RGB_CACHE.set(key, rgb);
    return rgb;
  }
  _fxRgb[0] = rgb[0];
  _fxRgb[1] = rgb[1];
  _fxRgb[2] = rgb[2];
  return _fxRgb;
}

function fillInnerLayer(layer, extras) {
  _innerLayer.kind = layer.kind;
  _innerLayer.clip = layer.clip ?? null;
  _innerLayer.asset = layer.asset ?? null;
  _innerLayer.track = layer.track ?? null;
  _innerLayer.x = 0;
  _innerLayer.y = 0;
  _innerLayer.scale = 1;
  _innerLayer.sx = 1;
  _innerLayer.sy = 1;
  _innerLayer.skew = 0;
  _innerLayer.rotation = 0;
  _innerLayer.opacity = 1;
  _innerLayer.blur = 0;
  _innerLayer.width = layer.width ?? 0;
  _innerLayer.height = layer.height ?? 0;
  _innerLayer.pictureSize = layer.pictureSize ?? null;
  _innerLayer.crop = layer.crop ?? null;
  _innerLayer.flipH = layer.flipH ?? false;
  _innerLayer.flipV = layer.flipV ?? false;
  _innerLayer.blend = layer.blend ?? 'normal';
  _innerLayer.adjust = layer.adjust ?? null;
  _innerLayer.filter = layer.filter ?? null;
  _innerLayer.grade = layer.grade ?? null;
  _innerLayer.chroma = layer.chroma ?? null;
  _innerLayer.masks = layer.masks ?? null;
  _innerLayer.maskSpace = layer.maskSpace ?? null;
  _innerLayer.maskUse = layer.maskUse ?? null;
  _innerLayer.cutout = layer.cutout ?? null;
  _innerLayer.retouch = layer.retouch ?? null;
  _innerLayer.colorTarget = layer.colorTarget ?? null;
  _innerLayer.removal = layer.removal ?? null;
  _innerLayer.enhance = layer.enhance ?? null;
  _innerLayer.faceShape = layer.faceShape ?? null;
  _innerLayer.hairColor = layer.hairColor ?? null;
  _innerLayer.bodyShape = layer.bodyShape ?? null;
  _innerLayer.makeup = layer.makeup ?? null;
  _innerLayer.extras = extras;
  _innerLayer.effects = layer.effects ?? null;
  _innerLayer.fxTime = layer.fxTime ?? 0;
  _innerLayer.fxDur = layer.fxDur ?? 0;
  _innerLayer.inner = Boolean(layer.inner);
  _innerLayer.text = layer.text ?? null;
  _innerLayer.sticker = layer.sticker ?? null;
  _innerLayer.avatar = layer.avatar ?? null;
  _innerLayer.sourceTime = layer.sourceTime ?? 0;
  _innerLayer.held = layer.held ?? false;
  _innerLayer.playbackRate = layer.playbackRate ?? 1;
  _innerLayer.local = layer.local ?? 0;
  _innerLayer.duration = layer.duration ?? 0;
  return _innerLayer;
}

function uniformName(key) {
  let name = UNIFORM_NAMES.get(key);
  if (!name) {
    name = `u_${key}`;
    UNIFORM_NAMES.set(key, name);
  }
  return name;
}

function subProgramKey(id, suffix) {
  let byId = SUB_KEYS.get(id);
  if (!byId) {
    byId = new Map();
    SUB_KEYS.set(id, byId);
  }
  let k = byId.get(suffix);
  if (!k) {
    k = `fx:${id}:${suffix}`;
    byId.set(suffix, k);
  }
  return k;
}

function applyEffectUniforms(comp, p, id, params) {
  const defs = effectParamDefs(id);
  for (let i = 0; i < defs.length; i++) {
    const d = defs[i];
    const uName = uniformName(d.key);
    const v = params?.[d.key] ?? d.def;
    if (d.type === 'color') {
      comp._set(p, uName, parseFxRgb(v, d.def));
    } else {
      const num = Number(v);
      const n = Number.isFinite(num) ? num : d.def;
      comp._set(p, uName, d.raw ? n : n / 100);
    }
  }
}

function bindPersonUniforms(comp, p, person, tex0, tex1 = null) {
  comp._bindTex(MATTE_UNIT, person.tex);
  comp._seti(p, 'u_person', MATTE_UNIT);
  comp._set(p, 'u_personRect', person.rect);
  comp._set(p, 'u_personFlip', person.flip[0], person.flip[1]);
  comp._set(p, 'u_personTexel', person.texel[0], person.texel[1]);
  comp._bindTex(0, tex0);
  if (tex1) comp._bindTex(1, tex1);
}

/** Lazily compiled effect program; null (and one warning) if it fails to build. */
function fxProgram(comp, id) {
  if (failed.has(id)) return null;
  const fs = effectShader(id);
  if (!fs) return null;
  let key = SINGLE_KEYS.get(id);
  if (!key) {
    key = `fx:${id}`;
    SINGLE_KEYS.set(id, key);
  }
  try {
    return comp._program(key, FULL_VS, fs);
  } catch (err) {
    failed.add(id);
    console.warn(`Effect ${id} is unavailable:`, err?.message || err);
    return null;
  }
}

function fxSubProgram(comp, cacheKey, fs) {
  if (failed.has(cacheKey)) return null;
  try {
    return comp._program(cacheKey, FULL_VS, fs);
  } catch (err) {
    failed.add(cacheKey);
    console.warn(`Effect ${cacheKey} is unavailable:`, err?.message || err);
    return null;
  }
}

function runPassChain(comp, id, params, src, dst, timing, person, passes) {
  const gl = comp.gl;
  const n = passes.length;
  if (n === 0) return false;
  let prev = null;
  for (let i = 0; i < n; i++) {
    const pass = passes[i];
    const isLast = i === n - 1;
    const scale = pass.scale ?? 1;
    const target = isLast
      ? dst
      : poolTarget(
          comp,
          (i & 1) ? 'pp1' : 'pp0',
          Math.max(2, Math.round(src.w * scale)),
          Math.max(2, Math.round(src.h * scale)),
          !!pass.float,
        );
    const prog = fxSubProgram(comp, subProgramKey(id, pass.key || i), pass.fs);
    if (!prog) return false;
    comp._into(target);
    gl.disable(gl.BLEND);
    const p = comp._use(prog);
    const inputMode = pass.input || (i === 0 ? 'src' : 'prev');
    let tex0;
    let tex1 = null;
    if (inputMode === 'both') {
      tex0 = src.tex;
      const aux = prev || src;
      tex1 = aux.tex;
      comp._bindTex(0, tex0);
      comp._seti(p, 'u_tex', 0);
      comp._set(p, 'u_texel', 1 / src.w, 1 / src.h);
      comp._bindTex(1, tex1);
      comp._seti(p, 'u_aux', 1);
      comp._seti(p, 'u_blurTex', 1);
      comp._set(p, 'u_auxTexel', 1 / aux.w, 1 / aux.h);
      comp._set(p, 'u_blurTexel', 1 / aux.w, 1 / aux.h);
    } else {
      const inp = inputMode === 'src' || !prev ? src : prev;
      tex0 = inp.tex;
      comp._bindTex(0, tex0);
      comp._seti(p, 'u_tex', 0);
      comp._set(p, 'u_texel', 1 / inp.w, 1 / inp.h);
    }
    comp._set(p, 'u_res', target.w, target.h);
    comp._set(p, 'u_px', comp.pxScale);
    comp._set(p, 'u_time', timing.time);
    comp._set(p, 'u_dur', timing.duration);
    comp._seti(p, 'u_pass', i);
    comp._seti(p, 'u_passCount', n);
    applyEffectUniforms(comp, p, id, params);
    if (person) bindPersonUniforms(comp, p, person, tex0, tex1);
    comp._fullPass(p);
    prev = target;
  }
  return true;
}

function runPyramid(comp, id, params, src, dst, timing, person, multi) {
  const gl = comp.gl;
  const downFs = multi.down || shaders.KAWASE_DOWN_FS;
  const upFs = multi.up || shaders.KAWASE_UP_FS;
  if (!downFs || !upFs) return false;
  const downProg = fxSubProgram(comp, multi.down ? subProgramKey(id, 'down') : 'fx:kawase-down', downFs);
  const upProg = fxSubProgram(comp, multi.up ? subProgramKey(id, 'up') : 'fx:kawase-up', upFs);
  if (!downProg || !upProg) return false;

  const preFs = multi.thresholdFs || multi.prefilter || null;
  const compFs = multi.compositeFs || multi.composite || null;
  const preProg = preFs ? fxSubProgram(comp, subProgramKey(id, 'pre'), preFs) : null;
  const compProg = compFs ? fxSubProgram(comp, subProgramKey(id, 'comp'), compFs) : null;
  if ((preFs && !preProg) || (compFs && !compProg)) return false;

  const rawLevels = typeof multi.levels === 'function' ? multi.levels(params, comp.pxScale) : (multi.levels ?? 3);
  const levels = Math.max(1, Math.min(4, Math.round(rawLevels)));
  const offset = typeof multi.offset === 'function' ? multi.offset(params, comp.pxScale) : (multi.offset ?? 1);
  const useFloat = !!multi.float;

  let pw = src.w;
  let ph = src.h;
  for (let i = 0; i < levels; i++) {
    pw = Math.max(2, pw >> 1);
    ph = Math.max(2, ph >> 1);
    _pyrTargets[i] = poolTarget(comp, PYR_SLOTS[i], pw, ph, useFloat);
  }

  // Pass 0: src -> half-res level 0 (prefilter/threshold or first Dual-Kawase downsample).
  const t0 = _pyrTargets[0];
  comp._into(t0);
  gl.disable(gl.BLEND);
  if (preProg) {
    const p = comp._use(preProg);
    comp._bindTex(0, src.tex);
    comp._seti(p, 'u_tex', 0);
    comp._set(p, 'u_texel', 1 / src.w, 1 / src.h);
    comp._set(p, 'u_res', t0.w, t0.h);
    comp._set(p, 'u_px', comp.pxScale);
    comp._set(p, 'u_time', timing.time);
    comp._set(p, 'u_dur', timing.duration);
    comp._set(p, 'u_offset', offset);
    applyEffectUniforms(comp, p, id, params);
    if (person) bindPersonUniforms(comp, p, person, src.tex);
    comp._fullPass(p);
  } else {
    const p = comp._use(downProg);
    comp._bindTex(0, src.tex);
    comp._seti(p, 'u_tex', 0);
    comp._set(p, 'u_texel', 1 / src.w, 1 / src.h);
    comp._set(p, 'u_res', t0.w, t0.h);
    comp._set(p, 'u_px', comp.pxScale);
    comp._set(p, 'u_offset', offset);
    comp._fullPass(p);
  }

  // Downsample pyramid: level i-1 -> level i.
  for (let i = 1; i < levels; i++) {
    const prev = _pyrTargets[i - 1];
    const cur = _pyrTargets[i];
    comp._into(cur);
    const p = comp._use(downProg);
    comp._bindTex(0, prev.tex);
    comp._seti(p, 'u_tex', 0);
    comp._set(p, 'u_texel', 1 / prev.w, 1 / prev.h);
    comp._set(p, 'u_res', cur.w, cur.h);
    comp._set(p, 'u_px', comp.pxScale);
    comp._set(p, 'u_offset', offset);
    comp._fullPass(p);
  }

  // Upsample pyramid: level i+1 -> level i.
  for (let i = levels - 2; i >= 0; i--) {
    const prev = _pyrTargets[i + 1];
    const cur = _pyrTargets[i];
    comp._into(cur);
    const p = comp._use(upProg);
    comp._bindTex(0, prev.tex);
    comp._seti(p, 'u_tex', 0);
    comp._set(p, 'u_texel', 1 / prev.w, 1 / prev.h);
    comp._set(p, 'u_res', cur.w, cur.h);
    comp._set(p, 'u_px', comp.pxScale);
    comp._set(p, 'u_offset', offset);
    comp._fullPass(p);
  }

  // Final pass into dst: composite(src, pyr[0]) or direct upsample(pyr[0] -> dst).
  comp._into(dst);
  if (compProg) {
    const p = comp._use(compProg);
    comp._bindTex(0, src.tex);
    comp._seti(p, 'u_tex', 0);
    comp._set(p, 'u_texel', 1 / src.w, 1 / src.h);
    comp._bindTex(1, t0.tex);
    comp._seti(p, 'u_blurTex', 1);
    comp._seti(p, 'u_aux', 1);
    comp._set(p, 'u_blurTexel', 1 / t0.w, 1 / t0.h);
    comp._set(p, 'u_auxTexel', 1 / t0.w, 1 / t0.h);
    comp._set(p, 'u_res', dst.w, dst.h);
    comp._set(p, 'u_px', comp.pxScale);
    comp._set(p, 'u_time', timing.time);
    comp._set(p, 'u_dur', timing.duration);
    comp._set(p, 'u_offset', offset);
    applyEffectUniforms(comp, p, id, params);
    if (person) bindPersonUniforms(comp, p, person, src.tex, t0.tex);
    comp._fullPass(p);
  } else {
    const p = comp._use(upProg);
    comp._bindTex(0, t0.tex);
    comp._seti(p, 'u_tex', 0);
    comp._set(p, 'u_texel', 1 / t0.w, 1 / t0.h);
    comp._set(p, 'u_res', dst.w, dst.h);
    comp._set(p, 'u_px', comp.pxScale);
    comp._set(p, 'u_offset', offset);
    comp._fullPass(p);
  }
  return true;
}

/**
 * Run one effect from src into dst (both { fb, tex, w, h }). Returns false
 * when nothing was drawn (effect off at these params, unknown, or broken),
 * in which case dst is untouched and src still holds the picture.
 */
export function effectPass(comp, id, params, src, dst, timing = _defaultTiming, person = null) {
  if (effectIsOff(id, params)) return false;
  // Body effects need the clip's person matte (only in a clip's own stack).
  if (isBodyEffect(id) && !person) return false;
  const multi = shaders.multiPassEffect?.(id);
  if (multi && typeof comp.gl?.createTexture === 'function') {
    if (multi.passes) return runPassChain(comp, id, params, src, dst, timing, person, multi.passes);
    return runPyramid(comp, id, params, src, dst, timing, person, multi);
  }
  const prog = fxProgram(comp, id);
  if (!prog) return false;
  const gl = comp.gl;
  comp._into(dst);
  gl.disable(gl.BLEND);
  const p = comp._use(prog);
  comp._bindTex(0, src.tex);
  comp._seti(p, 'u_tex', 0);
  comp._set(p, 'u_texel', 1 / src.w, 1 / src.h);
  comp._set(p, 'u_res', src.w, src.h);
  comp._set(p, 'u_px', comp.pxScale);
  comp._set(p, 'u_time', timing.time);
  comp._set(p, 'u_dur', timing.duration);
  applyEffectUniforms(comp, p, id, params);
  if (person) bindPersonUniforms(comp, p, person, src.tex);
  comp._fullPass(p);
  return true;
}

/* Buffers for clip effects, pooled by size --------------------------------- */

function makeTarget(comp, w, h, float) {
  const gl = comp.gl;
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texStorage2D(gl.TEXTURE_2D, 1, float ? gl.RGBA16F : gl.RGBA8, w, h);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  const fb = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  comp._invalidateGlState?.();
  return { fb, tex, w, h, used: 0 };
}

/**
 * A pooled render target of w x h for a slot (RGBA8, or half float with
 * float: true, which needs EXT_color_buffer_float). Also used by the
 * slow motion passes (slow-motion.js).
 */
export function poolTarget(comp, slot, w, h, float = false) {
  const pool = (comp.clipFxPool ||= new Map());
  const bySlot = (comp._poolBySlot ||= new Map());
  let bySize = bySlot.get(slot);
  if (!bySize) {
    bySize = new Map();
    bySlot.set(slot, bySize);
  }
  const dimKey = (w * 65536 + h) * 2 + (float ? 1 : 0);
  let t = bySize.get(dimKey);
  if (!t) {
    // Drop buffers nobody used for a while (clips that left, old sizes).
    for (const [k, e] of pool) {
      if (comp.frame - e.used > 90) {
        comp.gl.deleteFramebuffer(e.fb);
        comp.gl.deleteTexture(e.tex);
        pool.delete(k);
        const sMap = bySlot.get(e._slot);
        if (sMap) sMap.delete(e._dimKey);
      }
    }
    t = makeTarget(comp, w, h, float);
    t._slot = slot;
    t._dimKey = dimKey;
    bySize.set(dimKey, t);
    pool.set(`${slot}:${w}x${h}${float ? 'f' : ''}`, t);
  }
  t.used = comp.frame;
  return t;
}

/** Drop pooled FBO targets unused for longer than `maxAge` frames. */
export function sweepClipFx(comp, maxAge = 120) {
  const pool = comp.clipFxPool;
  const bySlot = comp._poolBySlot;
  if (!pool) return;
  for (const [k, e] of pool) {
    if (comp.frame - e.used > maxAge) {
      comp.gl.deleteFramebuffer(e.fb);
      comp.gl.deleteTexture(e.tex);
      pool.delete(k);
      const sMap = bySlot?.get(e._slot);
      if (sMap) sMap.delete(e._dimKey);
    }
  }
}

/** Pre-compile GLSL shader programs for an effect (single or multi-pass) without rendering. */
export function warmEffectProgram(comp, id) {
  if (!id || failed.has(id)) return;
  const multi = shaders.multiPassEffect?.(id);
  if (multi && typeof comp.gl?.createTexture === 'function') {
    if (multi.passes) {
      for (let i = 0; i < multi.passes.length; i++) {
        const pass = multi.passes[i];
        fxSubProgram(comp, subProgramKey(id, pass.key || i), pass.fs);
      }
      return;
    }
    const downFs = multi.down || shaders.KAWASE_DOWN_FS;
    const upFs = multi.up || shaders.KAWASE_UP_FS;
    if (downFs) fxSubProgram(comp, multi.down ? subProgramKey(id, 'down') : 'fx:kawase-down', downFs);
    if (upFs) fxSubProgram(comp, multi.up ? subProgramKey(id, 'up') : 'fx:kawase-up', upFs);
    const preFs = multi.thresholdFs || multi.prefilter || null;
    const compFs = multi.compositeFs || multi.composite || null;
    if (preFs) fxSubProgram(comp, subProgramKey(id, 'pre'), preFs);
    if (compFs) fxSubProgram(comp, subProgramKey(id, 'comp'), compFs);
    return;
  }
  fxProgram(comp, id);
}

/** Free the clip effect buffers (dispose, context loss). */
export function freeClipFx(comp, { lost = false } = {}) {
  const pool = comp.clipFxPool;
  if (!pool) return;
  if (!lost) {
    for (const e of pool.values()) {
      comp.gl.deleteFramebuffer(e.fb);
      comp.gl.deleteTexture(e.tex);
    }
  }
  comp.clipFxPool = null;
  comp._poolBySlot = null;
}

/** The person matte of a media layer, mapped to its effect buffer, or null. */
function personFor(comp, layer, info) {
  if (layer.kind !== 'media' || !layer.clip) return null;
  const t = bindPersonMatte(comp, layer, info);
  if (!t) return null;
  const c = layer.crop || _zeroCrop;
  const rw = Math.max(0.05, 1 - c.l - c.r);
  const rh = Math.max(0.05, 1 - c.t - c.b);
  _personOut.tex = t.tex;
  _personOut.rect[0] = c.l;
  _personOut.rect[1] = c.b;
  _personOut.rect[2] = rw;
  _personOut.rect[3] = rh;
  _personOut.flip[0] = layer.flipH ? 1 : 0;
  _personOut.flip[1] = layer.flipV ? 1 : 0;
  _personOut.texel[0] = 1 / t.mw / rw;
  _personOut.texel[1] = 1 / t.mh / rh;
  return _personOut;
}

/** Scale steps of 2^(1/2) so animated zooms reuse buffers. */
const bucket = (s) => 2 ** (Math.ceil(Math.log2(Math.max(1e-3, s)) * 2) / 2);

/**
 * The layer's extras for drawing it untransformed in its own buffer: motion
 * blur samples (places on the frame) become places relative to the layer, so
 * the transform is applied once, when the buffer is placed.
 */
function innerExtras(layer, W, H, natW, natH) {
  const src = layer.extras;
  if (!src) return src;
  // The canvas fill is behind the clip, on the frame (drawLayerWithEffects draws it there).
  const hasOther = Boolean(src.motion || src.denoise || src.relight);
  if (!hasOther) {
    if (!src.canvas) {
      for (const k in src) { if (k !== 'canvas') return src; }
    }
    return null;
  }
  if (!src.canvas && !src.motion) return src;
  let motionOut = null;
  if (src.motion) {
    const inv = inverse(poseMatrix(layer, false));
    if (inv) {
      const srcMotion = src.motion;
      _motionScratch.length = srcMotion.length;
      for (let i = 0; i < srcMotion.length; i++) {
        const m = srcMotion[i];
        const dx = (m.x - layer.x) * W;
        const dy = (m.y - layer.y) * H;
        const a = axes(multiply(inv, poseMatrix(m, false)));
        let slot = _motionScratch[i];
        if (!slot) {
          slot = { x: 0, y: 0, scale: 1, sx: 1, sy: 1, rotation: 0 };
          _motionScratch[i] = slot;
        }
        slot.x = (inv[0] * dx + inv[2] * dy) / natW;
        slot.y = (inv[1] * dx + inv[3] * dy) / natH;
        slot.scale = 1;
        slot.sx = a.sx;
        slot.sy = a.sy;
        slot.rotation = a.rotation;
      }
      motionOut = _motionScratch;
    }
  }
  _innerExtras.motion = motionOut;
  _innerExtras.denoise = src.denoise ?? null;
  _innerExtras.relight = src.relight ?? null;
  return _innerExtras;
}

/**
 * Draw a visual layer that carries layer.effects into the target bound by
 * the caller (blending premultiplied over it). Falls back to a plain draw
 * when the layer has no effects.
 */
export function drawLayerWithEffects(comp, layer, time) {
  const list = layer.effects;
  if (!list?.length) return comp._drawLayer(layer, time);
  const info = comp.resolve(layer);
  if (!info || !info.source) return false;
  const box = comp._layerBox ? comp._layerBox(layer, info, _fxBox) : comp.layerBox(layer, info);
  const bx = box.cx;
  const by = box.cy;
  const bw = box.w;
  const bh = box.h;
  const bskew = box.skew || 0;
  const scale = Math.abs(layer.scale);
  if (!(scale > 1e-4) || !(bw > 0) || !(bh > 0)) return false;
  // The clip's own size, before its scale and its separate width and height scales: those
  // are applied once, when the buffer is placed (step 3).
  const ax = Math.abs(layer.sx ?? 1) || 1;
  const ay = Math.abs(layer.sy ?? 1) || 1;
  const natW = bw / (scale * ax);
  const natH = bh / (scale * ay);
  // Buffer size: the clip's size on screen (in output pixels), bucketed and capped.
  const k = comp.width / comp.projW;
  let sz = bucket(scale) * k;
  const cap = (2 * Math.max(comp.width, comp.height)) / Math.max(natW, natH);
  sz = Math.min(sz, cap);
  const w = Math.max(2, Math.round(natW * sz));
  const h = Math.max(2, Math.round(natH * sz));
  const gl = comp.gl;
  const back = comp.bound ?? null;
  let cur = poolTarget(comp, 'a', w, h);
  let other = poolTarget(comp, 'b', w, h);

  // The clip's canvas fills the frame behind it. Drawn inside the clip's buffer it covered
  // only the clip, moved and turned with it, and took its effects.
  if (layer.extras?.canvas) drawClipCanvas(comp, layer, layer.extras.canvas, time, back);

  // 1. The clip's own pixels (crop, color, mask, chroma key), untransformed.
  comp._into(cur);
  gl.disable(gl.BLEND);
  gl.clearColor(0, 0, 0, 0);
  gl.clear(gl.COLOR_BUFFER_BIT);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  const savedProjW = comp.projW;
  const savedProjH = comp.projH;
  const savedResolve = comp.resolve;
  comp.projW = natW;
  comp.projH = natH;
  _fixedInfo = info;
  comp.resolve = _fixedResolve;
  fillInnerLayer(layer, innerExtras(layer, savedProjW, savedProjH, natW, natH));
  let ok;
  try {
    ok = comp._drawLayer(_innerLayer, time);
  } finally {
    comp.projW = savedProjW;
    comp.projH = savedProjH;
    comp.resolve = savedResolve;
    _fixedInfo = null;
  }
  if (!ok) {
    comp._into(back);
    return false;
  }

  // 2. The effect stack, ping-ponging between the two buffers.
  _timing.time = (layer.fxTime || 0) / 1e6;
  _timing.duration = (layer.fxDur || 0) / 1e6;
  let hasBody = false;
  for (let i = 0; i < list.length; i++) {
    if (isBodyEffect(list[i].id)) { hasBody = true; break; }
  }
  const person = hasBody ? personFor(comp, layer, info) : null;
  for (let i = 0; i < list.length; i++) {
    const fx = list[i];
    if (effectPass(comp, fx.id, fx.params, cur, other, _timing, person)) {
      const tmp = cur; cur = other; other = tmp;
    }
  }

  // 3. Place the result with the clip's transform.
  comp._into(back);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  const p = comp._use(comp._program('clipfx-place', QUAD_VS, PLACE_FS));
  comp._set(p, 'u_matrix', comp._matrix(bx, by, bw, bh, layer.rotation, bskew));
  comp._set(p, 'u_uvRect', 0, 0, 1, 1);
  comp._set(p, 'u_flip', 0, 0);
  comp._set(p, 'u_opacity', layer.opacity);
  comp._set(p, 'u_texel', 1 / w, 1 / h);
  // Sized as at the project's own resolution, so the preview blurs as much as the export.
  comp._set(p, 'u_blur', layer.blur > 0 ? layer.blur * 4 * Math.max(1, w / k / 640) * k : 0);
  comp._bindTex(0, cur.tex);
  comp._seti(p, 'u_tex', 0);
  gl.bindVertexArray(comp.vao);
  comp._draw();
  return true;
}
