/**
 * Pure geometry behind body shape (model/retouch.js, engine/body-render.js):
 * steadying pose landmarks between frames, and the smooth local warps that
 * slim the body and waist, lengthen the legs, resize the head, broaden or
 * narrow the shoulders and slim the arms.
 *
 * Every warp is an offset field: the pixel at p shows the source at p + u(p)
 * (source pixels, y down). The fields are built to keep straight lines
 * straight where they can: slimming moves pixels only across the body (so
 * lines along it and across it stay straight away from where the effect
 * fades), longer legs stretch rows below the hips inside each person's
 * smooth spatial mask (no column bends, background stays rigid), an optional
 * person matte locks background pixels outside a small fabric band, a C1
 * torso-to-leg curve prevents knee/hip kinks, a Jacobian clamp prevents
 * foldovers, and every offset fades out before the frame edge and clamps
 * lookups to [0, W] x [0, H]. bodyGrid() samples the field on a grid that
 * LAYER_FS reads back with bilinear filtering (see bodyWarpPx there).
 *
 * Poses are { pts, vis }: pts a Float32Array of x, y pairs in source pixels
 * for the 33 points of the pose landmarker, vis how likely each is visible.
 * "A" and "B" are the two sides of the body (the model's left and right).
 */
import { smoothstep, matchNearest, handleWeight } from './face-geometry.js';

/** Pose landmark indices used here. */
export const POSE = Object.freeze({
  nose: 0, earA: 7, earB: 8, shoulderA: 11, shoulderB: 12, elbowA: 13, elbowB: 14, wristA: 15, wristB: 16,
  hipA: 23, hipB: 24, kneeA: 25, kneeB: 26, ankleA: 27, ankleB: 28,
});
export const POSE_POINTS = 33;
/** Visibility at which a point is trusted. */
export const SEEN = 0.5;
const SEEN_LO = 0.35;
const SEEN_HI = 0.65;

const P = (pose, i) => [pose.pts[i * 2], pose.pts[i * 2 + 1]];
const visAt = (pose, i) => pose.vis?.[i] ?? 1;
const seen = (pose, ...ids) => ids.every((i) => visAt(pose, i) >= SEEN);
const seenConf = (pose, ...ids) => {
  let mn = 1;
  for (let k = 0; k < ids.length; k++) {
    const v = visAt(pose, ids[k]);
    if (v < mn) mn = v;
  }
  return smoothstep(SEEN_LO, SEEN_HI, mn);
};
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
const add = (a, v, k = 1) => [a[0] + v[0] * k, a[1] + v[1] * k];
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
/** 1 inside lo, falling smoothly to 0 at hi. */
const fade = (lo, hi, x) => 1 - smoothstep(lo, hi, x);
/** C1 smooth sign in [-1, 1] saturating to exact +-1 at |x| >= halfWidth. */
const smoothSign = (x, halfWidth) => {
  const t = clamp(x / (halfWidth || 1), -1, 1);
  return t * (1.5 - 0.5 * t * t);
};

/** Shoulder width of a pose (px), the scale of everything else. */
export const poseSize = (pose) => dist(P(pose, POSE.shoulderA), P(pose, POSE.shoulderB)) || 1;
/** Middle of the shoulders. */
export const poseCenter = (pose) => mid(P(pose, POSE.shoulderA), P(pose, POSE.shoulderB));

/**
 * Axes and measures of a body: uy down the torso (neck to pelvis), ux across
 * it, the shoulder width sw (at least a little of the torso, for people
 * turned sideways), the torso length (never clamped past the pelvis), the
 * head (center, radius, smoothly blended between ears and nose across SEEN),
 * and where the legs end along uy (Infinity when ankles are not seen).
 */
