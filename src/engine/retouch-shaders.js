/**
 * GLSL ES 3.00 source-space shaders for skin retouch, frequency separation,
 * blemish reconstruction, face fixes, makeup, and hair recoloring.
 * Executed before LAYER_FS by engine/retouch-pass.js.
 */

const HEAD = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 outColor;
`;

const LUMA_GLSL = `
float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
`;

/**
 * Inclusive rotated elliptical CbCr skin locus with lowered luminance floor
 * so deep skin tones and shadowed areas are retained.
 */
export const SKIN_W_GLSL = `
float skinW(vec3 c) {
  float cb = 0.5 - 0.168736 * c.r - 0.331264 * c.g + 0.5 * c.b;
  float cr = 0.5 + 0.5 * c.r - 0.418688 * c.g - 0.081312 * c.b;
  float y = dot(c, vec3(0.299, 0.587, 0.114));
  vec2 d = vec2(cb - 0.415, cr - 0.590);
  // Major axis along the (-1, +1) CbCr skin diagonal (~-40 deg).
  vec2 rot = vec2(0.766 * d.x - 0.643 * d.y, 0.643 * d.x + 0.766 * d.y);
  float ell = length(rot / vec2(0.155, 0.075));
  return (1.0 - smoothstep(0.78, 1.28, ell)) * smoothstep(0.025, 0.10, y);
}
`;

/**
 * Triangular-PDF ordered dithering (+/-0.5/255) for RGBA8 fallback targets
 * when float color attachments are unavailable.
 */
export const TPDF_DITHER_GLSL = `
float hash12_d(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
vec3 tpdfDither(vec3 c, vec2 fragCoord) {
  float n = (hash12_d(fragCoord) + hash12_d(fragCoord + vec2(17.0, 31.0)) - 1.0) * (0.5 / 255.0);
  return clamp(c + n, 0.0, 1.0);
}
`;

/**
 * Separable edge-preserving Low-Frequency (LF) bilateral pass.
 * Run horizontally then vertically with u_dir = (stepPx / w, 0) and (0, stepPx / h).
 */
export const RETOUCH_LF_FS = `${HEAD}
uniform sampler2D u_tex;
uniform vec2 u_dir;
uniform float u_sigmaR;
void main() {
  vec4 c0 = texture(u_tex, v_uv);
  vec3 center = c0.rgb;
  vec3 acc = center;
  float wsum = 1.0;
  float invR2 = 1.0 / max(2.0 * u_sigmaR * u_sigmaR, 1e-5);
  for (int i = -4; i <= 4; i++) {
    if (i == 0) continue;
    float fi = float(i);
    vec3 s = texture(u_tex, v_uv + u_dir * fi).rgb;
    vec3 d = s - center;
    float w = exp(-(fi * fi) * 0.14 - dot(d, d) * invR2);
    acc += s * w;
    wsum += w;
  }
  outColor = vec4(acc / wsum, c0.a);
}
`;

/**
 * Dual-Scale Frequency Separation combine pass:
 *  - HF = src - LF_base (pores, fine grain, vellus hair)
 *  - smooth: LF_base + HF * poreRetention (keeps natural pores sharp even at smooth=100)
 *  - even: wider-radius LF chroma equalization without touching HF luminance
 *  - brighten: shadow-weighted skin luminance lift
 *  - sharpen: HF detail boost on non-skin person features (eyes, brows, hair)
 */
export const RETOUCH_COMBINE_FS = `${HEAD}
uniform sampler2D u_src;
uniform sampler2D u_lf;
uniform int u_matteOn;
uniform sampler2D u_matteTex;
uniform vec4 u_retouch;      // smooth, even, brighten, sharpen (0..1)
uniform vec2 u_evenStep;     // wider-radius chroma equalization step in UV
uniform int u_dither;
${LUMA_GLSL}
${SKIN_W_GLSL}
${TPDF_DITHER_GLSL}
void main() {
  vec4 s0 = texture(u_src, v_uv);
  vec3 c = s0.rgb;
  vec3 lf = texture(u_lf, v_uv).rgb;
  float person = u_matteOn == 1 ? smoothstep(0.25, 0.6, texture(u_matteTex, v_uv).a) : (u_matteOn == 2 ? 0.0 : 1.0);
  float w0 = skinW(c) * person;

  vec3 hf = c - lf;
  vec3 lfOut = lf;

  // Wider-radius LF chroma equalization (does not touch HF luminance).
  if (w0 > 0.0 && u_retouch.y > 0.0) {
    vec3 wide = vec3(0.0);
    float ww = 0.0;
    for (int k = 0; k < 8; k++) {
      float a = float(k) * 0.78539816;
      vec2 off = vec2(cos(a), sin(a)) * u_evenStep;
      vec3 s1 = texture(u_lf, v_uv + off).rgb;
      vec3 s2 = texture(u_lf, v_uv + off * 2.0).rgb;
      float sk1 = skinW(s1);
      float sk2 = skinW(s2);
      wide += s1 * sk1 + s2 * sk2;
      ww += sk1 + sk2;
    }
    if (ww > 1e-4) {
      vec3 avg = wide / ww;
      float l = luma(lfOut);
      vec3 chroma = mix(lfOut - l, avg - luma(avg), u_retouch.y * 0.72 * w0);
      lfOut = l + chroma;
    }
  }

  // Recombine LF_retouched + HF * poreRetention.
  // Keep stronger HF where detail is high-contrast (vellus hair, lashes, brows).
  float hfMag = length(hf);
  float hairPreserve = smoothstep(0.04, 0.14, hfMag);
  float poreRetention = mix(1.0, mix(0.55, 0.92, hairPreserve), u_retouch.x * w0);
  vec3 outc = mix(c, lfOut + hf * poreRetention, max(w0 * step(1e-4, u_retouch.x + u_retouch.y), 0.0));

  if (w0 > 0.0 && u_retouch.z > 0.0) {
    float l = luma(outc);
    outc *= 1.0 + u_retouch.z * 0.35 * w0 * (1.0 - l);
  }
  if (u_retouch.w > 0.0) {
    outc += hf * u_retouch.w * 1.6 * (1.0 - w0) * person;
  }
  outc = clamp(outc, 0.0, 1.0);
  if (u_dither == 1) outc = tpdfDither(outc, gl_FragCoord.xy);
  outColor = vec4(outc, s0.a);
}
`;

/**
 * Source-space face fixes (texture-preserving 3-scale blemish reconstruction,
 * dark circles, teeth whitening, lip tint), makeup, and hair recoloring.
 */
export const RETOUCH_FACE_FS = `${HEAD}
uniform sampler2D u_tex;
uniform vec2 u_texel;
uniform vec2 u_srcSize;
uniform int u_faceFixOn;
uniform sampler2D u_faceMask;
uniform vec4 u_faceMaskRect;
uniform vec4 u_faceFix;      // blemishes, darkCircles, teeth, lips (0..1)
uniform vec3 u_lipColor;
uniform float u_spotR;
uniform int u_makeupOn;
uniform sampler2D u_makeupMask;
uniform sampler2D u_sculptMask;
uniform vec4 u_makeupRect;
uniform vec4 u_makeup;       // blush, eyeshadow, eyeliner, brows (0..1)
uniform vec2 u_sculpt;       // contour, highlight (0..1)
uniform vec3 u_blushColor, u_shadowColor, u_linerColor, u_browColor, u_contourColor, u_glowColor;
uniform int u_hairOn;
uniform sampler2D u_hairTex;
uniform vec4 u_hairRect;
uniform vec2 u_hairTexel;
uniform vec3 u_hairColor;
uniform float u_hairAmount, u_hairLuma;
uniform int u_dither;
${LUMA_GLSL}
${SKIN_W_GLSL}
${TPDF_DITHER_GLSL}

vec2 srcPx(vec2 uv) { return vec2(uv.x, 1.0 - uv.y) * u_srcSize; }

vec4 faceMaskAt(vec2 uv) {
  vec2 m = (srcPx(uv) - u_faceMaskRect.xy) / u_faceMaskRect.zw;
  if (m.x <= 0.0 || m.y <= 0.0 || m.x >= 1.0 || m.y >= 1.0) return vec4(0.0);
  return texture(u_faceMask, m);
}

float spotV(vec3 s) { return luma(s) - 0.5 * max(s.r - s.g - 0.1, 0.0); }

// 3-scale masked annular blemish reconstruction:
// Weights ring samples by skinW(s), faceMask.r, and inverse distance from ring
// median (rejecting hair/lash/shadow outliers), then re-injects HF skin detail
// from the cleanest adjacent ring sector. Backs off at structural edges/creases.
vec3 clearSpots(vec2 uv, vec3 c, float amt) {
  float v = spotV(c);
  // Local gradient / hair guard at both 1px and spot-radius scale.
  vec2 gStep = max(u_texel, vec2(u_spotR * 0.5) / u_srcSize);
  float gx1 = luma(texture(u_tex, uv + vec2(u_texel.x, 0.0)).rgb) - luma(texture(u_tex, uv - vec2(u_texel.x, 0.0)).rgb);
  float gy1 = luma(texture(u_tex, uv + vec2(0.0, u_texel.y)).rgb) - luma(texture(u_tex, uv - vec2(0.0, u_texel.y)).rgb);
  float gx2 = luma(texture(u_tex, uv + vec2(gStep.x, 0.0)).rgb) - luma(texture(u_tex, uv - vec2(gStep.x, 0.0)).rgb);
  float gy2 = luma(texture(u_tex, uv + vec2(0.0, gStep.y)).rgb) - luma(texture(u_tex, uv - vec2(0.0, gStep.y)).rgb);
  float maxGrad = max(length(vec2(gx1, gy1)), length(vec2(gx2, gy2)));
  float edgeGuard = 1.0 - smoothstep(0.04, 0.14, maxGrad);
  if (edgeGuard <= 0.005) return c;

  vec3 fill = c;
  float best = 0.0;
  vec3 s[12];
  float sv[12];
  float sw[12];

  for (int sc = 1; sc <= 3; sc++) {
    vec2 r = vec2(u_spotR * float(sc)) / u_srcSize;
    float wSum0 = 0.0;
    float med = 0.0;
    for (int k = 0; k < 12; k++) {
      float a = float(k) * 0.5235988 + float(sc) * 0.25;
      vec2 suv = uv + vec2(cos(a), sin(a)) * r;
      s[k] = texture(u_tex, suv).rgb;
      sv[k] = spotV(s[k]);
      sw[k] = skinW(s[k]) * faceMaskAt(suv).r;
      float w0 = sw[k] + 0.02;
      med += sv[k] * w0;
      wSum0 += w0;
    }
    med /= max(wSum0, 1e-4);

    // 2 IRLS iterations to converge to the skin-weighted ring median.
    for (int it = 0; it < 2; it++) {
      float num = 0.0;
      float den = 0.0;
      for (int k = 0; k < 12; k++) {
        float w = (sw[k] + 0.01) / (0.010 + abs(sv[k] - med));
        num += sv[k] * w;
        den += w;
      }
      med = num / max(den, 1e-4);
    }

    // Structural crease/edge guard: opposite ring samples diverge across a crease or shadow edge.
    float maxOppDiff = 0.0;
    for (int k = 0; k < 6; k++) {
      maxOppDiff = max(maxOppDiff, abs(sv[k] - sv[k + 6]));
    }
    float creaseGuard = 1.0 - smoothstep(0.06, 0.14, maxOppDiff);
    if (creaseGuard <= 0.01) continue;

    // Hair/line guard: if >= 3 ring samples are as dark as the center, it's a hair or crease.
    float darkCount = 0.0;
    vec3 ringLF = vec3(0.0);
    float ringW = 0.0;
    int bestK = 0;
    float bestScore = -1.0;
    for (int k = 0; k < 12; k++) {
      if (sv[k] < v + 0.01) darkCount += 1.0;
      float dMed = abs(sv[k] - med);
      float w = sw[k] / ((0.010 + dMed) * (0.010 + dMed));
      ringLF += s[k] * w;
      ringW += w;
      if (w > bestScore) {
        bestScore = w;
        bestK = k;
      }
    }
    if (darkCount >= 3.0 || ringW <= 1e-4) continue;
    ringLF /= ringW;

    float wDetect = smoothstep(0.012, 0.045, med - v) * creaseGuard;
    if (wDetect > best) {
      best = wDetect;
      // Re-inject local HF skin detail from cleanest adjacent ring sector.
      float ba = float(bestK) * 0.5235988 + float(sc) * 0.25;
      vec2 buv = uv + vec2(cos(ba), sin(ba)) * r;
      vec3 bAvg = 0.25 * (
        texture(u_tex, buv + vec2(u_texel.x, 0.0)).rgb +
        texture(u_tex, buv - vec2(u_texel.x, 0.0)).rgb +
        texture(u_tex, buv + vec2(0.0, u_texel.y)).rgb +
        texture(u_tex, buv - vec2(0.0, u_texel.y)).rgb
      );
      vec3 hf = s[bestK] - bAvg;
      fill = clamp(ringLF + hf, 0.0, 1.0);
    }
  }
  return mix(c, fill, best * amt * edgeGuard * skinW(fill));
}

vec3 faceFix(vec2 uv, vec3 c) {
  vec4 m = faceMaskAt(uv);
  if (m.r + m.g + m.b + m.a <= 0.0) return c;
  if (u_faceFix.x > 0.0 && m.r > 0.0) c = clearSpots(uv, c, u_faceFix.x * m.r);
  if (u_faceFix.y > 0.0 && m.g > 0.0) {
    float k = u_faceFix.y * m.g;
    c = pow(c, vec3(1.0 - 0.42 * k));
    c *= vec3(1.0 + 0.03 * k, 1.0 + 0.01 * k, 1.0 - 0.06 * k);
  }
  if (u_faceFix.z > 0.0 && m.a > 0.0) {
    float l = luma(c);
    float red = c.r - 0.5 * (c.g + c.b);
    float k = u_faceFix.z * m.a * smoothstep(0.16, 0.38, l) * (1.0 - smoothstep(0.07, 0.17, red));
    float yellow = max(0.5 * (c.r + c.g) - c.b, 0.0);
    c = mix(c, vec3(l), k * clamp(0.35 + yellow * 4.0, 0.0, 0.85));
    c += (1.0 - c) * 0.22 * k;
  }
  if (u_faceFix.w > 0.0 && m.b > 0.0) {
    float l = luma(c);
    float tl = max(luma(u_lipColor), 0.04);
    vec3 tint = clamp(u_lipColor * (l / tl), 0.0, 1.0);
    c = mix(c, tint, u_faceFix.w * m.b * 0.7);
  }
  return clamp(c, 0.0, 1.0);
}

vec3 softLight(vec3 b, vec3 s) {
  vec3 d = mix(((16.0 * b - 12.0) * b + 4.0) * b, sqrt(b), step(0.25, b));
  return mix(b - (1.0 - 2.0 * s) * b * (1.0 - b), b + (2.0 * s - 1.0) * (d - b), step(0.5, s));
}

vec3 hueOf(vec3 col) { return min(col / max(luma(col), 0.05), vec3(1.8)); }

vec3 makeup(vec2 uv, vec3 c) {
  vec2 m = (srcPx(uv) - u_makeupRect.xy) / u_makeupRect.zw;
  if (m.x <= 0.0 || m.y <= 0.0 || m.x >= 1.0 || m.y >= 1.0) return c;
  vec4 k = texture(u_makeupMask, m) * u_makeup;
  vec2 s = texture(u_sculptMask, m).rg * u_sculpt;
  if (k.r + k.g + k.b + k.a + s.x + s.y <= 0.0) return c;
  float skin = mix(0.35, 1.0, skinW(c));
  if (s.x > 0.0) {
    vec3 shade = u_contourColor / max(max(u_contourColor.r, max(u_contourColor.g, u_contourColor.b)), 0.05);
    c = mix(c, c * mix(vec3(1.0), shade, 0.55) * 0.82, s.x * skin * 0.7);
  }
  if (s.y > 0.0) c = mix(c, 1.0 - (1.0 - c) * (1.0 - u_glowColor * 0.5), s.y * skin * 0.75);
  if (k.r > 0.0) c = mix(c, mix(softLight(c, u_blushColor), min(c * hueOf(u_blushColor), vec3(1.0)), 0.2), k.r * skin * 0.85);
  if (k.g > 0.0) c = mix(c, c * u_shadowColor * 1.35, k.g * 0.8);
  if (k.a > 0.0) {
    vec3 pigment = u_browColor * (0.75 + 0.5 * luma(c));
    c = mix(c, min(c, mix(c * hueOf(u_browColor) * 0.75, pigment, 0.5)), k.a * 0.75);
  }
  if (k.b > 0.0) c = mix(c, u_linerColor * (0.8 + 0.4 * luma(c)), k.b * 0.92);
  return clamp(c, 0.0, 1.0);
}

float hairAt(vec2 uv, vec2 h, vec3 rgb) {
  vec2 st = u_hairRect.zw * u_hairTexel / u_srcSize * vec2(1.0, -1.0);
  float acc = 0.0;
  float wsum = 0.0;
  for (int i = -1; i <= 1; i++) for (int j = -1; j <= 1; j++) {
    vec2 o = vec2(float(i), float(j));
    vec3 d = texture(u_tex, uv + o * st).rgb - rgb;
    float w = exp(-dot(o, o) * 0.4 - dot(d, d) * 40.0);
    acc += texture(u_hairTex, h + o * u_hairTexel).r * w;
    wsum += w;
  }
  return smoothstep(0.35, 0.85, acc / max(wsum, 1e-5));
}

vec3 hairRecolor(vec2 uv, vec3 c) {
  vec2 hp = (srcPx(uv) - u_hairRect.xy) / u_hairRect.zw;
  if (hp.x <= 0.0 || hp.y <= 0.0 || hp.x >= 1.0 || hp.y >= 1.0) return c;
  if (texture(u_hairTex, hp).r < 0.02) return c;
  float h = hairAt(uv, hp, c);
  if (h <= 0.0) return c;
  float l = luma(c);
  float rel = pow(l / max(u_hairLuma, 0.03), 0.85);
  vec3 scaled = u_hairColor * rel;
  float over = max(max(scaled.r, max(scaled.g, scaled.b)) - 1.0, 0.0);
  scaled += over * 0.6;
  vec3 shifted = u_hairColor + (l - u_hairLuma) * 0.7;
  vec3 tgt = clamp(mix(shifted, scaled, smoothstep(0.06, 0.3, luma(u_hairColor))), 0.0, 1.0);
  return mix(c, tgt, u_hairAmount * h);
}

void main() {
  vec4 s0 = texture(u_tex, v_uv);
  vec3 c = s0.rgb;
  if (u_faceFixOn == 1) c = faceFix(v_uv, c);
  if (u_makeupOn == 1) c = makeup(v_uv, c);
  if (u_hairOn == 1) c = hairRecolor(v_uv, c);
  if (u_dither == 1) c = tpdfDither(c, gl_FragCoord.xy);
  outColor = vec4(c, s0.a);
}
`;
