/**
 * Source-space retouch, blemish, face-fix, makeup, and hair recolor passes.
 * Executed via poolTarget before LAYER_FS when retouch/face tools are active
 * and compositor.bypassRetouch is false.
 */
import { FULL_VS } from './shaders.js';
import { RETOUCH_LF_FS, RETOUCH_COMBINE_FS, RETOUCH_FACE_FS } from './retouch-shaders.js';
import { poolTarget } from './fx-render.js';
import { bindPersonMatte, MATTE_UNIT } from './cutout.js';
import {
  getFaceData, HairCache, rawTexture,
  FACE_MASK_UNIT, HAIR_UNIT, MAKEUP_UNIT, SCULPT_UNIT,
} from './face-render.js';
import { faceWidth, spotRadius } from './face-geometry.js';
import { retouchAmounts, skinFixAmounts, makeupAmounts, hairColorOn } from '../model/retouch.js';

const hexRgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);

/**
 * Resolution-independent kernel radii in source pixels.
 * Parameterized in face-width units when landmarks are available, or
 * unclamped (srcH / 1080.0) normalized source units so proxy previews
 * match 4K exports.
 */
export function retouchKernelScale(srcH, faceW = 0) {
  if (faceW > 0) {
    const lfRadius = faceW * 0.022;
    return {
      lfStepPx: lfRadius / 4,
      evenStepPx: faceW * 0.055,
      spotR: spotRadius(faceW),
    };
  }
  const norm = Math.max(1, srcH) / 1080.0;
  return {
    lfStepPx: (norm * 6.0) / 4,
    evenStepPx: norm * 18.0,
    spotR: norm * 4.0,
  };
}

function drawPass(comp, key, fs, target, uniforms, textures) {
  comp._into(target);
  const p = comp._use(comp._program(key, FULL_VS, fs));
  for (let i = 0; i < textures.length; i++) {
    const [name, unit, tex] = textures[i];
    comp._bindTex(unit, tex);
    comp._seti(p, name, unit);
  }
  for (const [name, val] of Object.entries(uniforms)) {
    if (name.startsWith('i:')) comp._seti(p, name.slice(2), val);
    else comp._set(p, name, val);
  }
  comp._fullPass(p);
}

/**
 * Run source-space retouch passes on an uploaded texture entry.
 * Returns an entry-like { tex, w, h, version, ok, used } or `entry` itself
 * when no retouch/face tools are active or bypassRetouch is true.
 */