export function bodyFrame(pose) {
  const sA = P(pose, POSE.shoulderA);
  const sB = P(pose, POSE.shoulderB);
  const neck = mid(sA, sB);
  const pelvis = mid(P(pose, POSE.hipA), P(pose, POSE.hipB));
  const span = dist(sA, sB);
  const rawTorso = dist(neck, pelvis);
  const uy = rawTorso > 1 ? [(pelvis[0] - neck[0]) / rawTorso, (pelvis[1] - neck[1]) / rawTorso] : [0, 1];
  const ux = [uy[1], -uy[0]];
  const sw = Math.max(span, rawTorso * 0.45, 1);
  const torso = Math.max(rawTorso, 1);
  const earConf = seenConf(pose, POSE.earA, POSE.earB);
  const nose = P(pose, POSE.nose);
  const noseR = sw * 0.35;
  let head;
  if (earConf <= 0) {
    head = { c: nose, r: noseR };
  } else {
    const eA = P(pose, POSE.earA);
    const eB = P(pose, POSE.earB);
    const earC = mid(eA, eB);
    const earR = Math.max(dist(eA, eB) * 0.8, sw * 0.25);
    head = earConf >= 1
      ? { c: earC, r: earR }
      : {
          c: [nose[0] + (earC[0] - nose[0]) * earConf, nose[1] + (earC[1] - nose[1]) * earConf],
          r: noseR + (earR - noseR) * earConf,
        };
  }
  const ankleConf = seenConf(pose, POSE.ankleA, POSE.ankleB);
  const ankles = ankleConf > 0 ? mid(P(pose, POSE.ankleA), P(pose, POSE.ankleB)) : null;
  return {
    neck, pelvis, ux, uy, sw, torso, head, ankles, ankleConf,
    legEnd: ankles ? dot(sub(ankles, neck), uy) : Infinity,
  };
}

/* Steadying ------------------------------------------------------------------ */

/** How long (seconds) a person the model briefly lost is kept in place. */
export const POSE_HOLD = 0.3;

const oneEuroAlpha = (dt, cutoff) => {
  const tau = 1 / (2 * Math.PI * Math.max(cutoff, 1e-4));
  return 1 / (1 + tau / dt);
};

/**
 * Per-landmark One-Euro smoothing for a pose. Still landmarks (head, hips)
 * stay heavily filtered even while a distant limb (hand, wrist) waves
 * quickly. Returns { pts, vel }.
 */
export function smoothPosePoints(prev, next, dt, size, prevVel = null, { minCutoff = 1.2, beta = 9.0, dCutoff = 1.0, still = 0.08 } = {}) {
  if (!prev || prev.length !== next.length || !(dt > 0) || dt > 0.25) {
    return { pts: Float32Array.from(next), vel: new Float32Array(next.length) };
  }
  const invSize = 1 / (size || 1);
  const aD = oneEuroAlpha(dt, dCutoff);
  const out = new Float32Array(next.length);
  const vel = new Float32Array(next.length);
  for (let i = 0; i < next.length; i += 2) {
    const dx = (next[i] - prev[i]) / dt;
    const dy = (next[i + 1] - prev[i + 1]) / dt;
    const pvx = prevVel ? prevVel[i] : 0;
    const pvy = prevVel ? prevVel[i + 1] : 0;
    const vx = pvx + (dx - pvx) * aD;
    const vy = pvy + (dy - pvy) * aD;
    vel[i] = vx;
    vel[i + 1] = vy;
    const speed = Math.max(0, Math.hypot(vx, vy) * invSize - still);
    const k = oneEuroAlpha(dt, minCutoff + beta * speed);
    out[i] = prev[i] + (next[i] - prev[i]) * k;
    out[i + 1] = prev[i + 1] + (next[i + 1] - prev[i + 1]) * k;
  }
  return { pts: out, vel };
}

/**
 * Poses to draw this frame from those of the last one (tracks: { pose,
 * seen, vel? }) and what the model found now: matched people are steadied
 * per landmark with One-Euro filtering, new ones start fresh, and one
 * missing for less than POSE_HOLD stays where it was (forward playback only).
 */
