/**
 * Pure geometry of the makeup and eye-clarity tools (model/retouch.js,
 * engine/face-render.js): where blush, eyeshadow, eyeliner, brow tint,
 * contour, highlight, sclera (eye whitening) and iris (eye sparkle) go on a
 * face, drawn from its landmarks as soft, blink-aware region masks. Lips use
 * the skin fix masks (face-geometry.js).
 *
 * Faces are Float32Arrays of x, y pairs in source pixels (y down), indexed
 * like the face landmarker's mesh; "A" is the side on the left of the
 * picture for a face looking at the camera (see face-geometry.js).
 */
import {
  LM, faceFrame, eyeOpenness, fillPolygon, blurMask, bounds, scaled,
  ellipsePoly, maskFrame, packChannels, ensureScratchChannels,
} from './face-geometry.js';

const P = (pts, i) => [pts[i * 2], pts[i * 2 + 1]];
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const lerp = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
const add = (a, v, k = 1) => [a[0] + v[0] * k, a[1] + v[1] * k];
const unit = (v) => {
  const l = Math.hypot(v[0], v[1]) || 1;
  return [v[0] / l, v[1] / l];
};
const perp = (v) => [-v[1], v[0]];
const mean = (pts, ids) => {
  let x = 0;
  let y = 0;
  for (const i of ids) {
    x += pts[i * 2];
    y += pts[i * 2 + 1];
  }
  return [x / ids.length, y / ids.length];
};

/** Scratch buffers reused across frames (color 4 + sculpt 4 + eyeCut 1). */
const _mmCh = [];

/** A soft band (ellipse) from a to b, half as thick as `half`. */
function band(a, b, half) {
  const ax = unit([b[0] - a[0], b[1] - a[1]]);
  return ellipsePoly(lerp(a, b, 0.5), ax, dist(a, b) / 2 || half, perp(ax), half);
}

/** The two eyes of a face: the upper lid from the outer corner in, its sides, iris and openness. */
function eyes(pts, ux, meta = null) {
  return [
    { ids: LM.eyeA, lid: LM.eyeA.slice(0, 9), brow: LM.browA.slice(5), out: [-ux[0], -ux[1]], mouth: LM.mouthA, side: LM.sideA, temple: 54, wing: LM.wingA, inner: 133, iris: LM.irisA, blink: meta?.blinkA ?? null },
    { ids: LM.eyeB, lid: LM.eyeB.slice(0, 9), brow: LM.browB.slice(5), out: ux, mouth: LM.mouthB, side: LM.sideB, temple: 284, wing: LM.wingB, inner: 362, iris: LM.irisB, blink: meta?.blinkB ?? null },
  ].map((e) => {
    const lid = e.lid.map((i) => P(pts, i));
    const width = dist(lid[0], lid[lid.length - 1]) || 1;
    return {
      ...e,
      lidPts: lid,
      center: mean(pts, e.ids),
      browLow: mean(pts, e.brow),
      width,
      irisPt: P(pts, e.iris),
      open: eyeOpenness(pts, e.ids, e.blink),
    };
  });
}

/** Eyeshadow on the upper lid: the lash line up toward the brow, highest mid-lid, swept out at the outer corner. */
function lidShadow(e, up) {
  const n = e.lidPts.length - 1;
  // Never up into the brow: lower lids sit closer to some brows than others.
  const top0 = e.lidPts[n >> 1];
  const room = (e.browLow[0] - top0[0]) * up[0] + (e.browLow[1] - top0[1]) * up[1] - e.width * 0.1;
  const k = clamp(room / (e.width * 0.46), 0.3, 1);
  const top = e.lidPts.map((p, i) => {
    const t = i / n;
    return add(add(p, up, e.width * k * (0.16 + 0.3 * Math.sin(Math.PI * t))), e.out, e.width * 0.12 * (1 - t) * (1 - t));
  });
  const tip = add(add(e.lidPts[0], e.out, e.width * 0.2), up, e.width * 0.12);
  return [tip, ...e.lidPts, ...top.reverse()].flat();
}

/** Eyeliner along the upper lash line, thicker toward the outer corner, with a small wing. */
function lashLine(e, up) {
  const n = e.lidPts.length - 1;
  const lower = e.lidPts.map((p) => add(p, up, e.width * 0.005));
  const upper = e.lidPts.map((p, i) => add(p, up, e.width * (0.03 + 0.05 * (1 - i / n))));
  const tip = add(add(e.lidPts[0], e.out, e.width * 0.22), up, e.width * 0.1);
  return [tip, ...lower, ...upper.reverse()].flat();
}

/**
 * Polygons (source pixels) of the makeup and eye regions of one face:
 * blush on the cheeks, eyeshadow on the lids, eyeliner on the lash lines,
 * the brows, contour (under the cheekbones, temples, sides of the nose, jaw),
 * highlight (cheekbones, nose bridge, forehead, chin, above the lip),
 * sclera (eye opening minus iris, blink-gated), and iris (blink-gated).
 */