export function processRetouch(comp, layer, info, entry) {
  if (comp.bypassRetouch) return entry;
  if (layer.kind !== 'media' || !layer.clip || !info?.source) return entry;

  const touch = retouchAmounts(layer.retouch);
  const fixes = skinFixAmounts(layer.retouch);
  const paint = makeupAmounts(layer.makeup);
  const hair = hairColorOn(layer.hairColor);
  if (!touch && !fixes && !paint && !hair) return entry;

  const w = entry.w || info.width;
  const h = entry.h || info.height;
  if (!(w > 1 && h > 1)) return entry;

  const gl = comp.gl;
  const unit = gl.getParameter(gl.ACTIVE_TEXTURE);
  const back = comp._bound || null;
  const blendOn = gl.isEnabled(gl.BLEND);
  const id = layer.clip.id;

  // Gather person matte (gates skin retouch off backgrounds) & face/hair data.
  let matteOn = 0;
  let matteTex = entry.tex;
  let matteVer = 'none';
  if (touch) {
    const t = bindPersonMatte(comp, layer, info);
    if (t) {
      matteOn = 1;
      matteTex = t.tex;
      matteVer = String(t.version);
    } else if (t === null) {
      matteOn = 2;
      matteVer = 'loading';
    }
  }

  let fe = null;
  let maxFaceW = 0;
  let faceMasks = null;
  let makeup = null;
  let hairEntry = null;
  if (fixes || paint || hair) {
    fe = getFaceData(comp, layer, info);
    if (fe?.faces?.length) {
      maxFaceW = Math.max(...fe.faces.map(faceWidth));
      if (fixes) faceMasks = comp._faceCache.masks(fe);
      if (paint) makeup = comp._faceCache.makeup(fe);
      if (hair) {
        comp._hairCache ||= new HairCache();
        hairEntry = comp._hairCache.get(layer, info, fe.faces, fe.H);
      }
    }
  } else if (comp._faceCache) {
    const cached = comp._faceCache.entries?.get(id);
    if (cached?.faces?.length) maxFaceW = Math.max(...cached.faces.map(faceWidth));
  }

  const hasFacePass = Boolean(faceMasks || makeup || hairEntry);
  if (!touch && !hasFacePass) {
    gl.activeTexture(unit);
    gl.bindTexture(gl.TEXTURE_2D, entry.tex);
    return entry;
  }

  const useFloat = Boolean(comp.supportsFloatFbo);
  const dither = useFloat ? 0 : 1;
  const kernel = retouchKernelScale(h, maxFaceW);
  const ver = info.dynamic ? `d${comp.frame}` : String(entry.version);
  const sig = [
    info.key, ver, w, h, useFloat ? 'f16' : 'u8',
    touch ? touch.join(',') : '-', matteOn, matteVer, maxFaceW.toFixed(1),
    faceMasks ? `${fe.masksFor}:${fixes.join(',')}:${layer.retouch?.lipColor || ''}` : '-',
    makeup ? `${fe.makeupFor}:${paint.amounts.join(',')}:${paint.colors.join(',')}` : '-',
    hairEntry ? `${hairEntry.version}:${layer.hairColor.color}:${layer.hairColor.strength}` : '-',
  ].join('|');

  const outKey = `retouch-out:${id}`;
  const out = poolTarget(comp, outKey, w, h, useFloat);
  const cache = (comp.retouchCache ||= new Map());
  const hit = cache.get(outKey);

  if (!hit || hit.target !== out || hit.sig !== sig) {
    gl.disable(gl.BLEND);
    let curTex = entry.tex;

    if (touch) {
      const needLf = touch[0] > 0 || touch[1] > 0 || touch[3] > 0;
      let lfTex = curTex;
      if (needLf) {
        const lfH = poolTarget(comp, `retouch-lfh:${id}`, w, h, useFloat);
        const lfV = poolTarget(comp, `retouch-lfv:${id}`, w, h, useFloat);
        const sigmaR = 0.085;
        drawPass(comp, 'retouch-lf', RETOUCH_LF_FS, lfH, {
          u_dir: [kernel.lfStepPx / w, 0],
          u_sigmaR: sigmaR,
        }, [['u_tex', 0, curTex]]);
        drawPass(comp, 'retouch-lf', RETOUCH_LF_FS, lfV, {
          u_dir: [0, kernel.lfStepPx / h],
          u_sigmaR: sigmaR,
        }, [['u_tex', 0, lfH.tex]]);
        lfTex = lfV.tex;
      }

      const skinDst = hasFacePass ? poolTarget(comp, `retouch-skin:${id}`, w, h, useFloat) : out;
      drawPass(comp, 'retouch-combine', RETOUCH_COMBINE_FS, skinDst, {
        'i:u_matteOn': matteOn,
        u_retouch: touch,
        u_evenStep: [kernel.evenStepPx / w, kernel.evenStepPx / h],
        'i:u_dither': hasFacePass ? 0 : dither,
      }, [
        ['u_src', 0, curTex],
        ['u_lf', 1, lfTex],
        ['u_matteTex', MATTE_UNIT, matteTex],
      ]);
      curTex = skinDst.tex;
    }

    if (hasFacePass) {
      const faceUniforms = {
        u_texel: [1 / w, 1 / h],
        u_srcSize: [fe?.W || w, fe?.H || h],
        'i:u_faceFixOn': faceMasks ? 1 : 0,
        'i:u_makeupOn': makeup ? 1 : 0,
        'i:u_hairOn': hairEntry ? 1 : 0,
        'i:u_dither': dither,
      };
      const faceTextures = [['u_tex', 0, curTex]];

      if (faceMasks) {
        rawTexture(comp, FACE_MASK_UNIT, `faceMask:${id}`, fe.masksFor, faceMasks.width, faceMasks.height, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, faceMasks.data, gl.LINEAR);
        faceUniforms.u_faceMaskRect = faceMasks.rect;
        faceUniforms.u_faceFix = fixes;
        faceUniforms.u_lipColor = hexRgb(layer.retouch.lipColor || '#b8434e');
        faceUniforms.u_spotR = kernel.spotR;
        faceTextures.push(['u_faceMask', FACE_MASK_UNIT, comp.textures.get(`faceMask:${id}`).tex]);
      }
      if (makeup) {
        rawTexture(comp, MAKEUP_UNIT, `makeup:${id}`, fe.makeupFor, makeup.width, makeup.height, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, makeup.color, gl.LINEAR);
        rawTexture(comp, SCULPT_UNIT, `sculpt:${id}`, fe.makeupFor, makeup.width, makeup.height, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, makeup.sculpt, gl.LINEAR);
        const [blush, shadow, liner, brows, contour, glow] = paint.colors.map(hexRgb);
        faceUniforms.u_makeupRect = makeup.rect;
        faceUniforms.u_makeup = paint.amounts.slice(0, 4);
        faceUniforms.u_sculpt = [paint.amounts[4], paint.amounts[5]];
        faceUniforms.u_blushColor = blush;
        faceUniforms.u_shadowColor = shadow;
        faceUniforms.u_linerColor = liner;
        faceUniforms.u_browColor = brows;
        faceUniforms.u_contourColor = contour;
        faceUniforms.u_glowColor = glow;
        faceTextures.push(['u_makeupMask', MAKEUP_UNIT, comp.textures.get(`makeup:${id}`).tex]);
        faceTextures.push(['u_sculptMask', SCULPT_UNIT, comp.textures.get(`sculpt:${id}`).tex]);
      }
      if (hairEntry) {
        rawTexture(comp, HAIR_UNIT, `hair:${id}`, hairEntry.version, hairEntry.w, hairEntry.h, gl.R8, gl.RED, gl.UNSIGNED_BYTE, hairEntry.raw, gl.LINEAR);
        faceUniforms.u_hairRect = hairEntry.rect;
        faceUniforms.u_hairTexel = [1 / hairEntry.w, 1 / hairEntry.h];
        faceUniforms.u_hairColor = hexRgb(layer.hairColor.color);
        faceUniforms.u_hairAmount = layer.hairColor.strength / 100;
        faceUniforms.u_hairLuma = hairEntry.luma;
        faceTextures.push(['u_hairTex', HAIR_UNIT, comp.textures.get(`hair:${id}`).tex]);
      }

      drawPass(comp, 'retouch-face', RETOUCH_FACE_FS, out, faceUniforms, faceTextures);
    }

    comp._into(back);
    if (blendOn) gl.enable(gl.BLEND);
    cache.set(outKey, { target: out, sig });
    if (cache.size > 32) {
      for (const k of [...cache.keys()].slice(0, cache.size - 32)) cache.delete(k);
    }
  }

  gl.activeTexture(unit);
  gl.bindTexture(gl.TEXTURE_2D, out.tex);
  return { tex: out.tex, w: out.w, h: out.h, version: sig, ok: true, used: comp.frame };
}