export function trackPoses(tracks, detected, sec, dt) {
  const prev = tracks || [];
  const match = matchNearest(prev.map((t) => t.pose), detected, poseCenter, (p) => poseSize(p) * 0.6);
  const visAlpha = dt > 0 && dt <= 0.25 ? clamp(dt / (dt + 0.08), 0.2, 1) : 1;
  const out = detected.map((pose, i) => {
    const j = match[i];
    if (j < 0) {
      return {
        pose: { pts: Float32Array.from(pose.pts), vis: Float32Array.from(pose.vis) },
        vel: new Float32Array(pose.pts.length),
        seen: sec,
      };
    }
    const last = prev[j].pose;
    const { pts, vel } = smoothPosePoints(last.pts, pose.pts, dt, poseSize(pose), prev[j].vel);
    const vis = new Float32Array(pose.vis.length);
    for (let k = 0; k < vis.length; k++) {
      const lv = last.vis?.[k] ?? pose.vis[k];
      vis[k] = lv + (pose.vis[k] - lv) * visAlpha;
    }
    return { pose: { pts, vis }, vel, seen: sec };
  });
  prev.forEach((t, j) => {
    if (!match.includes(j) && sec >= t.seen && (sec - t.seen) < POSE_HOLD) out.push(t);
  });
  return out;
}

/* Matte-aware protection mask ------------------------------------------------ */

/**
 * Build a softly dilated background-protection mask (0..1, Float32Array) from
 * a person matte `{ data, w, h, bottomUp? }`. Inside the person and a small
 * fabric margin just outside the silhouette stays 1; background lines beyond
 * that margin lock rigidly to 0.
 */
export function buildBodyMask(matte, maxSide = 160) {
  if (!matte?.data || !(matte.w > 0) || !(matte.h > 0)) return null;
  const scale = Math.min(1, maxSide / Math.max(matte.w, matte.h));
  const w = Math.max(4, Math.round(matte.w * scale));
  const h = Math.max(4, Math.round(matte.h * scale));
  const src = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const sy = Math.min(matte.h - 1, Math.round(((y + 0.5) / h) * matte.h - 0.5));
    const rowOff = sy * matte.w;
    for (let x = 0; x < w; x++) {
      const sx = Math.min(matte.w - 1, Math.round(((x + 0.5) / w) * matte.w - 0.5));
      src[y * w + x] = smoothstep(0.18, 0.55, matte.data[rowOff + sx] / 255);
    }
  }
  const r = Math.max(2, Math.round(Math.max(w, h) * 0.025));
  const tmp = new Float32Array(w * h);
  // Separable dilation (1D max) so fabric edges move naturally without grabbing walls.
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - r);
      const x1 = Math.min(w - 1, x + r);
      let mx = 0;
      for (let i = x0; i <= x1; i++) {
        const v = src[row + i];
        if (v > mx) mx = v;
      }
      tmp[row + x] = mx;
    }
  }
  const out = new Float32Array(w * h);
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) {
      const y0 = Math.max(0, y - r);
      const y1 = Math.min(h - 1, y + r);
      let mx = 0;
      for (let j = y0; j <= y1; j++) {
        const v = tmp[j * w + x];
        if (v > mx) mx = v;
      }
      out[y * w + x] = mx;
    }
  }
  // Soft feather pass (separable box blur, radius r).
  const br = Math.max(1, Math.round(r * 0.75));
  const norm = 1 / (2 * br + 1);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let d = -br; d <= br; d++) acc += out[row + clamp(x + d, 0, w - 1)];
      tmp[row + x] = acc * norm;
    }
  }
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) {
      let acc = 0;
      for (let d = -br; d <= br; d++) acc += tmp[clamp(y + d, 0, h - 1) * w + x];
      out[y * w + x] = Math.max(src[y * w + x], acc * norm);
    }
  }
  return { data: out, w, h, bottomUp: matte.bottomUp !== false };
}

function sampleBodyMask(mask, x, y, W, H) {
  const u = clamp(x / W, 0, 1);
  const v = clamp(y / H, 0, 1);
  const row = mask.bottomUp ? (1 - v) * (mask.h - 1) : v * (mask.h - 1);
  const col = u * (mask.w - 1);
  const x0 = Math.min(Math.floor(col), mask.w - 1);
  const y0 = Math.min(Math.floor(row), mask.h - 1);
  const x1 = Math.min(x0 + 1, mask.w - 1);
  const y1 = Math.min(y0 + 1, mask.h - 1);
  const fx = col - x0;
  const fy = row - y0;
  const d = mask.data;
  const w = mask.w;
  const top = d[y0 * w + x0] + (d[y0 * w + x1] - d[y0 * w + x0]) * fx;
  const bot = d[y1 * w + x0] + (d[y1 * w + x1] - d[y1 * w + x0]) * fx;
  return top + (bot - top) * fy;
}