export function makeupRegions(pts, meta = null) {
  const { ux, uy, width: fw } = faceFrame(pts, meta);
  const up = [-uy[0], -uy[1]];
  const both = eyes(pts, ux, meta);
  const bridge = lerp(P(pts, 133), P(pts, 362), 0.5);
  const out = { blush: [], shadow: [], liner: [], brows: [], contour: [], highlight: [], eyes: [], irises: [], eyeOpen: [], width: fw };
  for (const e of both) {
    const mouth = P(pts, e.mouth);
    const side = P(pts, e.side);
    const outer = e.lidPts[0];
    // Blush on the apple of the cheek, swept up toward the temple.
    const drop = Math.max(fw * 0.12, (mouth[0] - e.center[0]) * uy[0] + (mouth[1] - e.center[1]) * uy[1]);
    const apple = add(add(e.center, uy, drop * 0.55), e.out, fw * 0.06);
    const sweep = unit([side[0] - apple[0] - uy[0] * fw * 0.1, side[1] - apple[1] - uy[1] * fw * 0.1]);
    out.blush.push(ellipsePoly(apple, sweep, fw * 0.17, perp(sweep), fw * 0.105));
    out.shadow.push(lidShadow(e, up));
    out.liner.push(lashLine(e, up));
    out.eyes.push(e.ids.flatMap((i) => P(pts, i)));
    // Iris radius is ~21% of the horizontal eye span.
    const ir = e.width * 0.21;
    out.irises.push(ellipsePoly(e.irisPt, ux, ir, uy, ir));
    out.eyeOpen.push(e.open);
    // Contour: the hollow under the cheekbone, the temple, the side of the nose and the jaw.
    const hollow = add(add(side, uy, fw * 0.1), e.out, -fw * 0.03);
    out.contour.push(band(hollow, lerp(hollow, mouth, 0.5), fw * 0.04));
    out.contour.push(ellipsePoly(add(P(pts, e.temple), e.out, -fw * 0.04), uy, fw * 0.07, ux, fw * 0.04));
    out.contour.push(band(add(lerp(bridge, P(pts, e.inner), 0.42), uy, fw * 0.02), P(pts, e.wing), fw * 0.022));
    // Highlight on top of the cheekbone.
    const bone = add(lerp(outer, side, 0.4), uy, fw * 0.1);
    const along = unit([side[0] - outer[0], side[1] - outer[1]]);
    out.highlight.push(ellipsePoly(bone, along, fw * 0.11, perp(along), fw * 0.035));
  }
  // Keep brow mask tight around actual brow hairs so tint never stains surrounding forehead skin.
  out.brows.push(scaled(pts, LM.browA, 1.0), scaled(pts, LM.browB, 1.0));
  for (const jaw of [LM.jawA, LM.jawB]) {
    const edge = jaw.map((i) => P(pts, i));
    const c = mean(pts, [LM.noseTip, LM.chin]);
    const inner = edge.map((p) => lerp(p, c, (fw * 0.07) / (dist(p, c) || 1)));
    out.contour.push([...edge, ...inner.reverse()].flat());
  }
  // Highlight down the nose bridge, the middle of the forehead, the chin and above the upper lip.
  out.highlight.push(band(add(bridge, uy, fw * 0.04), add(P(pts, LM.noseTip), uy, -fw * 0.03), fw * 0.02));
  const brow = add(lerp(P(pts, LM.browA[4]), P(pts, LM.browB[4]), 0.5), up, fw * 0.16);
  out.highlight.push(ellipsePoly(brow, uy, fw * 0.1, ux, fw * 0.07));
  out.highlight.push(ellipsePoly(add(P(pts, LM.chin), up, fw * 0.08), ux, fw * 0.05, uy, fw * 0.04));
  out.highlight.push(ellipsePoly(add(P(pts, 0), up, fw * 0.015), ux, fw * 0.035, uy, fw * 0.012));
  return out;
}

/** Blur radius of each makeup region, in face widths. */
const SOFTNESS = { blush: 0.05, shadow: 0.022, liner: 0.004, brows: 0.005, contour: 0.035, highlight: 0.03 };

/**
 * Makeup and eye region masks for the faces of a frame over rect = [x, y, w, h]
 * of the source (rows top first), as two RGBA byte images:
 *   color:  R blush, G eyeshadow, B eyeliner, A brows
 *   sculpt: R contour, G highlight, B sclera (blink-gated), A iris (blink-gated)
 * null without faces.
 */