/* Warps ---------------------------------------------------------------------- */

/** Strongest change of each slider at +-1: share of width, length or size. */
export const BODY_LIMITS = Object.freeze({ slim: 0.1, waist: 0.12, legs: 0.12, head: 0.15, shoulders: 0.07, arms: 0.18 });

/** Compression toward an axis by k (0.1 = 10% narrower) as an outward sampling gain. */
const squeeze = (k) => k / (1 - k);

/** The people a warp works on: all of them (trusted shoulders) or the largest. */
function chosen(poses, which) {
  const list = (poses || []).filter((p) => seen(p, POSE.shoulderA, POSE.shoulderB));
  if (which === 'largest' && list.length > 1) return [list.reduce((a, b) => (poseSize(b) > poseSize(a) ? b : a))];
  return list;
}

function buildLegTable(f, k, H, N = 512) {
  const hip = f.pelvis[1];
  const ankle = f.ankles ? clamp(f.ankles[1], hip + 1, H) : H;
  const blend = Math.max(2, Math.min(H * 0.04, (ankle - hip) * 0.2));
  const below = H - ankle;
  // Rows below the ankles shrink to take the extra length back (never below 55%).
  const give = below > blend * 2 ? clamp(1 - (k * (ankle - hip)) / below, 0.55, 1) : 1;
  const slope = (y) => 1 + k * smoothstep(hip - blend, hip + blend, y) * fade(ankle - blend, ankle + blend, y) + (give - 1) * smoothstep(ankle - blend, ankle + blend, y);
  const g = new Float64Array(N + 1);
  const step = H / N;
  let prev = slope(0);
  for (let i = 1; i <= N; i++) {
    const s = slope(i * step);
    g[i] = g[i - 1] + ((prev + s) / 2) * step;
    prev = s;
  }
  return { g, step, hip, ankle };
}

/**
 * Everything the offset field needs for a frame: per person its frame and
 * the parts that move, the leg stretch (rows below the hips, smoothly masked
 * horizontally per person), and optional matte background-protection mask.
 * amounts: slim, waist, legs, head, shoulders, arms, each -1..1 (legs 0..1).
 * null when nothing moves.
 */
export function bodyPlan(poses, amounts, which, W, H, matte = null) {
  if (!amounts) return null;
  const { slim = 0, waist = 0, legs = 0, head = 0, shoulders = 0, arms = 0 } = amounts;
  const picked = chosen(poses, which);
  const people = picked.map((pose) => {
    const f = bodyFrame(pose);
    const limbs = [];
    if (arms) {
      for (const [s, e, w] of [[POSE.shoulderA, POSE.elbowA, POSE.wristA], [POSE.shoulderB, POSE.elbowB, POSE.wristB]]) {
        if (!seen(pose, e)) continue;
        const pts = [P(pose, s), P(pose, e)];
        if (seen(pose, w)) pts.push(P(pose, w));
        limbs.push(pts);
      }
    }
    return {
      f,
      slim: squeeze(slim * BODY_LIMITS.slim),
      waist: squeeze(waist * BODY_LIMITS.waist),
      head: (head * BODY_LIMITS.head) / (1 + head * BODY_LIMITS.head),
      shoulders: shoulders * BODY_LIMITS.shoulders * f.sw,
      shoulderPts: [P(pose, POSE.shoulderA), P(pose, POSE.shoulderB)],
      arms: squeeze(arms * BODY_LIMITS.arms),
      limbs,
    };
  });
  const legZones = [];
  let legPlan = null;
  if (legs > 0) {
    const k = legs * BODY_LIMITS.legs;
    const upright = picked
      .map((p) => ({ p, f: bodyFrame(p) }))
      .filter(({ p, f }) => seen(p, POSE.hipA, POSE.hipB) && f.uy[1] > 0.8 && f.pelvis[1] > 0 && f.pelvis[1] < H * 0.92);
    if (upright.length) {
      upright.sort((a, b) => b.f.sw - a.f.sw);
      for (const { f } of upright) {
        const table = buildLegTable(f, k, H);
        const cx = f.ankles ? (f.pelvis[0] + f.ankles[0]) * 0.5 : f.pelvis[0];
        legZones.push({ cx, sw: f.sw, legs: table });
      }
      legPlan = legZones[0].legs;
    }
  }
  if (!legPlan && !people.some((p) => p.slim || p.waist || p.head || p.shoulders || (p.arms && p.limbs.length))) return null;
  const mask = matte ? (matte.mask || buildBodyMask(matte)) : null;
  return { people, legs: legPlan, legZones, mask, W, H, margin: Math.max(W, H) * 0.03 };
}

/**
 * Leg stretch: rows between the hips and the ankles (or the bottom of the
 * frame) grow by k, and the ground below the feet gives that room back
 * where it can, so the feet stay in the picture. Stored as g, the
 * destination row of each of N + 1 evenly spaced source rows.
 */
export function legStretch(poses, k, H, N = 512) {
  const up = poses.filter((p) => seen(p, POSE.hipA, POSE.hipB)).map((p) => ({ p, f: bodyFrame(p) })).filter(({ f }) => f.uy[1] > 0.8 && f.pelvis[1] > 0 && f.pelvis[1] < H * 0.92);
  if (!up.length || !(k > 0)) return null;
  const { f } = up.reduce((a, b) => (b.f.sw > a.f.sw ? b : a));
  return buildLegTable(f, k, H, N);
}

/** Source row shown at destination row y under a leg stretch (the inverse of its g). */
export function legSource(legs, y) {
  const { g, step } = legs;
  if (y <= 0) return y;
  const n = g.length - 1;
  if (y >= g[n]) return n * step + (y - g[n]);
  let lo = 0;
  let hi = n;
  while (hi - lo > 1) {
    const m = (lo + hi) >> 1;
    if (g[m] <= y) lo = m;
    else hi = m;
  }
  return (lo + (y - g[lo]) / (g[hi] - g[lo] || 1)) * step;
}

/**
 * Point on the body axis at distance v below the neck: follows the torso,
 * then blends with C1 continuity toward the feet around the pelvis (weighted
 * by ankle visibility confidence so unseen ankles never cause a snap).
 */
function axisAt(f, v) {
  const torsoPt = add(f.neck, f.uy, v);
  if (!f.ankles || f.ankleConf <= 0) return torsoPt;
  const leg = sub(f.ankles, f.pelvis);
  const along = dot(leg, f.uy);
  if (along < f.sw * 0.25) return torsoPt;
  const band = Math.max(f.sw * 0.25, Math.min(f.torso * 0.35, along * 0.25));
  const dv = v - f.torso;
  if (dv <= -band) return torsoPt;
  const legPt = add(f.pelvis, leg, dv / along);
  const s = dv >= band ? 1 : smoothstep(-band, band, dv);
  const w = s * f.ankleConf;
  return [torsoPt[0] + (legPt[0] - torsoPt[0]) * w, torsoPt[1] + (legPt[1] - torsoPt[1]) * w];
}

/** Arm slimming: squeeze toward the bones of one arm, blended over its segments so the elbow has no seam. */
function armOffset(limb, sw, gain, p) {
  // Tighter reach keeps background walls/frames rigid while preserving full strength on the limb.
  const reach = sw * 0.11 * 1.75;
  if (limb.every((q) => q[0] < p[0] - reach) || limb.every((q) => q[0] > p[0] + reach) || limb.every((q) => q[1] < p[1] - reach) || limb.every((q) => q[1] > p[1] + reach)) return [0, 0];
  let sx = 0;
  let sy = 0;
  let wsum = 0;
  for (let i = 0; i + 1 < limb.length; i++) {
    const a = limb[i];
    const b = limb[i + 1];
    const R = sw * (i === 0 ? 0.11 : 0.085);
    const ab = sub(b, a);
    const len2 = dot(ab, ab) || 1;
    const t = dot(sub(p, a), ab) / len2;
    const q = add(a, ab, clamp(t, 0, 1));
    const d = dist(p, q);
    // Upper arm starts below the shoulder (the torso is the body's), the last segment ends at the wrist.
    let ends = i === 0 ? smoothstep(0.15, 0.4, t) : 1;
    if (i + 2 === limb.length) ends *= fade(limb.length === 2 ? 0.95 : 0.9, limb.length === 2 ? 1.2 : 1.15, t);
    const w = fade(R, 1.75 * R, d) * ends;
    const a2 = 1 / ((d * d + 0.09 * R * R) ** 2);
    sx += (p[0] - q[0]) * w * a2;
    sy += (p[1] - q[1]) * w * a2;
    wsum += a2;
  }
  return wsum ? [(sx / wsum) * gain, (sy / wsum) * gain] : [0, 0];
}