export function makeupMasks(faces, srcW, srcH, { maxSide = 0, metas = null, colorOut = null, sculptOut = null } = {}) {
  const frame = maskFrame(faces, srcW, srcH, maxSide);
  if (!frame) return null;
  const { width: w, height: h, k, to } = frame;
  const keys = ['blush', 'shadow', 'liner', 'brows', 'contour', 'highlight'];
  const bufs = ensureScratchChannels(_mmCh, 9, w * h);
  const ch = {
    blush: bufs[0],
    shadow: bufs[1],
    liner: bufs[2],
    brows: bufs[3],
    contour: bufs[4],
    highlight: bufs[5],
    sclera: bufs[6],
    iris: bufs[7],
    eyeCut: bufs[8],
  };
  const drawn = Object.fromEntries(keys.map((key) => [key, []]));
  const eyePolys = [];
  const openEyePolys = [];
  const irisPolys = [];
  let fw = 0;

  faces.forEach((pts, fi) => {
    const r = makeupRegions(pts, metas ? metas[fi] || null : null);
    for (const key of keys) {
      for (const poly of r[key]) {
        const p = to(poly);
        fillPolygon(ch[key], w, h, p);
        drawn[key].push(p);
      }
    }
    r.eyes.forEach((eyePoly, ei) => {
      const open = r.eyeOpen[ei];
      const ep = to(eyePoly);
      const ip = to(r.irises[ei]);
      eyePolys.push(ep);
      irisPolys.push(ip);
      // Only cut the eye opening out of shadow/liner while the eye is open (avoids hard line mid-blink).
      if (open > 0.25) {
        openEyePolys.push(ep);
        fillPolygon(ch.eyeCut, w, h, ep);
        // Sclera & iris masks for eye whitening & sparkle, gated by eye openness.
        const eyeTmp = ch.sclera;
        fillPolygon(eyeTmp, w, h, ep);
        fillPolygon(eyeTmp, w, h, ip, 'cut');
        // Iris clipped inside the actual eye opening so upper/lower lids never sparkle.
        fillPolygon(ch.iris, w, h, ip);
      }
    });
    fw = Math.max(fw, r.width * k);
  });

  // Modulate sclera & iris masks by eye openness if any eye is partially closed.
  if (openEyePolys.length) {
    // Intersect iris with the eye opening via a crisp mask check before soft feathering.
    const openMin = Math.min(1, ...faces.flatMap((pts, fi) => {
      const m = metas ? metas[fi] || null : null;
      return [
        eyeOpenness(pts, LM.eyeA, m?.blinkA ?? null),
        eyeOpenness(pts, LM.eyeB, m?.blinkB ?? null),
      ];
    }));
    const eyeBox = bounds(openEyePolys);
    const irisBox = bounds(irisPolys);
    // Clip iris strictly to sclera+iris opening (eyeCut).
    for (let i = 0, n = w * h; i < n; i++) ch.iris[i] *= ch.eyeCut[i];
    if (openMin < 0.999) {
      if (openMin < 0.5) {
        const g = clamp((openMin - 0.2) / 0.3, 0, 1);
        for (let i = 0, n = w * h; i < n; i++) {
          ch.sclera[i] *= g;
          ch.iris[i] *= g;
        }
      }
    }
    blurMask(ch.sclera, w, h, Math.max(1, fw * 0.004), eyeBox);
    blurMask(ch.iris, w, h, Math.max(1, fw * 0.003), irisBox);
    // Softly feather the eye-cut edge so shadow/liner don't show a razor-hard cutout on the lid.
    blurMask(ch.eyeCut, w, h, Math.max(0.75, fw * 0.0025), eyeBox);
  }

  for (const key of keys) blurMask(ch[key], w, h, fw * SOFTNESS[key], bounds(drawn[key]));

  // Apply the feathered eye cutout (keeps open eye center strictly 0 while softening the lid margin).
  if (openEyePolys.length) {
    const n = w * h;
    for (let i = 0; i < n; i++) {
      const keep = 1 - clamp(ch.eyeCut[i], 0, 1);
      ch.shadow[i] *= keep;
      ch.liner[i] *= keep;
    }
    // Guarantee open eye interior stays completely clear after feathering.
    for (const ep of openEyePolys) {
      const inner = shrinkPoly(ep, 0.88);
      fillPolygon(ch.shadow, w, h, inner, 'cut');
      fillPolygon(ch.liner, w, h, inner, 'cut');
    }
  }

  return {
    rect: frame.rect,
    width: w,
    height: h,
    color: packChannels([ch.blush, ch.shadow, ch.liner, ch.brows], w, h, colorOut),
    sculpt: packChannels([ch.contour, ch.highlight, ch.sclera, ch.iris], w, h, sculptOut),
  };
}

function shrinkPoly(poly, s) {
  const n = poly.length / 2;
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < poly.length; i += 2) {
    cx += poly[i];
    cy += poly[i + 1];
  }
  cx /= n;
  cy /= n;
  const out = new Array(poly.length);
  for (let i = 0; i < poly.length; i += 2) {
    out[i] = cx + (poly[i] - cx) * s;
    out[i + 1] = cy + (poly[i + 1] - cy) * s;
  }
  return out;
}