/** Smooth soft cap for stacked displacements to avoid wrist/waist pinching while leaving normal values untouched. */
function softLimit(v, knee, ceil) {
  const a = Math.abs(v);
  if (a <= knee) return v;
  const span = ceil - knee;
  const excess = a - knee;
  return Math.sign(v) * (knee + (span * excess) / (span + excess));
}

/** Offset (dx, dy) of the parts of one person at p, before the matte/edge fade. */
function personOffset(m, p) {
  const { f } = m;
  let dx = 0;
  let dy = 0;
  const rel = sub(p, f.neck);
  const v = dot(rel, f.uy);
  const torsoScale = Math.max(f.torso, f.sw * 0.4);
  if (m.slim || m.waist) {
    const a = dot(sub(p, axisAt(f, v)), f.ux);
    const abs = Math.abs(a);
    let kSum = 0;
    if (m.slim) {
      // Tighter falloff keeps walls/doorframes straight outside the silhouette.
      const hw = f.sw * 0.65;
      const hwOut = f.sw * 1.25;
      const finiteTail = Number.isFinite(f.legEnd) ? fade(f.legEnd + 0.1 * torsoScale, f.legEnd + 0.4 * torsoScale, v) : 1;
      const tail = 1 + (finiteTail - 1) * (f.ankleConf ?? (Number.isFinite(f.legEnd) ? 1 : 0));
      const along = smoothstep(-0.08 * torsoScale, 0.2 * torsoScale, v) * tail;
      kSum += m.slim * along * fade(hw, hwOut, abs);
    }
    if (m.waist) {
      const t = (v - 0.7 * torsoScale) / (0.3 * torsoScale);
      if (t > -1 && t < 1) {
        const hw = f.sw * 0.45;
        const hwOut = f.sw * 0.85;
        kSum += m.waist * (1 - t * t) ** 2 * fade(hw, hwOut, abs);
      }
    }
    if (kSum) {
      const k = a * kSum;
      dx += f.ux[0] * k;
      dy += f.ux[1] * k;
    }
  }
  if (m.head) {
    const r = dist(p, f.head.c);
    if (r < 1.65 * f.head.r) {
      const k = -m.head * fade(f.head.r, 1.65 * f.head.r, r);
      dx += (p[0] - f.head.c[0]) * k;
      dy += (p[1] - f.head.c[1]) * k;
    }
  }
  if (m.shoulders) {
    for (const s of m.shoulderPts) {
      const side = smoothSign(dot(sub(s, f.neck), f.ux), f.sw * 0.2);
      if (!side) continue;
      const c = add(s, f.uy, f.sw * 0.1);
      const r = sub(p, c);
      const qx = dot(r, f.ux) / (f.sw * 0.42);
      const qy = dot(r, f.uy) / (f.sw * 0.65);
      const w = handleWeight(qx * qx + qy * qy);
      if (!w) continue;
      // Sample from nearer the neck, so the shoulder moves out (or in, when narrowing).
      dx -= f.ux[0] * side * m.shoulders * w;
      dy -= f.ux[1] * side * m.shoulders * w;
    }
  }
  if (m.arms) {
    let adx = 0;
    let ady = 0;
    for (const limb of m.limbs) {
      const [ax, ay] = armOffset(limb, f.sw, m.arms, p);
      adx += ax;
      ady += ay;
    }
    dx += adx;
    dy += ady;
  }
  // Soft-limit combined displacement magnitude so slim + waist + arms never pinch wrists.
  const mag = Math.hypot(dx, dy);
  const knee = f.sw * 0.26;
  const ceil = f.sw * 0.36;
  if (mag > knee) {
    const clamped = softLimit(mag, knee, ceil);
    const s = clamped / mag;
    dx *= s;
    dy *= s;
  }
  return [dx, dy];
}

/** Smooth per-person leg-stretch source row offset at (x, y). */
function legRowAt(plan, x, y, precomputedQys) {
  const zones = plan.legZones;
  if (!zones?.length) return plan.legs ? legSource(plan.legs, y) : y;
  if (zones.length === 1) {
    const z = zones[0];
    const w = fade(z.sw * 0.75, z.sw * 1.35, Math.abs(x - z.cx));
    if (w <= 0) return y;
    const qy = precomputedQys ? precomputedQys[0] : legSource(z.legs, y);
    return y + (qy - y) * w;
  }
  let dySum = 0;
  let wSum = 0;
  let wMax = 0;
  for (let i = 0; i < zones.length; i++) {
    const z = zones[i];
    const w = fade(z.sw * 0.75, z.sw * 1.35, Math.abs(x - z.cx));
    if (w <= 0) continue;
    const qy = precomputedQys ? precomputedQys[i] : legSource(z.legs, y);
    dySum += (qy - y) * w;
    wSum += w;
    if (w > wMax) wMax = w;
  }
  if (wSum <= 0) return y;
  return y + (dySum / wSum) * wMax;
}

/**
 * Offset of the body warp at destination (x, y): the picture there shows
 * the source at (x + dx, y + dy). The leg stretch maps the row first within
 * each person's spatial mask; the other parts work on the result and stay
 * locked outside the optional person matte.
 */
export function bodyOffset(plan, x, y, precomputedQys = null) {
  const qy = plan.legs ? legRowAt(plan, x, y, precomputedQys) : y;
  const q = [x, qy];
  let dx = 0;
  let dy = 0;
  const people = plan.people;
  if (people.length === 1) {
    const [ox, oy] = personOffset(people[0], q);
    dx = ox;
    dy = oy;
  } else if (people.length > 1) {
    // Softly normalize overlapping multi-person contributions to prevent double-squeeze foldovers.
    let wx = 0;
    let wy = 0;
    let wSum = 0;
    let maxMag = 0;
    for (let i = 0; i < people.length; i++) {
      const [ox, oy] = personOffset(people[i], q);
      const m = Math.hypot(ox, oy);
      if (m <= 0) continue;
      dx += ox;
      dy += oy;
      wx += ox * m;
      wy += oy * m;
      wSum += m;
      if (m > maxMag) maxMag = m;
    }
    const totalMag = Math.hypot(dx, dy);
    if (wSum > maxMag && totalMag > maxMag) {
      const s = maxMag / totalMag;
      dx = (dx * 0.5 + (wx / wSum) * 0.5) * s;
      dy = (dy * 0.5 + (wy / wSum) * 0.5) * s;
    }
  }
  const { W, H, margin, mask } = plan;
  let legDy = qy - y;
  if (mask) {
    const mw = sampleBodyMask(mask, q[0], q[1], W, H);
    dx *= mw;
    dy *= mw;
    legDy *= mw;
  }
  // Near the frame edges the parts fade out, so nothing is pulled in from outside the picture.
  dx *= smoothstep(0, margin, q[0]) * smoothstep(0, margin, W - q[0]);
  dy *= smoothstep(0, margin, q[1]) * smoothstep(0, margin, H - q[1]);
  const sx = clamp(x + dx, 0, W);
  const sy = clamp(y + legDy + dy, 0, H);
  return [sx - x, sy - y];
}

/**
 * Ensure adjacent grid samples remain strictly monotonic (no foldovers or
 * tears) and inside [0, W] x [0, H]. Runs two fast relaxation passes only
 * when a violation is detected.
 */
function clampGridJacobian(data, cols, rows, W, H, minJ = 0.25) {
  const hx = W / (cols - 1);
  const hy = H / (rows - 1);
  const minDx = hx * minJ;
  const minDy = hy * minJ;
  for (let pass = 0; pass < 2; pass++) {
    let any = false;
    // Horizontal monotonicity: (x1 + dx1) - (x0 + dx0) >= minDx  =>  dx1 - dx0 >= minDx - hx
    const maxNegDx = minDx - hx;
    for (let j = 0; j < rows; j++) {
      const rowOff = j * cols * 2;
      for (let i = 0; i + 1 < cols; i++) {
        const a = rowOff + i * 2;
        const b = a + 2;
        const diff = data[b] - data[a];
        if (diff < maxNegDx) {
          const fix = (maxNegDx - diff) * 0.5;
          data[a] -= fix;
          data[b] += fix;
          any = true;
        }
      }
    }
    // Vertical monotonicity: (y1 + dy1) - (y0 + dy0) >= minDy  =>  dy1 - dy0 >= minDy - hy
    const maxNegDy = minDy - hy;
    for (let i = 0; i < cols; i++) {
      for (let j = 0; j + 1 < rows; j++) {
        const a = (j * cols + i) * 2 + 1;
        const b = a + cols * 2;
        const diff = data[b] - data[a];
        if (diff < maxNegDy) {
          const fix = (maxNegDy - diff) * 0.5;
          data[a] -= fix;
          data[b] += fix;
          any = true;
        }
      }
    }
    if (!any) break;
  }
  for (let j = 0; j < rows; j++) {
    const y = (j * H) / (rows - 1);
    const rowOff = j * cols * 2;
    for (let i = 0; i < cols; i++) {
      const x = (i * W) / (cols - 1);
      const idx = rowOff + i * 2;
      data[idx] = clamp(x + data[idx], 0, W) - x;
      data[idx + 1] = clamp(y + data[idx + 1], 0, H) - y;
    }
  }
}

/**
 * The offset field on a grid over the source (cols x rows points from
 * corner to corner, at most `cells` cells along the longer side), as x, y
 * pairs row by row from the top. Caches legSource(y) per row (~99% fewer
 * binary searches) and enforces Jacobian monotonicity + border clamping.
 */
export function bodyGrid(plan, cells = 128) {
  const { W, H } = plan;
  const step = Math.max(W, H) / cells;
  const cols = Math.max(2, Math.round(W / step) + 1);
  const rows = Math.max(2, Math.round(H / step) + 1);
  const data = new Float32Array(cols * rows * 2);
  const zones = plan.legZones?.length ? plan.legZones : null;
  const rowQys = zones ? new Float64Array(zones.length) : null;
  for (let j = 0; j < rows; j++) {
    const y = (j * H) / (rows - 1);
    if (zones) {
      for (let z = 0; z < zones.length; z++) rowQys[z] = legSource(zones[z].legs, y);
    }
    const rowOff = j * cols * 2;
    for (let i = 0; i < cols; i++) {
      const [dx, dy] = bodyOffset(plan, (i * W) / (cols - 1), y, rowQys);
      data[rowOff + i * 2] = dx;
      data[rowOff + i * 2 + 1] = dy;
    }
  }
  clampGridJacobian(data, cols, rows, W, H);
  return { cols, rows, data };
}

/** Bilinear read of a grid at source point (x, y), as LAYER_FS does it. */
export function sampleGrid(grid, W, H, x, y) {
  const { cols, rows, data } = grid;
  const gx = clamp((x / W) * (cols - 1), 0, cols - 1);
  const gy = clamp((y / H) * (rows - 1), 0, rows - 1);
  const i = Math.min(Math.floor(gx), cols - 2);
  const j = Math.min(Math.floor(gy), rows - 2);
  const fx = gx - i;
  const fy = gy - j;
  const at = (c, r, k) => data[(r * cols + c) * 2 + k];
  const lerp2 = (k) => {
    const top = at(i, j, k) * (1 - fx) + at(i + 1, j, k) * fx;
    const bottom = at(i, j + 1, k) * (1 - fx) + at(i + 1, j + 1, k) * fx;
    return top * (1 - fy) + bottom * fy;
  };
  return [lerp2(0), lerp2(1)];
}
