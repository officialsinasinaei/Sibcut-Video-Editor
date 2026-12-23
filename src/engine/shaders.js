/**
 * GLSL ES 3.00 sources. All shaders are original. Effects and transitions
 * are compiled lazily, one small program per id, so only looks in use cost
 * anything.
 */
import { FX_LIB, EXTRA_EFFECT_SHADERS } from './effects-extra.js';
import { TR_LIB, TRANSITION_SHADERS } from './transition-shaders.js';
import { BODY_EFFECT_SHADERS } from './body-effects.js';

export const QUAD_VS = `#version 300 es
in vec2 a_pos;
uniform mat3 u_matrix;   // unit quad (-0.5..0.5) to clip space
uniform vec4 u_uvRect;   // x, y, w, h of the sampled region
uniform vec2 u_flip;
out vec2 v_uv;
out vec2 v_quad;
void main() {
  vec3 p = u_matrix * vec3(a_pos, 1.0);
  gl_Position = vec4(p.xy, 0.0, 1.0);
  vec2 q = a_pos + 0.5;
  v_quad = q;
  q = mix(q, 1.0 - q, u_flip);
  v_uv = u_uvRect.xy + q * u_uvRect.zw;
}`;

export const FULL_VS = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = a_pos + 0.5;
  gl_Position = vec4(a_pos * 2.0, 0.0, 1.0);
}`;

/**
 * Shared color grading used by layers, filter clips and adjustment clips.
 * Order: clarity, light (exposure .. brilliance), white balance, color
 * wheels, HSL, saturation and vibrance, curves, LUT, then the filter look
 * (mono, split toning), fade, vignette and grain. The optional stages are
 * switched by integer uniforms so ungraded clips skip them.
 */
const COLOR_FN = `
uniform float u_brightness, u_contrast, u_saturation, u_exposure, u_temperature, u_tint;
uniform float u_highlights, u_shadows, u_fade, u_vignette, u_grain, u_sharpen, u_mono;
uniform float u_vibrance, u_whites, u_blacks, u_brilliance, u_clarity;
uniform vec3 u_shadowTint, u_highlightTint;
uniform float u_splitAmount, u_time;
uniform int u_hslOn;
uniform vec3 u_hsl[8];          // per hue range: hue shift (degrees), saturation, value
uniform int u_wheelsOn;
uniform vec3 u_lift, u_gamma, u_gain, u_offset;
uniform int u_curvesOn;
uniform sampler2D u_curves;     // 256 x 1: master, red, green, blue lookups
uniform int u_lutOn;
uniform mediump sampler3D u_lut;
uniform float u_lutSize, u_lutMix;
uniform vec3 u_lutMin, u_lutMax;
float g_local = -1.0;           // neighborhood luma for clarity, set by main()
float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
float hash12(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
vec3 toHsv(vec3 c) {
  float mx = max(c.r, max(c.g, c.b));
  float mn = min(c.r, min(c.g, c.b));
  float d = mx - mn;
  float h = 0.0;
  if (d > 1e-5) {
    if (mx == c.r) h = mod((c.g - c.b) / d, 6.0);
    else if (mx == c.g) h = (c.b - c.r) / d + 2.0;
    else h = (c.r - c.g) / d + 4.0;
  }
  return vec3(h / 6.0, mx > 0.0 ? d / mx : 0.0, mx);
}
vec3 fromHsv(vec3 c) {
  vec3 k = mod(vec3(5.0, 3.0, 1.0) + c.x * 6.0, 6.0);
  return c.z - c.z * c.y * clamp(min(k, 4.0 - k), 0.0, 1.0);
}
const float HUE_AT[9] = float[9](0.0, 30.0, 60.0, 120.0, 180.0, 220.0, 270.0, 310.0, 360.0);
vec3 hslRanges(vec3 c) {
  vec3 hsv = toHsv(clamp(c, 0.0, 1.0));
  float h = hsv.x * 360.0;
  vec3 adj = vec3(0.0);
  // Neighboring ranges blend smoothly: full strength at a range's center, none at the next center.
  for (int i = 0; i < 8; i++) {
    if (h <= HUE_AT[i + 1]) {
      float t = (h - HUE_AT[i]) / (HUE_AT[i + 1] - HUE_AT[i]);
      t = t * t * (3.0 - 2.0 * t);
      adj = mix(u_hsl[i], u_hsl[(i + 1) % 8], t);
      break;
    }
  }
  float w = smoothstep(0.02, 0.2, hsv.y); // greys stay put
  hsv.x = fract(hsv.x + adj.x * w / 360.0 + 1.0);
  hsv.y = clamp(hsv.y * (1.0 + adj.y * w), 0.0, 1.0);
  hsv.z = max(0.0, hsv.z * (1.0 + adj.z * w));
  return fromHsv(hsv);
}
vec4 curveTap(float x) { return texture(u_curves, vec2(clamp(x, 0.0, 1.0) * 0.99609375 + 0.001953125, 0.5)); }
vec3 curves(vec3 c) {
  c = clamp(c, 0.0, 1.0);
  float l = luma(c);
  c = clamp(c + (curveTap(l).r - l), 0.0, 1.0);
  return vec3(curveTap(c.r).g, curveTap(c.g).b, curveTap(c.b).a);
}
vec3 wheels(vec3 c) {
  c += u_lift * (1.0 - clamp(c, 0.0, 1.0));
  c *= 1.0 + u_gain;
  c = pow(max(c, 0.0), 1.0 / max(1.0 + u_gamma, vec3(0.05)));
  return c + u_offset;
}
vec3 lookup(vec3 c) {
  vec3 x = clamp((c - u_lutMin) / (u_lutMax - u_lutMin), 0.0, 1.0);
  vec3 uvw = x * ((u_lutSize - 1.0) / u_lutSize) + 0.5 / u_lutSize;
  return mix(c, texture(u_lut, uvw).rgb, u_lutMix);
}
vec3 grade(vec3 c, vec2 uv, vec2 px) {
  if (u_clarity != 0.0 && g_local >= 0.0) {
    float l0 = clamp(luma(c), 0.0, 1.0);
    c += (l0 - g_local) * u_clarity * 0.012 * (0.35 + 0.65 * (1.0 - abs(l0 * 2.0 - 1.0)));
  }
  c *= exp2(u_exposure * 0.015);
  c += u_brightness * 0.0025;
  c = (c - 0.5) * (1.0 + u_contrast * 0.01) + 0.5;
  float l = luma(c);
  c += u_shadows * 0.003 * (1.0 - smoothstep(0.0, 0.55, l));
  c += u_highlights * 0.003 * smoothstep(0.45, 1.0, l);
  if (u_whites != 0.0 || u_blacks != 0.0) {
    l = luma(c);
    c += u_whites * 0.0035 * smoothstep(0.5, 1.05, l);
    c += u_blacks * 0.003 * (1.0 - smoothstep(-0.05, 0.4, l));
  }
  if (u_brilliance != 0.0) {
    l = clamp(luma(c), 0.0, 1.0);
    float b = u_brilliance * 0.01;
    c += b * (0.28 * smoothstep(0.0, 0.45, l) * (1.0 - l) - 0.12 * smoothstep(0.65, 1.0, l));
    c = mix(vec3(luma(c)), c, 1.0 + b * 0.12);
  }
  c.r += u_temperature * 0.0011; c.b -= u_temperature * 0.0011;
  c.g -= u_tint * 0.0009; c.r += u_tint * 0.0003; c.b += u_tint * 0.0003;
  if (u_wheelsOn == 1) c = wheels(c);
  if (u_hslOn == 1) c = hslRanges(c);
  l = luma(c);
  c = mix(vec3(l), c, max(0.0, 1.0 + u_saturation * 0.01));
  if (u_vibrance != 0.0) {
    float s = clamp(max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b)), 0.0, 1.0);
    c = mix(vec3(l), c, max(0.0, 1.0 + u_vibrance * 0.012 * (1.0 - s)));
  }
  if (u_curvesOn == 1) c = curves(c);
  if (u_lutOn == 1) c = lookup(c);
  if (u_curvesOn == 1 || u_lutOn == 1) l = luma(c);
  c = mix(c, vec3(l), u_mono);
  if (u_splitAmount > 0.0) {
    l = clamp(luma(c), 0.0, 1.0);
    vec3 sh = mix(c, u_shadowTint * (l * 2.0 + 0.2), (1.0 - l) * u_splitAmount);
    c = mix(sh, mix(sh, u_highlightTint * (l + 0.15), l * u_splitAmount), l);
  }
  c = mix(c, c * 0.82 + 0.13, clamp(u_fade * 0.01, -1.0, 1.0));
  if (u_vignette != 0.0) {
    float d = distance(uv, vec2(0.5));
    c *= 1.0 - u_vignette * 0.01 * smoothstep(0.25, 0.85, d) * 0.9;
  }
  if (u_grain > 0.0) c += (hash12(uv / px + fract(u_time) * 97.0) - 0.5) * u_grain * 0.0025;
  return clamp(c, 0.0, 1.0);
}
`;

/** GLSL for localLuma(uv): mean luma on two rings about 1.2% of the width out (clarity). sample(uv) returns straight RGB. */
const localLumaFn = (sample) => `
float localLuma(vec2 uv) {
  vec2 r = vec2(0.012, 0.012 * u_texel.y / u_texel.x);
  float s = 0.0;
  for (int i = 0; i < 12; i++) {
    float a = float(i) * 1.0472 + (i < 6 ? 0.0 : 0.5236);
    s += luma(${sample}(uv + vec2(cos(a), sin(a)) * r * (i < 6 ? 0.5 : 1.0)));
  }
  return s / 12.0;
}`;

export const LAYER_FS = `#version 300 es
precision highp float;
in vec2 v_uv;
in vec2 v_quad;
uniform sampler2D u_tex;
uniform float u_opacity;
uniform vec2 u_texel;
uniform float u_blur;
uniform int u_chroma;
uniform vec3 u_keyColor;
uniform float u_keyStrength, u_keySpill;
uniform int u_maskOn;        // clip masks, rasterized to a coverage texture (engine/mask-raster.js)
uniform sampler2D u_maskTex;
uniform vec4 u_maskRect;
uniform int u_matteOn;       // person matte (engine/cutout.js): 1 = bound, 2 = not ready yet
uniform int u_matteHasFgr;   // 1 when u_matteTex carries decontaminated foreground RGB + alpha
uniform vec2 u_matteStep;    // 1 / matte texture size for edge-guided upsampling
uniform int u_cutOn;         // background removal keeps only the person
uniform sampler2D u_matteTex;
uniform int u_maskColor;     // 1: the clip's masks limit its color instead of cutting it
uniform int u_colorTarget;   // color only on: 0 everything, 1 the person, 2 the background
uniform int u_retouchOn;     // skin retouch (model/retouch.js)
uniform vec4 u_retouch;      // smooth, even, brighten, sharpen (0..1)
uniform vec2 u_matteWin;
uniform float u_edgePos;
uniform int u_premultiplied;
uniform vec2 u_srcSize;      // source size in pixels (face tools work in source pixels, y down)
uniform int u_warpFaces;     // face shape (engine/face-render.js): faces with warp handles, 0 = off
uniform highp sampler2D u_warpTex; // handles, one column each: (center, move), shape matrix, (scale)
uniform vec4 u_warpFace[3];  // per face: center, reach, first handle
uniform vec3 u_warpEnd;      // per face: one past its last handle
uniform int u_faceFixOn;     // skin fixes placed by face landmarks
uniform sampler2D u_faceMask; // R spot-free skin, G under the eyes, B lips, A inside the mouth
uniform vec4 u_faceMaskRect; // where the masks sit in source pixels
uniform vec4 u_faceFix;      // blemishes, dark circles, teeth, lips (0..1)
uniform vec3 u_lipColor;
uniform float u_spotR;       // spot search radius in source pixels
uniform int u_hairOn;        // hair color
uniform sampler2D u_hairTex; // hair matte (R) of the square u_hairRect (source pixels), rows top first
uniform vec4 u_hairRect;
uniform vec2 u_hairTexel;
uniform vec3 u_hairColor;
uniform float u_hairAmount, u_hairLuma;
uniform int u_bodyOn;        // body shape (engine/body-render.js)
uniform highp sampler2D u_bodyTex; // offset field on a grid over the source (source px, RG float, rows top first)
uniform int u_makeupOn;      // makeup placed by face landmarks
uniform sampler2D u_makeupMask; // R blush, G eyeshadow, B eyeliner, A brows
uniform sampler2D u_sculptMask; // R contour, G highlight, B sclera, A iris
uniform vec4 u_makeupRect;   // where the makeup masks sit in source pixels
uniform vec4 u_makeup;       // blush, eyeshadow, eyeliner, brows (0..1)
uniform vec2 u_sculpt;       // contour, highlight (0..1)
uniform vec3 u_blushColor, u_shadowColor, u_linerColor, u_browColor, u_contourColor, u_glowColor;
uniform int u_retouchCompare;   // 0 = normal, 1 = full bypass/original, 2 = split wipe
uniform float u_retouchSplit;   // 0..1: left of v_uv.x shows original, right shows retouched
uniform int u_skinMasterOn;     // 0 = unbound (master 1.0), 1 = use u_skinMaster
uniform float u_skinMaster;     // 0..1 master multiplier / bypass gate for u_retouch
uniform float u_porePreserve;   // 0..1 high-frequency pore/texture preservation
uniform int u_eyeFxOn;          // 1 when eye whitening or eye sparkle is active
uniform float u_eyeWhiten;      // 0..1 blink-gated sclera whitening
uniform float u_eyeSparkle;     // 0..1 blink-gated iris clarity + catchlight
uniform float u_hairShine;      // 0..1 hair gloss highlight boost
uniform float u_hairRootFeather; // 0..1 soft root edge feathering
uniform int u_parseOn;          // 1 when BiSeNet semantic face parse masks are bound (units 14, 15)
uniform int u_parseAvail;       // 1 when BiSeNet face parser is available on this platform
uniform sampler2D u_parseMask;  // R=skin+nose, G=lips, B=mouth/teeth, A=hair (top-down, soft 0..1)
uniform sampler2D u_parseFeat;  // R=brows, G=eyes, B=neck, A=faceUnion (top-down, soft 0..1)
uniform vec4 u_parseRect;       // source px [rx, ry, rw, rh] (y down) where parse textures live
uniform int u_faceMaskOn;       // 1 when MediaPipe u_faceMask (unit 8) is bound
uniform int u_makeupMaskOn;     // 1 when MediaPipe u_makeupMask/u_sculptMask (units 12, 13) are bound
uniform int u_hairMaskOn;       // 1 when MediaPipe u_hairTex (unit 9) is bound
out vec4 outColor;
${COLOR_FN}
vec4 tap(vec2 uv) {
  vec4 s = texture(u_tex, uv);
  if (u_premultiplied == 1 && s.a > 0.0) s.rgb /= s.a;
  return s;
}
vec3 tapRgb(vec2 uv) { return tap(uv).rgb; }
${localLumaFn('tapRgb')}
vec2 rgb2uv(vec3 c) { return vec2(-0.169 * c.r - 0.331 * c.g + 0.5 * c.b, 0.5 * c.r - 0.419 * c.g - 0.081 * c.b); }
// Masks are drawn on the picture, so they are sampled at the source uv (crop and flip included).
float maskAlpha(vec2 uv) {
  if (u_maskOn == 0) return 1.0;
  return texture(u_maskTex, u_maskRect.xy + uv * u_maskRect.zw).a;
}
// Sample the continuous high-resolution alpha matte with sharp color-guided
// joint-bilateral edge snapping against full-res source RGB. Sets un-windowed
// rawAlphaOut for true optical unmixing and returns the user-windowed alpha.
float samplePersonMatteRaw(vec2 uv, vec3 srcRgb, out float rawAlphaOut) {
  float a0 = texture(u_matteTex, uv).a;
  if (u_matteStep.x <= 0.0 || (abs(u_edgePos) <= 0.01 && (a0 <= 0.004 || a0 >= 0.996))) {
    rawAlphaOut = a0;
    return smoothstep(u_matteWin.x, u_matteWin.y, a0);
  }
  float aEdge = a0;
  if (abs(u_edgePos) > 0.01) {
    vec2 eStep = max(u_matteStep * (0.25 + 1.15 * abs(u_edgePos)), u_texel * (1.0 + 3.5 * abs(u_edgePos)));
    float n1 = texture(u_matteTex, uv + vec2(eStep.x, 0.0)).a;
    float n2 = texture(u_matteTex, uv - vec2(eStep.x, 0.0)).a;
    float n3 = texture(u_matteTex, uv + vec2(0.0, eStep.y)).a;
    float n4 = texture(u_matteTex, uv - vec2(0.0, eStep.y)).a;
    if (u_edgePos > 0.0) {
      float eMin = min(a0, min(n1, min(n2, min(n3, n4))));
      aEdge = mix(a0, eMin, clamp(u_edgePos * 1.15, 0.0, 1.0));
    } else {
      float eMax = max(a0, max(n1, max(n2, max(n3, n4))));
      aEdge = mix(a0, eMax, clamp(-u_edgePos * 0.90, 0.0, 1.0));
    }
  }
  if (aEdge <= 0.004 && a0 <= 0.004) {
    rawAlphaOut = aEdge;
    return smoothstep(u_matteWin.x, u_matteWin.y, aEdge);
  }
  vec2 sNear = max(u_matteStep * 0.6, u_texel * 1.5);
  vec2 sDiag = sNear * 0.9;
  vec2 sWide = max(u_matteStep * 1.25, u_texel * 2.5);
  float acc = aEdge * 0.95;
  float wSum = 0.95;
  vec3 d;
  float w;
  // Light full-res RGB-guided joint-bilateral refinement (r=2, diagonal-aware)
  // snaps silhouettes to real image edges without blurring or punching holes in wispy hair.
  d = tapRgb(uv + vec2(sNear.x, 0.0)) - srcRgb; w = exp(-dot(d, d) * 65.0) * 0.9; acc += texture(u_matteTex, uv + vec2(sNear.x, 0.0)).a * w; wSum += w;
  d = tapRgb(uv - vec2(sNear.x, 0.0)) - srcRgb; w = exp(-dot(d, d) * 65.0) * 0.9; acc += texture(u_matteTex, uv - vec2(sNear.x, 0.0)).a * w; wSum += w;
  d = tapRgb(uv + vec2(0.0, sNear.y)) - srcRgb; w = exp(-dot(d, d) * 65.0) * 0.9; acc += texture(u_matteTex, uv + vec2(0.0, sNear.y)).a * w; wSum += w;
  d = tapRgb(uv - vec2(0.0, sNear.y)) - srcRgb; w = exp(-dot(d, d) * 65.0) * 0.9; acc += texture(u_matteTex, uv - vec2(0.0, sNear.y)).a * w; wSum += w;
  d = tapRgb(uv + vec2(sDiag.x, sDiag.y)) - srcRgb; w = exp(-dot(d, d) * 65.0) * 0.6; acc += texture(u_matteTex, uv + vec2(sDiag.x, sDiag.y)).a * w; wSum += w;
  d = tapRgb(uv + vec2(-sDiag.x, sDiag.y)) - srcRgb; w = exp(-dot(d, d) * 65.0) * 0.6; acc += texture(u_matteTex, uv + vec2(-sDiag.x, sDiag.y)).a * w; wSum += w;
  d = tapRgb(uv + vec2(sDiag.x, -sDiag.y)) - srcRgb; w = exp(-dot(d, d) * 65.0) * 0.6; acc += texture(u_matteTex, uv + vec2(sDiag.x, -sDiag.y)).a * w; wSum += w;
  d = tapRgb(uv + vec2(-sDiag.x, -sDiag.y)) - srcRgb; w = exp(-dot(d, d) * 65.0) * 0.6; acc += texture(u_matteTex, uv + vec2(-sDiag.x, -sDiag.y)).a * w; wSum += w;
  d = tapRgb(uv + vec2(sWide.x, 0.0)) - srcRgb; w = exp(-dot(d, d) * 65.0) * 0.3; acc += texture(u_matteTex, uv + vec2(sWide.x, 0.0)).a * w; wSum += w;
  d = tapRgb(uv - vec2(sWide.x, 0.0)) - srcRgb; w = exp(-dot(d, d) * 65.0) * 0.3; acc += texture(u_matteTex, uv - vec2(sWide.x, 0.0)).a * w; wSum += w;
  d = tapRgb(uv + vec2(0.0, sWide.y)) - srcRgb; w = exp(-dot(d, d) * 65.0) * 0.3; acc += texture(u_matteTex, uv + vec2(0.0, sWide.y)).a * w; wSum += w;
  d = tapRgb(uv - vec2(0.0, sWide.y)) - srcRgb; w = exp(-dot(d, d) * 65.0) * 0.3; acc += texture(u_matteTex, uv - vec2(0.0, sWide.y)).a * w; wSum += w;
  rawAlphaOut = acc / wSum;
  if (u_edgePos > 0.01) rawAlphaOut = min(rawAlphaOut, mix(rawAlphaOut, aEdge, clamp(u_edgePos, 0.0, 1.0)));
  return smoothstep(u_matteWin.x, u_matteWin.y, rawAlphaOut);
}
float samplePersonMatte(vec2 uv, vec3 srcRgb) {
  float rawA;
  return samplePersonMatteRaw(uv, srcRgb, rawA);
}
// Where the clip's color applies (masks in color mode, person or background).
float colorRegion(float personAlpha, float mask) {
  float r = u_maskColor == 1 ? mask : 1.0;
  if (u_colorTarget > 0) {
    float p = u_matteOn == 1 ? personAlpha : -1.0;
    r *= p < 0.0 ? 0.0 : u_colorTarget == 1 ? p : 1.0 - p;
  }
  return r;
}
// Adaptive skin-tone membership in a rotated Cb-Cr ellipse supporting fair,
// cool, olive, warm, and deep melanin skin tones while rejecting grey, wood,
// and neon chroma.
float skinW(vec3 c) {
  float y = dot(c, vec3(0.299, 0.587, 0.114));
  float cb = 0.5 - 0.168736 * c.r - 0.331264 * c.g + 0.5 * c.b;
  float cr = 0.5 + 0.5 * c.r - 0.418688 * c.g - 0.081312 * c.b;
  float u0 = cb - 0.43;
  float v0 = cr - 0.58;
  float along = (-u0 + v0) * 0.7071;
  float perp = (u0 + v0) * 0.7071;
  float d2 = (along / 0.15) * (along / 0.15) + (perp / 0.065) * (perp / 0.065);
  float chroma = length(vec2(cb - 0.5, cr - 0.5));
  float hueOk = smoothstep(0.022, 0.06, chroma)
              * smoothstep(0.495, 0.53, cr) * (1.0 - smoothstep(0.69, 0.75, cr))
              * smoothstep(0.24, 0.295, cb) * (1.0 - smoothstep(0.51, 0.56, cb));
  float lumOk = smoothstep(0.03, 0.11, y) * (1.0 - smoothstep(0.95, 1.0, y));
  return clamp(smoothstep(1.35, 0.45, d2) * hueOk * lumOk, 0.0, 1.0);
}
// Source pixel (y down) of a source uv, and back.
vec2 srcPx(vec2 uv) { return vec2(uv.x, 1.0 - uv.y) * u_srcSize; }
vec2 pxUv(vec2 p) { vec2 q = p / u_srcSize; return vec2(q.x, 1.0 - q.y); }
// Top-down semantic parse UV mapped from ROI u_parseRect (source px, y down).
vec2 parseUv(vec2 uv) {
  vec2 p = srcPx(uv);
  return (p - u_parseRect.xy) / max(u_parseRect.zw, vec2(1.0));
}
bool inParseRect(vec2 puv) {
  return puv.x > 0.0 && puv.y > 0.0 && puv.x < 1.0 && puv.y < 1.0;
}
// Semantic skin weight (face skin + nose + soft neck, excluding eyes/brows/lips/mouth/hair).
float parseSkinW(vec2 uv) {
  vec2 puv = parseUv(uv);
  if (!inParseRect(puv)) return 0.0;
  vec4 pm = texture(u_parseMask, puv);
  vec4 pf = texture(u_parseFeat, puv);
  float nonSkin = max(max(pm.g, pm.b), max(pf.r, max(pf.g, pm.a)));
  return clamp(pm.r + pf.b * 0.65, 0.0, 1.0) * (1.0 - smoothstep(0.35, 0.72, nonSkin));
}
// Frequency-separated dual-radius skin retouch in source space: tight 5x5
// edge-preserving bilateral smooth + wide 8-tap tone evening + pore/micro-
// texture preservation + neutral luminance lift + non-skin unsharp mask.
vec3 retouch(vec2 uv, vec3 c) {
  float skinScale = u_skinMasterOn == 1 ? u_skinMaster : 1.0;
  if (skinScale <= 0.001) return c;
  bool useSemantic = (u_parseOn == 1);
  float person = 1.0;
  float w0 = 0.0;
  if (useSemantic) {
    w0 = parseSkinW(uv);
  } else {
    if (u_parseAvail == 1 || u_matteOn == 2) return c;
    if (u_matteOn == 1) {
      person = smoothstep(0.25, 0.6, texture(u_matteTex, uv).a);
      if (person <= 0.002) return c;
      w0 = skinW(c) * person;
    } else {
      // Strict fallback when neither BiSeNet nor person matte is available: avoid washing out walls/hijab.
      float lum = luma(c);
      float sat = max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b));
      float tightGate = smoothstep(0.08, 0.16, sat) * (1.0 - smoothstep(0.84, 0.94, lum));
      w0 = skinW(c) * skinW(c) * tightGate;
    }
  }
  float smoothAmt = u_retouch.x * skinScale;
  float evenAmt = u_retouch.y * skinScale;
  float brightAmt = u_retouch.z * skinScale;
  float sharpAmt = u_retouch.w * skinScale;
  if (w0 <= 0.002 && sharpAmt <= 0.001) return c;
  // Scale kernel radius with face width when face landmarks/box are active, else 1080p-normalized.
  float fwPx = u_spotR > 0.0 ? (u_spotR / 0.012) : 0.0;
  float basePx = fwPx > 20.0 ? clamp(fwPx * 0.014, 1.0, 7.0) : max(1.0, 0.75 / max(u_texel.y * 1080.0, 1e-4));
  vec2 st = u_texel * (1.0 + 1.8 * smoothAmt) * basePx;
  vec3 acc = vec3(0.0);
  float wa = 0.0;
  bool needSharp = sharpAmt > 0.001 && w0 < 0.99;
  if (w0 > 0.002 && (smoothAmt > 0.001 || evenAmt > 0.001)) {
    for (int i = -2; i <= 2; i++) for (int j = -2; j <= 2; j++) {
      vec2 o = vec2(float(i), float(j));
      vec2 suv = uv + o * st;
      vec3 s = tap(suv).rgb;
      vec3 d = s - c;
      float sk = useSemantic ? parseSkinW(suv) : skinW(s);
      // Edge-preserving bilateral weight: smooths pores/blotches while keeping nostrils, eyes, lips, and moles sharp.
      float w = exp(-dot(o, o) * 0.16 - dot(d, d) * 26.0) * sk;
      acc += s * w;
      wa += w;
    }
  }
  vec3 outc = c;
  if (w0 > 0.002) {
    vec3 sm = wa > 1e-4 ? acc / wa : c;
    if (smoothAmt > 0.001) {
      // Preserve true 1px micro-texture/pores so Pore preserve keeps texture without cancelling smoothing.
      vec3 fineBlur = (
        tapRgb(uv + vec2(u_texel.x, 0.0)) +
        tapRgb(uv - vec2(u_texel.x, 0.0)) +
        tapRgb(uv + vec2(0.0, u_texel.y)) +
        tapRgb(uv - vec2(0.0, u_texel.y))
      ) * 0.25;
      vec3 hf = clamp(c - fineBlur, vec3(-0.03), vec3(0.03));
      vec3 restored = sm + hf * (u_porePreserve * 0.65);
      outc = mix(outc, restored, clamp(smoothAmt * 1.0, 0.0, 1.0) * w0);
    }
    if (evenAmt > 0.001) {
      // Wide 8-tap ring averages broad blotchiness and patchy shadows across cheeks and forehead.
      vec2 wst = st * 3.1;
      vec3 wide = sm * 0.5;
      float ww = 0.5;
      for (int k = 0; k < 8; k++) {
        float ang = float(k) * 0.78539816;
        vec2 suv = uv + vec2(cos(ang), sin(ang)) * wst;
        vec3 s = tap(suv).rgb;
        vec3 d = s - c;
        float sk = (useSemantic ? parseSkinW(suv) : skinW(s)) * exp(-dot(d, d) * 14.0);
        wide += s * sk;
        ww += sk;
      }
      if (ww > 1e-4) {
        vec3 avg = wide / ww;
        float l = luma(outc);
        float avgL = luma(avg);
        float evenL = mix(l, avgL, evenAmt * 0.30 * w0);
        vec3 chroma = mix(outc - l, avg - avgL, evenAmt * 0.82 * w0);
        outc = evenL + chroma;
      }
    }
    if (brightAmt > 0.001) {
      // Balanced midtone luminance glow with smooth highlight rolloff (prevents chalky blowout at 100%).
      float l = luma(outc);
      float curve = smoothstep(0.04, 0.24, l) * (1.0 - smoothstep(0.55, 0.96, l) * 0.90);
      float lift = brightAmt * 0.18 * w0 * curve;
      outc += lift * (1.0 - outc) * (0.65 + 0.35 * outc);
    }
  }
  if (needSharp) {
    // Tight 1px Laplacian unsharp mask gated to the face region (no background/hijab halos).
    float sharpRegion = person;
    if (useSemantic) {
      vec2 puv = parseUv(uv);
      sharpRegion = inParseRect(puv) ? smoothstep(0.18, 0.60, texture(u_parseFeat, puv).a) : 0.0;
    }
    if (sharpRegion > 0.002) {
      vec3 fine = (
        tapRgb(uv + vec2(u_texel.x, 0.0)) +
        tapRgb(uv - vec2(u_texel.x, 0.0)) +
        tapRgb(uv + vec2(0.0, u_texel.y)) +
        tapRgb(uv - vec2(0.0, u_texel.y))
      ) * 0.25;
      vec3 detail = clamp(c - fine, vec3(-0.08), vec3(0.08));
      outc += detail * sharpAmt * 0.85 * (1.0 - w0 * 0.85) * sharpRegion;
    }
  }
  return clamp(outc, 0.0, 1.0);
}
// Face shape: each handle moves the picture inside its ellipse and scales it
// around its center, fading smoothly to nothing at the edge, so everything
// away from the faces stays put. Border fade prevents edge pixel stretching.
vec2 warpUv(vec2 uv) {
  vec2 p = srcPx(uv);
  vec2 off = vec2(0.0);
  for (int f = 0; f < 3; f++) {
    if (f >= u_warpFaces) break;
    vec4 g = u_warpFace[f];
    vec2 dg = p - g.xy;
    if (dot(dg, dg) >= g.z * g.z) continue;
    int last = int(u_warpEnd[f] + 0.5);
    for (int i = int(g.w + 0.5); i < last; i++) {
      vec4 a = texelFetch(u_warpTex, ivec2(i, 0), 0);
      vec4 m = texelFetch(u_warpTex, ivec2(i, 1), 0);
      vec2 r = p - a.xy;
      vec2 q = vec2(dot(m.xy, r), dot(m.zw, r));
      float r2 = dot(q, q);
      if (r2 >= 1.0) continue;
      float w = (1.0 - r2) * (1.0 - r2);
      float s = texelFetch(u_warpTex, ivec2(i, 2), 0).x;
      off += (a.zw + r * s) * w;
    }
  }
  // Smooth border anchor fade so warps near edges never pull outside the frame.
  float edge = min(min(p.x, u_srcSize.x - p.x), min(p.y, u_srcSize.y - p.y));
  float margin = max(8.0, min(u_srcSize.x, u_srcSize.y) * 0.03);
  off *= smoothstep(0.0, margin, edge);
  vec2 dst = clamp(p - off, vec2(0.5), u_srcSize - vec2(0.5));
  return pxUv(dst);
}
// Body shape: the offset field of engine/body-geometry.js, read with
// bilinear filtering between its grid points (sampleGrid there).
vec2 bodyWarpPx(vec2 p) {
  ivec2 n = textureSize(u_bodyTex, 0);
  vec2 g = clamp(p / u_srcSize * vec2(n - 1), vec2(0.0), vec2(n - 1));
  ivec2 i = min(ivec2(g), n - 2);
  vec2 f = g - vec2(i);
  vec2 a = texelFetch(u_bodyTex, i, 0).xy;
  vec2 b = texelFetch(u_bodyTex, i + ivec2(1, 0), 0).xy;
  vec2 c = texelFetch(u_bodyTex, i + ivec2(0, 1), 0).xy;
  vec2 d = texelFetch(u_bodyTex, i + ivec2(1, 1), 0).xy;
  return p + mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
// Body first (its field was made on the source as found), then the faces.
vec2 warped(vec2 uv) {
  if (u_bodyOn == 1) uv = pxUv(bodyWarpPx(srcPx(uv)));
  return u_warpFaces > 0 ? warpUv(uv) : uv;
}
vec4 faceMaskAt(vec2 uv) {
  vec2 m = (srcPx(uv) - u_faceMaskRect.xy) / u_faceMaskRect.zw;
  if (m.x <= 0.0 || m.y <= 0.0 || m.x >= 1.0 || m.y >= 1.0) return vec4(0.0);
  return texture(u_faceMask, m);
}
// Spot test value aligned with spotStrength() in face-geometry.js, with gentle
// capped redness sensitivity so rosy cheeks aren't misread as blemishes.
float spotV(vec3 s) { return luma(s) - 0.35 * clamp(s.r - s.g - 0.12, 0.0, 0.25); }
// Outlier-rejected, per-tap-masked blemish healing: every ring sample must be
// skin and consistent in luminance so hair strands, glasses, and shadows are
// never smudged across skin.
vec3 clearSpots(vec2 uv, vec3 c, float amt, bool useSemantic) {
  float v = spotV(c);
  vec3 fill = c;
  float best = 0.0;
  for (int sc = 1; sc <= 2; sc++) {
    vec2 r = vec2(u_spotR * float(sc)) / u_srcSize;
    vec3 avg = vec3(0.0);
    float wsum = 0.0;
    float mn = 9.0;
    float maxL = 0.0;
    vec3 taps[10];
    float tapSk[10];
    for (int k = 0; k < 10; k++) {
      float a = float(k) * 0.6283185 + float(sc) * 0.3;
      vec2 suv = uv + vec2(cos(a), sin(a)) * r;
      vec3 s = tap(suv).rgb;
      taps[k] = s;
      float sk = 0.0;
      if (useSemantic) {
        vec2 spuv = parseUv(suv);
        sk = inParseRect(spuv) ? clamp(texture(u_parseMask, spuv).r, 0.0, 1.0) : 0.0;
      } else {
        sk = skinW(s);
      }
      tapSk[k] = sk;
      float lv = luma(s);
      maxL = max(maxL, lv);
      mn = min(mn, spotV(s));
    }
    for (int k = 0; k < 10; k++) {
      float lv = luma(taps[k]);
      float keep = tapSk[k] * (1.0 - smoothstep(0.08, 0.18, maxL - lv));
      avg += taps[k] * keep;
      wsum += keep;
    }
    if (wsum < 5.0) continue;
    float diff = mn - v;
    // Preserve natural anatomical shadow creases, nostrils, and dark crisp moles/beauty marks.
    float moleKeep = 1.0 - smoothstep(0.18, 0.30, diff) * 0.72;
    float w = smoothstep(0.022, 0.055, diff) * moleKeep;
    if (w > best) {
      best = w;
      fill = avg / wsum;
    }
  }
  return mix(c, fill, useSemantic ? (best * amt * 0.85) : (best * amt * 0.85 * skinW(fill)));
}
// Skin fixes using BiSeNet semantic masks when available (works even if MediaPipe fails)
// and MediaPipe region masks for dark circles / web fallback.
vec3 faceFix(vec2 uv, vec3 c) {
  bool useSemantic = (u_parseOn == 1);
  vec4 m = u_faceMaskOn == 1 ? faceMaskAt(uv) : vec4(0.0);
  vec4 pm = vec4(0.0);
  vec4 pf = vec4(0.0);
  if (useSemantic) {
    vec2 puv = parseUv(uv);
    if (inParseRect(puv)) {
      pm = texture(u_parseMask, puv);
      pf = texture(u_parseFeat, puv);
    }
  }
  float blemishMask = useSemantic
    ? clamp(pm.r, 0.0, 1.0) * (1.0 - smoothstep(0.25, 0.65, max(max(pm.g, pm.b), max(pf.r, pf.g))))
    : m.r;
  float underEyeMask = useSemantic ? m.g * smoothstep(0.05, 0.35, pm.r) : m.g;
  float teethMask = useSemantic ? smoothstep(0.22, 0.68, pm.b) : m.a;
  float lipMask = useSemantic ? smoothstep(0.18, 0.65, pm.g) : m.b;
  if (blemishMask + underEyeMask + teethMask + lipMask <= 0.002) return c;
  if (u_faceFix.x > 0.0 && blemishMask > 0.002) c = clearSpots(uv, c, u_faceFix.x * blemishMask, useSemantic);
  if (u_faceFix.y > 0.0 && underEyeMask > 0.002) {
    // Dark circles: clear luminance-domain lift (no muddy orange shift on deep skin)
    // and proportional cool-blue reduction.
    float k = u_faceFix.y * underEyeMask;
    float l = luma(c);
    float lift = k * 0.36 * (1.0 - smoothstep(0.15, 0.88, l)) * smoothstep(0.02, 0.14, l);
    float blueExcess = max(c.b - 0.5 * (c.r + c.g), 0.0);
    c += vec3(lift + blueExcess * 0.32 * k, lift + blueExcess * 0.14 * k, lift - blueExcess * 0.42 * k);
  }
  if (u_faceFix.z > 0.0 && teethMask > 0.002) {
    // Teeth: semantic mode already isolates mouth interior from lips, so relax pink-gum
    // exclusion to handle warm indoor lighting where yellow teeth carry R>G cast.
    float l = luma(c);
    float aStar = (c.r - c.g) / max(l, 0.08);
    float red = c.r - 0.5 * (c.g + c.b);
    float gumFree = useSemantic
      ? (1.0 - smoothstep(0.42, 0.64, aStar)) * (1.0 - smoothstep(0.28, 0.42, red))
      : (1.0 - smoothstep(0.28, 0.46, aStar)) * (1.0 - smoothstep(0.18, 0.30, red));
    float k = u_faceFix.z * teethMask * smoothstep(0.16, 0.34, l) * gumFree;
    float bYellow = max(0.5 * (c.r + c.g) - c.b, 0.0);
    float warmCast = max(bYellow, max(c.r - c.g, 0.0));
    float desatAmt = smoothstep(0.01, 0.10, warmCast) * clamp(k * 0.90, 0.0, 0.90);
    float neutralL = clamp(l + 0.04 * k, 0.0, 1.0);
    c = mix(c, vec3(neutralL), desatAmt * 0.88);
    c += (vec3(0.98, 0.99, 1.0) - c) * (0.48 * k * smoothstep(0.16, 0.52, l));
  }
  if (u_faceFix.w > 0.0 && lipMask > 0.002) {
    // Lips: velvety luminance-preserving chrominance transfer keeps specular gloss and
    // natural depth on rich shades and deep skin tones.
    float l = luma(c);
    float tl = max(luma(u_lipColor), 0.05);
    vec3 lipChroma = u_lipColor - vec3(tl);
    float spec = smoothstep(0.66, 0.94, l);
    vec3 tinted = clamp(vec3(mix(l, tl, 0.25)) + lipChroma * (0.95 - 0.40 * spec), 0.0, 1.0);
    float k = u_faceFix.w * lipMask * 0.78 * (1.0 - 0.30 * spec);
    c = mix(c, tinted, k);
  }
  return clamp(c, 0.0, 1.0);
}
vec3 softLight(vec3 b, vec3 s) {
  vec3 d = mix(((16.0 * b - 12.0) * b + 4.0) * b, sqrt(b), step(0.25, b));
  return mix(b - (1.0 - 2.0 * s) * b * (1.0 - b), b + (2.0 * s - 1.0) * (d - b), step(0.5, s));
}
// A color's hue at about full light, so tints keep the skin's own light.
vec3 hueOf(vec3 col) { return min(col / max(luma(col), 0.05), vec3(1.8)); }
// Makeup using BiSeNet brow mask (pf.r) + face-union gating (pf.a) when
// available, combined with MediaPipe region masks for blush/shadow/liner/sculpt.
vec3 makeup(vec2 uv, vec3 c) {
  bool useSemantic = (u_parseOn == 1);
  vec4 pm = vec4(0.0);
  vec4 pf = vec4(0.0);
  float faceUnion = 1.0;
  if (useSemantic) {
    vec2 puv = parseUv(uv);
    if (inParseRect(puv)) {
      pm = texture(u_parseMask, puv);
      pf = texture(u_parseFeat, puv);
      faceUnion = smoothstep(0.15, 0.55, pf.a);
    } else {
      faceUnion = 0.0;
    }
  }
  vec4 k = vec4(0.0);
  vec2 s = vec2(0.0);
  if (u_makeupMaskOn == 1) {
    vec2 m = (srcPx(uv) - u_makeupRect.xy) / u_makeupRect.zw;
    if (m.x > 0.0 && m.y > 0.0 && m.x < 1.0 && m.y < 1.0) {
      k = texture(u_makeupMask, m) * u_makeup * faceUnion;
      s = texture(u_sculptMask, m).rg * u_sculpt * faceUnion;
    }
  }
  // Brow tint uses pixel-exact BiSeNet brow mask even when MediaPipe fails.
  if (useSemantic && faceUnion > 0.0) {
    k.a = smoothstep(0.15, 0.62, pf.r) * u_makeup.a;
  }
  if (k.r + k.g + k.b + k.a + s.x + s.y <= 0.0) return c;
  float skin = useSemantic
    ? clamp(pm.r, 0.0, 1.0) * faceUnion
    : mix(0.05, 1.0, smoothstep(0.08, 0.45, skinW(c)));
  if (s.x > 0.0) {
    vec3 shade = u_contourColor / max(max(u_contourColor.r, max(u_contourColor.g, u_contourColor.b)), 0.05);
    c = mix(c, c * mix(vec3(1.0), shade, 0.55) * 0.82, s.x * skin * 0.72);
  }
  if (s.y > 0.0) {
    float specGate = smoothstep(0.14, 0.62, luma(c));
    c = mix(c, 1.0 - (1.0 - c) * (1.0 - u_glowColor * 0.52), s.y * skin * (0.4 + 0.6 * specGate) * 0.78);
  }
  if (k.r > 0.0) c = mix(c, mix(softLight(c, u_blushColor), min(c * hueOf(u_blushColor), vec3(1.0)), 0.22), k.r * skin * 0.85);
  if (k.g > 0.0) {
    vec3 shadowMix = mix(c * u_shadowColor * 1.12, softLight(c, u_shadowColor), 0.45);
    c = mix(c, shadowMix, k.g * 0.78);
  }
  if (k.a > 0.0) {
    vec3 pigment = u_browColor * (0.72 + 0.48 * luma(c));
    c = mix(c, min(c, mix(c * hueOf(u_browColor) * 0.78, pigment, 0.52)), k.a * 0.75);
  }
  if (k.b > 0.0) {
    // Opaque ink blend keeps black eyeliner crisp on light eyelids.
    float lum = luma(u_linerColor);
    vec3 ink = lum < 0.12 ? u_linerColor : u_linerColor * (0.86 + 0.24 * luma(c));
    c = mix(c, ink, k.b * 0.94);
  }
  return clamp(c, 0.0, 1.0);
}
// Eye whitening (sclera) and iris clarity/catchlight sparkle.
// Uses BiSeNet eye mask (pf.g) with lum/sat separation when available (works
// even if MediaPipe fails), otherwise MediaPipe SCULPT_UNIT B/A.
vec3 eyeFx(vec2 uv, vec3 c) {
  float scleraMask = 0.0;
  float irisMask = 0.0;
  if (u_parseOn == 1) {
    vec2 puv = parseUv(uv);
    if (!inParseRect(puv)) return c;
    float eyeM = smoothstep(0.15, 0.60, texture(u_parseFeat, puv).g);
    if (eyeM <= 0.002) return c;
    float l = luma(c);
    float sat = max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b));
    scleraMask = eyeM * smoothstep(0.26, 0.54, l) * (1.0 - smoothstep(0.16, 0.42, sat));
    irisMask = eyeM * (1.0 - smoothstep(0.50, 0.82, l) * 0.65);
  } else {
    if (u_makeupMaskOn != 1) return c;
    vec2 m = (srcPx(uv) - u_makeupRect.xy) / u_makeupRect.zw;
    if (m.x <= 0.0 || m.y <= 0.0 || m.x >= 1.0 || m.y >= 1.0) return c;
    vec2 eyeM = texture(u_sculptMask, m).ba;
    if (eyeM.x + eyeM.y <= 0.002) return c;
    float l = luma(c);
    float sat = max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b));
    scleraMask = eyeM.x * smoothstep(0.18, 0.42, l) * (1.0 - smoothstep(0.28, 0.56, sat));
    irisMask = eyeM.y;
  }
  if (u_eyeWhiten > 0.0 && scleraMask > 0.002) {
    float l = luma(c);
    float k = u_eyeWhiten * scleraMask;
    c = mix(c, vec3(l), k * 0.78);
    c += (vec3(0.98, 0.99, 1.0) - c) * (k * 0.34);
  }
  if (u_eyeSparkle > 0.0 && irisMask > 0.002) {
    float l = luma(c);
    vec2 d = u_texel * 1.5;
    vec3 blur = (tapRgb(uv + vec2(d.x, 0.0)) + tapRgb(uv - vec2(d.x, 0.0)) + tapRgb(uv + vec2(0.0, d.y)) + tapRgb(uv - vec2(0.0, d.y))) * 0.25;
    float k = u_eyeSparkle * irisMask;
    c += (c - blur) * (k * 1.65);
    // Natural glint/catchlight boost on existing bright iris reflections.
    float glint = smoothstep(0.50, 0.82, l);
    c += (vec3(1.0) - c) * (glint * k * 0.46);
  }
  return clamp(c, 0.0, 1.0);
}
// Hair matte refined against the full picture without crushing wispy strands.
float hairAt(vec2 uv, vec2 h, vec3 rgb) {
  vec2 st = u_hairRect.zw * u_hairTexel / u_srcSize * vec2(1.0, -1.0);
  float acc = 0.0;
  float wsum = 0.0;
  for (int i = -1; i <= 1; i++) for (int j = -1; j <= 1; j++) {
    vec2 o = vec2(float(i), float(j));
    vec3 d = tap(uv + o * st).rgb - rgb;
    float w = exp(-dot(o, o) * 0.4 - dot(d, d) * 35.0);
    acc += texture(u_hairTex, h + o * u_hairTexel).r * w;
    wsum += w;
  }
  return smoothstep(0.18, 0.72, acc / max(wsum, 1e-5));
}
float parseHairAt(vec2 uv, vec2 puv, vec2 pStep, vec3 rgb) {
  vec2 st = u_parseRect.zw * pStep / max(u_srcSize, vec2(1.0)) * vec2(1.0, -1.0);
  float acc = 0.0;
  float wsum = 0.0;
  for (int i = -1; i <= 1; i++) for (int j = -1; j <= 1; j++) {
    vec2 o = vec2(float(i), float(j));
    vec2 npuv = puv + o * pStep;
    if (!inParseRect(npuv)) continue;
    vec3 d = tap(uv + o * st).rgb - rgb;
    float w = exp(-dot(o, o) * 0.4 - dot(d, d) * 35.0);
    acc += texture(u_parseMask, npuv).a * w;
    wsum += w;
  }
  // Suppress faint hair probability (< 0.46) so hijabs, hats, and backgrounds stay untouched.
  return smoothstep(0.46, 0.78, acc / max(wsum, 1e-5));
}
// Hair color: preserves jet-black dye richness, bright highlights, and wispy
// flyaway strands, with optional root feathering and anisotropic gloss shine.
// Uses BiSeNet hair mask (pm.a) when available (works even if MediaPipe fails).
vec3 hairRecolor(vec2 uv, vec3 c) {
  float h = 0.0;
  if (u_parseOn == 1) {
    vec2 puv = parseUv(uv);
    if (!inParseRect(puv)) return c;
    vec2 pStep = 1.0 / max(vec2(textureSize(u_parseMask, 0)), vec2(1.0));
    float hRaw = max(
      texture(u_parseMask, puv).a,
      max(
        max(texture(u_parseMask, puv + vec2(pStep.x, 0.0)).a, texture(u_parseMask, puv - vec2(pStep.x, 0.0)).a),
        max(texture(u_parseMask, puv + vec2(0.0, pStep.y)).a, texture(u_parseMask, puv - vec2(0.0, pStep.y)).a)
      )
    );
    if (hRaw < 0.44) return c;
    h = parseHairAt(uv, puv, pStep, c);
  } else {
    if (u_hairMaskOn != 1) return c;
    vec2 hp = (srcPx(uv) - u_hairRect.xy) / u_hairRect.zw;
    if (hp.x <= 0.0 || hp.y <= 0.0 || hp.x >= 1.0 || hp.y >= 1.0) return c;
    // Fast skip for clearly non-hair pixels without clipping wispy edge strands.
    float hRaw = max(
      texture(u_hairTex, hp).r,
      max(
        max(texture(u_hairTex, hp + vec2(u_hairTexel.x, 0.0)).r, texture(u_hairTex, hp - vec2(u_hairTexel.x, 0.0)).r),
        max(texture(u_hairTex, hp + vec2(0.0, u_hairTexel.y)).r, texture(u_hairTex, hp - vec2(0.0, u_hairTexel.y)).r)
      )
    );
    if (hRaw < 0.01) return c;
    h = hairAt(uv, hp, c);
  }
  if (h <= 0.0) return c;
  if (u_hairRootFeather > 0.0) {
    // Softly feather the boundary where the hair matte fades into roots/forehead.
    float rootEdge = smoothstep(0.05, 0.55 + u_hairRootFeather * 0.35, h);
    h = mix(h, h * rootEdge, u_hairRootFeather * 0.85);
  }
  float l = luma(c);
  float targetL = luma(u_hairColor);
  float rel = pow(max(l, 0.01) / max(u_hairLuma, 0.04), 0.78);
  vec3 softDye = mix(vec3(targetL), u_hairColor, targetL > 0.28 ? 0.78 : 1.0);
  vec3 scaled = softDye * min(rel, 1.85);
  // Keep jet-black & deep dyes rich instead of washing out to flat grey.
  vec3 deep = c * (0.25 + 1.5 * targetL) + u_hairColor * (0.55 * (1.0 - smoothstep(0.45, 0.88, l)));
  vec3 tgt = mix(deep, scaled, smoothstep(0.08, 0.28, targetL));
  // Protect natural bright specular highlights so strands stay glossy.
  float spec = smoothstep(max(0.55, u_hairLuma * 1.4), max(0.82, u_hairLuma * 2.1 + 0.15), l);
  tgt = mix(tgt, max(tgt, c * 0.92 + tgt * 0.12), spec * 0.6);
  // Avoid neon fringe on near-pure-black fabric edges/hijab crowns under bright dyes.
  float lightDyeGuard = targetL > 0.22 ? smoothstep(0.025, 0.10, l) : 1.0;
  vec3 outc = mix(c, clamp(tgt, 0.0, 1.0), u_hairAmount * h * lightDyeGuard);
  if (u_hairShine > 0.0) {
    float ol = luma(outc);
    float band = smoothstep(max(0.18, u_hairLuma * 0.85), max(0.48, u_hairLuma * 1.7 + 0.12), ol);
    vec3 glossTint = mix(vec3(1.0), u_hairColor + vec3(0.35), 0.25);
    outc = clamp(outc + glossTint * (band * u_hairShine * 0.22 * h), 0.0, 1.0);
  }
  return outc;
}
float chromaTap(vec3 col, vec2 kHat, vec2 kOrtho, float kLen, float thresh, float feather) {
  float maxC = max(col.r, max(col.g, col.b));
  float minC = min(col.r, min(col.g, col.b));
  if ((maxC - minC) / max(luma(col), 0.04) < 0.18) return 1.0;
  vec2 uv = rgb2uv(col) / max(luma(col), 0.06);
  float normProj = max(0.0, dot(uv, kHat) - abs(dot(uv, kOrtho)) * 0.30) / kLen;
  float domG = u_keyColor.g >= max(u_keyColor.r, u_keyColor.b)
    ? max(0.0, col.g - max(col.r, col.b)) / max(luma(col), 0.03)
    : 0.0;
  return 1.0 - smoothstep(thresh - feather * 0.6, thresh + feather * 0.4, max(normProj, domG));
}
void main() {
  bool showOrig = (u_retouchCompare == 1) || (u_retouchCompare == 2 && v_uv.x < u_retouchSplit);
  vec2 uv = showOrig ? v_uv : warped(v_uv);
  vec4 c;
  if (u_blur > 0.0) {
    vec2 d = u_texel * u_blur * 1.4;
    c = tap(uv) * 0.25;
    c += (tap(uv + vec2(d.x, 0.0)) + tap(uv - vec2(d.x, 0.0)) + tap(uv + vec2(0.0, d.y)) + tap(uv - vec2(0.0, d.y))) * 0.125;
    c += (tap(uv + d) + tap(uv - d) + tap(uv + vec2(d.x, -d.y)) + tap(uv + vec2(-d.x, d.y))) * 0.0625;
  } else {
    c = tap(uv);
  }
  if (u_sharpen > 0.0) {
    vec4 n = tap(uv + vec2(u_texel.x, 0.0)) + tap(uv - vec2(u_texel.x, 0.0)) + tap(uv + vec2(0.0, u_texel.y)) + tap(uv - vec2(0.0, u_texel.y));
    c.rgb = c.rgb + (c.rgb - n.rgb * 0.25) * u_sharpen * 0.012;
  }
  if (u_chroma == 1) {
    vec2 kUV = rgb2uv(u_keyColor) / max(luma(u_keyColor), 0.06);
    float kLen = max(length(kUV), 1e-4);
    vec2 kHat = kUV / kLen;
    vec2 kOrtho = vec2(-kHat.y, kHat.x);
    float thresh = max(0.10, 0.48 - u_keyStrength * 0.0045);
    float feather = 0.06 + 0.08 * (1.0 - u_keyStrength * 0.01);
    // 5-tap cross-filtered luminance-normalized opponent key-axis projection on boundary pixels.
    float k0 = chromaTap(c.rgb, kHat, kOrtho, kLen, thresh, feather);
    float k = k0;
    if (k0 > 0.002 && k0 < 0.998) {
      float kAvg = k0 * 0.40
        + (chromaTap(tap(uv + vec2(u_texel.x, 0.0)).rgb, kHat, kOrtho, kLen, thresh, feather)
        + chromaTap(tap(uv - vec2(u_texel.x, 0.0)).rgb, kHat, kOrtho, kLen, thresh, feather)
        + chromaTap(tap(uv + vec2(0.0, u_texel.y)).rgb, kHat, kOrtho, kLen, thresh, feather)
        + chromaTap(tap(uv - vec2(0.0, u_texel.y)).rgb, kHat, kOrtho, kLen, thresh, feather)) * 0.15;
      k = smoothstep(0.45, 0.92, kAvg);
    }
    c.a *= k;
    // Luma-preserving spill suppression + 4:2:0 grey/dark-gap attenuation.
    if (u_keySpill > 0.0) {
      float spillAmt = min(1.0, u_keySpill * 0.012);
      vec3 despilled = c.rgb;
      float excessKey = 0.0;
      if (u_keyColor.g >= max(u_keyColor.r, u_keyColor.b)) {
        excessKey = max(0.0, despilled.g - max(despilled.r, despilled.b));
        despilled.g -= excessKey * spillAmt;
        despilled = clamp(despilled + vec3(excessKey * spillAmt * 0.587), 0.0, 1.0);
      } else if (u_keyColor.b >= max(u_keyColor.r, u_keyColor.g)) {
        excessKey = max(0.0, despilled.b - max(despilled.r, despilled.g));
        despilled.b -= excessKey * spillAmt;
        despilled = clamp(despilled + vec3(excessKey * spillAmt * 0.114), 0.0, 1.0);
      }
      float sat = max(despilled.r, max(despilled.g, despilled.b)) - min(despilled.r, min(despilled.g, despilled.b));
      float y = luma(despilled);
      bool nearKey = k < 0.95
        || chromaTap(tap(uv + vec2(u_texel.x * 3.0, 0.0)).rgb, kHat, kOrtho, kLen, thresh, feather) < 0.25
        || chromaTap(tap(uv - vec2(u_texel.x * 3.0, 0.0)).rgb, kHat, kOrtho, kLen, thresh, feather) < 0.25
        || chromaTap(tap(uv + vec2(0.0, u_texel.y * 3.0)).rgb, kHat, kOrtho, kLen, thresh, feather) < 0.25
        || chromaTap(tap(uv - vec2(0.0, u_texel.y * 3.0)).rgb, kHat, kOrtho, kLen, thresh, feather) < 0.25;
      if (nearKey && sat < 0.065 && y < 0.86 && (y > 0.14 || excessKey > 0.004)) {
        c.a *= mix(1.0, smoothstep(0.02, 0.065, sat), min(1.0, u_keySpill * 0.012));
      }
      c.rgb = despilled;
    }
  }
  if (!showOrig) {
    if (u_retouchOn == 1) c.rgb = retouch(uv, c.rgb);
    if (u_faceFixOn == 1) c.rgb = faceFix(uv, c.rgb);
    if (u_makeupOn == 1) c.rgb = makeup(uv, c.rgb);
    if (u_eyeFxOn == 1) c.rgb = eyeFx(uv, c.rgb);
    if (u_hairOn == 1) c.rgb = hairRecolor(uv, c.rgb);
  }
  float rawPersonAlpha = 1.0;
  float personAlpha = (u_matteOn == 1 && (u_cutOn == 1 || u_colorTarget > 0)) ? samplePersonMatteRaw(uv, c.rgb, rawPersonAlpha) : 1.0;
  if (u_matteOn == 1 && u_cutOn == 1 && personAlpha < 0.03) personAlpha = 0.0;
  float cut = u_cutOn == 0 || u_matteOn == 0 ? 1.0 : u_matteOn == 2 ? 0.0 : personAlpha;
  if (u_matteOn == 1 && u_cutOn == 1 && cut > 0.0 && (rawPersonAlpha < 0.988 || cut < 0.992)) {
    vec2 step1 = max(u_matteStep * 0.85, u_texel * 2.0);
    vec2 step2 = step1 * 2.35;
    vec2 step3 = step1 * 4.50;
    vec3 fgSum = vec3(0.0);
    float fgW = 0.0;
    vec3 bgSum = vec3(0.0);
    float bgW = 0.0;
    for (int i = -1; i <= 1; i++) {
      for (int j = -1; j <= 1; j++) {
        if (i == 0 && j == 0) continue;
        vec2 d = vec2(float(i), float(j));
        vec2 nuv1 = uv + d * step1;
        float na1 = texture(u_matteTex, nuv1).a;
        vec3 nc1 = tapRgb(nuv1);
        float fw1 = smoothstep(0.84, 0.985, na1);
        float bw1 = 1.0 - smoothstep(0.015, 0.15, na1);
        fgSum += nc1 * fw1; fgW += fw1;
        bgSum += nc1 * bw1; bgW += bw1;
        if (abs(i) + abs(j) == 1) {
          vec2 nuv2 = uv + d * step2;
          float na2 = texture(u_matteTex, nuv2).a;
          vec3 nc2 = tapRgb(nuv2);
          float fw2 = smoothstep(0.88, 0.99, na2) * 0.85;
          float bw2 = (1.0 - smoothstep(0.015, 0.14, na2)) * 0.85;
          fgSum += nc2 * fw2; fgW += fw2;
          bgSum += nc2 * bw2; bgW += bw2;
        }
      }
    }
    // Wide 4-diagonal pocket probe for narrow boom-arm/XLR cable/waist pockets where near rings miss bg.
    if (bgW < 0.25) {
      for (int i = -1; i <= 1; i += 2) {
        for (int j = -1; j <= 1; j += 2) {
          vec2 nuv3 = uv + vec2(float(i), float(j)) * step3;
          float na3 = texture(u_matteTex, nuv3).a;
          float bw3 = (1.0 - smoothstep(0.02, 0.16, na3)) * 0.75;
          if (bw3 > 0.01) {
            bgSum += tapRgb(nuv3) * bw3;
            bgW += bw3;
          }
        }
      }
    }
    vec3 fg = fgW > 0.01 ? fgSum / fgW : c.rgb;
    vec3 bg = bgW > 0.01 ? bgSum / bgW : c.rgb;
    vec3 unmixed = c.rgb;
    float estA = clamp(mix(rawPersonAlpha, cut, 0.35), 0.12, 0.98);
    if (bgW > 0.01) {
      unmixed = clamp((c.rgb - (1.0 - estA) * bg) / max(estA, 0.18), 0.0, 1.0);
    } else if (fgW > 0.01) {
      unmixed = fg;
    }
    if (fgW > 0.01) {
      // Strongly pull outer halo/fringe pixels toward pure confident foreground color
      // so background luminance never glows when composited over #000000.
      float keepMix = smoothstep(0.28, 0.93, rawPersonAlpha);
      unmixed = mix(fg, unmixed, keepMix);
      if (bgW > 0.01) {
        float sep = length(fg - bg);
        if (sep > 0.14) {
          float distBg = length(c.rgb - bg);
          float distFg = length(c.rgb - fg);
          float bgAffinity = smoothstep(0.32, 0.72, distFg / max(distBg + distFg, 0.04));
          // Prevent bright monitor/wall unmix overshoot on darker hair or matte-black studio hardware.
          float brightBgGap = clamp((luma(bg) - luma(fg) - 0.12) * 3.0, 0.0, 1.0);
          unmixed = mix(unmixed, min(unmixed, fg * 1.15 + 0.04), brightBgGap * (1.0 - rawPersonAlpha));
          float fringeCut = 1.0 - bgAffinity * (1.0 - smoothstep(0.18, 0.72, rawPersonAlpha)) * 0.45;
          cut *= fringeCut;
          unmixed = mix(unmixed, fg, bgAffinity * (1.0 - smoothstep(0.72, 0.985, rawPersonAlpha)));
        }
      }
    }
    c.rgb = mix(unmixed, c.rgb, smoothstep(0.92, 0.992, rawPersonAlpha));
  }
  float mk = maskAlpha(v_uv);
  float region = colorRegion(personAlpha, mk);
  vec3 before = c.rgb;
  if (u_clarity != 0.0) g_local = localLuma(uv);
  c.rgb = mix(before, grade(c.rgb, v_quad, u_texel), region);
  float a = c.a * u_opacity * (u_maskColor == 1 ? 1.0 : mk) * cut;
  outColor = vec4(c.rgb * a, a);
}`;

/** Draw a premultiplied texture (canvas output, temp buffers). */
export const COPY_FS = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_tex;
uniform float u_opacity;
out vec4 outColor;
void main() { outColor = texture(u_tex, v_uv) * u_opacity; }`;

/** Separable 9-tap Gaussian, used for the blurred background and blur effects. */
export const BLUR_FS = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_tex;
uniform vec2 u_dir;
out vec4 outColor;
void main() {
  vec4 c = texture(u_tex, v_uv) * 0.2270270270;
  c += texture(u_tex, v_uv + u_dir * 1.3846153846) * 0.3162162162;
  c += texture(u_tex, v_uv - u_dir * 1.3846153846) * 0.3162162162;
  c += texture(u_tex, v_uv + u_dir * 3.2307692308) * 0.0702702703;
  c += texture(u_tex, v_uv - u_dir * 3.2307692308) * 0.0702702703;
  outColor = c;
}`;

/** Grade the whole frame (filter and adjustment clips). Input and output premultiplied. */
export const GRADE_FS = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_tex;
uniform vec2 u_texel;
uniform float u_px; // output pixels per project pixel
uniform float u_mix;
out vec4 outColor;
${COLOR_FN}
vec3 srcRgb(vec2 uv) { vec4 s = texture(u_tex, uv); return s.a > 0.0 ? s.rgb / s.a : s.rgb; }
${localLumaFn('srcRgb')}
void main() {
  vec4 s = texture(u_tex, v_uv);
  vec3 c = s.a > 0.0 ? s.rgb / s.a : s.rgb;
  if (u_clarity != 0.0) g_local = localLuma(v_uv);
  if (u_sharpen > 0.0) {
    vec2 d = u_texel * u_px;
    vec3 n = texture(u_tex, v_uv + vec2(d.x, 0.0)).rgb + texture(u_tex, v_uv - vec2(d.x, 0.0)).rgb + texture(u_tex, v_uv + vec2(0.0, d.y)).rgb + texture(u_tex, v_uv - vec2(0.0, d.y)).rgb;
    c = c + (c - n * 0.25) * u_sharpen * 0.012;
  }
  vec3 g = grade(c, v_uv, u_texel);
  outColor = vec4(mix(c, g, u_mix) * s.a, s.a);
}`;

/** Separable blend of a premultiplied source layer over the destination. */
export const BLEND_FS = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_dst;
uniform sampler2D u_src;
uniform int u_mode;
out vec4 outColor;
vec3 blendFn(vec3 b, vec3 s) {
  if (u_mode == 1) return b * s;
  if (u_mode == 2) return b + s - b * s;
  if (u_mode == 3) return mix(2.0 * b * s, 1.0 - 2.0 * (1.0 - b) * (1.0 - s), step(0.5, b));
  if (u_mode == 4) return min(b, s);
  if (u_mode == 5) return max(b, s);
  if (u_mode == 6) return min(vec3(1.0), b / max(1.0 - s, 1e-4));
  if (u_mode == 7) return 1.0 - min(vec3(1.0), (1.0 - b) / max(s, 1e-4));
  if (u_mode == 8) return mix(b - (1.0 - 2.0 * s) * b * (1.0 - b), b + (2.0 * s - 1.0) * (sqrt(b) - b), step(0.5, s));
  if (u_mode == 9) return mix(2.0 * b * s, 1.0 - 2.0 * (1.0 - b) * (1.0 - s), step(0.5, s));
  if (u_mode == 10) return abs(b - s);
  if (u_mode == 11) return min(vec3(1.0), b + s);
  return s;
}
void main() {
  vec4 d = texture(u_dst, v_uv);
  vec4 s = texture(u_src, v_uv);
  vec3 b = d.a > 0.0 ? d.rgb / d.a : vec3(0.0);
  vec3 sc = s.a > 0.0 ? s.rgb / s.a : vec3(0.0);
  vec3 mixed = mix(sc, blendFn(b, sc), d.a);
  float a = s.a + d.a * (1.0 - s.a);
  outColor = vec4(mixed * s.a + d.rgb * (1.0 - s.a), a);
}`;

export const BLEND_MODE_INDEX = {
  normal: 0, multiply: 1, screen: 2, overlay: 3, darken: 4, lighten: 5,
  'color-dodge': 6, 'color-burn': 7, 'soft-light': 8, 'hard-light': 9, difference: 10, add: 11,
};

const FX_HEAD = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_tex;
uniform vec2 u_texel;
uniform vec2 u_res;
uniform float u_px;        // buffer texels per project pixel: sizes in pixels look the same in the preview and any export size
uniform float u_time;      // seconds since the effect clip started
uniform float u_speed;     // 0..1
uniform float u_strength;  // 0..1
out vec4 outColor;
float hash12(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
float hash11(float p) { p = fract(p * 0.1031); p *= p + 33.33; p *= p + p; return fract(p); }
float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
vec4 src(vec2 uv) { return texture(u_tex, uv); }
float rate() { return 0.25 + u_speed * 3.0; }
`;

/** Effect bodies: each defines main() writing premultiplied outColor. */
export const EFFECT_SHADERS = {
  blur: `void main() { outColor = mix(src(v_uv), kawase8(v_uv, u_texel * u_px * (u_strength * 15.5)), smoothstep(0.0, 0.06, u_strength)); }`,
  vignette: `void main() { vec4 c = src(v_uv); float d = distance(v_uv, vec2(0.5)); c.rgb *= 1.0 - smoothstep(0.2, 0.8, d) * u_strength; outColor = c; }`,
  'black-white': `void main() { vec4 c = src(v_uv); c.rgb = mix(c.rgb, vec3(luma(c.rgb / max(c.a, 1e-4)) * c.a), u_strength); outColor = c; }`,
  invert: `void main() { vec4 c = src(v_uv); vec3 inv = c.a - c.rgb; c.rgb = mix(c.rgb, inv, u_strength); outColor = c; }`,
  sharpen: `void main() { vec4 c = src(v_uv); vec2 d = u_texel * u_px; vec4 n = src(v_uv + vec2(d.x, 0.0)) + src(v_uv - vec2(d.x, 0.0)) + src(v_uv + vec2(0.0, d.y)) + src(v_uv - vec2(0.0, d.y)); c.rgb += (c.rgb - n.rgb * 0.25) * (u_strength * 3.0); outColor = clamp(c, 0.0, 1.0); }`,
  'zoom-pulse': `void main() { float p = 0.5 - 0.5 * cos(u_time * rate() * 6.2831); float z = 1.0 + p * (u_strength * 0.25); outColor = src((v_uv - 0.5) / z + 0.5); }`,
  shake: `void main() {
    float freq = 3.5 + u_speed * 8.5;
    float t = u_time * (0.8 + u_speed * 2.4);
    float s1 = springDamped(fract(t * 0.65) * 1.5, freq, 0.32);
    float s2 = springDamped(fract(t * 0.51 + 0.43) * 1.9, freq * 1.17, 0.28);
    vec2 drift = vec2(vnoise(vec2(t * 1.7, 2.1)), vnoise(vec2(t * 1.9 + 5.3, 8.4))) - 0.5;
    float amp = u_strength * 0.05;
    vec2 o = (drift * 0.7 + vec2(s1, s2) * 0.45) * amp;
    float roll = (s1 * 0.35 + (vnoise(vec2(t * 1.2, 13.7)) - 0.5)) * u_strength * 0.03;
    float z = 1.0 + amp * 2.4;
    vec2 p = rot(roll) * ((v_uv - 0.5) * vec2(aspect(), 1.0));
    p.x /= aspect();
    outColor = src(p / z + 0.5 + o); }`,
  'spin-blur': `void main() {
    vec2 c = v_uv - 0.5; vec4 acc = vec4(0.0);
    float a = u_strength * 0.12 * (0.5 + 0.5 * sin(u_time * rate() * 3.0));
    float j = ign(gl_FragCoord.xy) - 0.5;
    for (int i = 0; i < 6; i++) { float t = ((float(i) + 0.5 + j) / 6.0 - 0.5) * a; acc += src(rot(t) * c + 0.5); }
    outColor = acc / 6.0; }`,
  'zoom-blur': `void main() {
    vec2 c = v_uv - 0.5; vec4 acc = vec4(0.0);
    float s = u_strength * 0.15 * (0.6 + 0.4 * sin(u_time * rate() * 4.0));
    float j = ign(gl_FragCoord.xy) * 0.16667;
    for (int i = 0; i < 6; i++) { acc += src(c * (1.0 - s * (float(i) / 6.0 + j)) + 0.5); }
    outColor = acc / 6.0; }`,
  strobe: `void main() { vec4 c = src(v_uv); float on = step(0.5, fract(u_time * (2.0 + u_speed * 10.0))); c.rgb = mix(c.rgb, vec3(c.a), on * u_strength); outColor = c; }`,
  vhs: `void main() {
    vec2 uv = v_uv; float t = u_time * rate();
    float line = vnoise(vec2(uv.y * 120.0, t * 8.0));
    uv.x += (line - 0.5) * 0.0035 * u_strength + sin(uv.y * 28.0 + t * 4.5) * 0.0018 * u_strength;
    float off = 0.0035 * u_strength;
    vec4 c = vec4(src(uv + vec2(off, 0.0)).r, src(uv).g, src(uv - vec2(off * 1.4, 0.0)).b, src(uv).a);
    c.rgb *= 0.93 + 0.07 * sin(uv.y * min(u_res.y, 480.0) * 1.5);
    float band = smoothstep(0.0, 0.025, abs(fract(uv.y + t * 0.1) - 0.5) - 0.475);
    c.rgb += (1.0 - band) * 0.14 * u_strength;
    c.rgb += filmGrain3(uv, u_time).r * 0.08 * u_strength;
    outColor = c; }`,
  'film-grain': `void main() {
    vec4 c = src(v_uv);
    float l = clamp(luma(unpre(c)), 0.0, 1.0);
    float resp = 0.35 + 2.6 * l * (1.0 - l);
    vec3 g = filmGrain3(v_uv, u_time);
    c.rgb += g * (u_strength * 0.28) * resp * c.a;
    outColor = c; }`,
  'old-film': `void main() {
    float t = u_time * 18.0;
    vec2 uv = v_uv + vec2((vnoise(vec2(t * 0.7, 3.1)) - 0.5) * 0.0015, (vnoise(vec2(t, 7.3)) - 0.5) * 0.004) * u_strength;
    vec4 c = src(uv); float l = luma(c.rgb);
    vec3 sep = vec3(l) * vec3(1.07, 0.95, 0.78);
    c.rgb = mix(c.rgb, sep, u_strength);
    c.rgb *= 1.0 - u_strength * 0.08 * (1.0 - vnoise(vec2(t * 1.3, 2.7)));
    float scratch = step(0.996 - u_strength * 0.004, vnoise(vec2(v_uv.x * 180.0, t * 0.5))) * step(0.001, u_strength);
    c.rgb += scratch * 0.22 * u_strength * c.a;
    c.rgb += filmGrain3(v_uv, u_time) * 0.14 * u_strength * c.a;
    c.rgb *= 1.0 - smoothstep(0.3, 0.9, distance(v_uv, vec2(0.5))) * 0.6 * u_strength;
    outColor = c; }`,
  scanlines: `void main() { vec4 c = src(v_uv); float s = 0.5 + 0.5 * sin((v_uv.y * u_res.y * min(0.5 / u_px, 2.0) + u_time * rate() * 20.0)); c.rgb *= 1.0 - s * u_strength * 0.55; outColor = c; }`,
  posterize: `void main() { vec4 c = src(v_uv); float levels = mix(24.0, 2.0, u_strength); vec3 rgb = c.a > 0.0 ? c.rgb / c.a : c.rgb; vec3 q = floor(rgb * levels + 0.5) / levels; outColor = vec4(mix(rgb, q, smoothstep(0.0, 0.1, u_strength)) * c.a, c.a); }`,
  glow: `void main() {
    vec4 c = src(v_uv);
    vec4 b = kawase8(v_uv, u_texel * u_px * 10.0);
    vec3 bright = softKnee(b.rgb, 0.42, 0.25) * 1.65;
    vec3 halation = bright * vec3(1.12, 0.9, 0.72);
    c.rgb = 1.0 - (1.0 - c.rgb) * (1.0 - halation * (u_strength * 1.6));
    c.rgb = mix(c.rgb, c.rgb * 0.9 + 0.08, 0.3 * u_strength);
    outColor = c; }`,
  'light-leak': `void main() {
    vec4 c = src(v_uv); float t = u_time * rate() * 0.4;
    vec2 p1 = vec2(0.1 + 0.3 * sin(t), 0.2 + 0.2 * cos(t * 1.3));
    vec2 p2 = vec2(0.9 - 0.2 * cos(t * 0.7), 0.8 + 0.15 * sin(t * 1.7));
    float organic = 0.7 + 0.6 * fbm(v_uv * 2.5 + vec2(t * 0.3, -t * 0.2));
    vec3 leak = (vec3(1.0, 0.45, 0.15) * smoothstep(0.75, 0.0, distance(v_uv, p1)) + vec3(1.0, 0.2, 0.4) * smoothstep(0.65, 0.0, distance(v_uv, p2))) * organic;
    c.rgb = 1.0 - (1.0 - c.rgb) * (1.0 - leak * u_strength);
    outColor = c; }`,
  flash: `void main() { vec4 c = src(v_uv); float p = pow(max(0.0, sin(u_time * rate() * 3.1416)), 8.0); c.rgb = mix(c.rgb, vec3(c.a), p * u_strength); outColor = c; }`,
  sparkle: `void main() {
    vec4 c = src(v_uv); vec2 g = v_uv * vec2(u_res.x / u_res.y, 1.0) * 18.0; vec2 id = floor(g); vec2 f = fract(g) - 0.5;
    float h = hash12(id); float tw = 0.5 + 0.5 * sin(u_time * rate() * 4.0 + h * 40.0);
    vec2 o = (vec2(hash12(id + 3.1), hash12(id + 7.7)) - 0.5) * 0.6; float d = length(f - o);
    float star = step(0.88, h) * tw * (smoothstep(0.08, 0.0, d) + smoothstep(0.02, 0.0, abs((f - o).x)) * smoothstep(0.25, 0.0, abs((f - o).y)) * 0.6 + smoothstep(0.02, 0.0, abs((f - o).y)) * smoothstep(0.25, 0.0, abs((f - o).x)) * 0.6);
    c.rgb += star * u_strength * 1.2; outColor = c; }`,
  'rgb-split': `void main() {
    vec2 d = v_uv - 0.5;
    float r2 = dot(d, d);
    float k = (u_strength * 0.032) * (0.6 + 0.4 * sin(u_time * rate() * 4.0));
    vec2 ca = d * (k * (0.4 + 2.2 * r2)) + vec2(k * 0.35, 0.0);
    vec4 g = src(v_uv);
    outColor = vec4(src(v_uv + ca).r, g.g, src(v_uv - ca).b, g.a); }`,
  glitch: `void main() {
    float t = floor(u_time * (6.0 + u_speed * 20.0));
    vec2 uv = v_uv; float block = floor(uv.y * (8.0 + hash11(t) * 24.0));
    float on = step(1.0 - u_strength * 0.6, hash11(block + t * 1.7));
    uv.x += on * (hash11(block * 3.3 + t) - 0.5) * 0.15 * u_strength;
    float o = on * 0.02 * u_strength;
    vec4 c = vec4(src(uv + vec2(o, 0.0)).r, src(uv).g, src(uv - vec2(o, 0.0)).b, src(uv).a);
    outColor = c; }`,
  wave: `void main() { vec2 uv = v_uv; uv.x += sin(uv.y * 18.0 + u_time * rate() * 4.0) * 0.012 * u_strength * 2.0; uv.y += cos(uv.x * 14.0 + u_time * rate() * 3.0) * 0.008 * u_strength * 2.0; outColor = src(uv); }`,
  bulge: `void main() { vec2 c = v_uv - 0.5; float r = length(c); float k = u_strength; vec2 uv = 0.5 + c * (1.0 - k * 0.5 + k * r * r * 1.4); outColor = (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) ? vec4(0.0) : src(uv); }`,
  pixelate: `void main() { float cells = mix(160.0, 12.0, u_strength); vec2 size = vec2(cells * u_res.x / u_res.y, cells); outColor = mix(src(v_uv), src((floor(v_uv * size) + 0.5) / size), smoothstep(0.0, 0.08, u_strength)); }`,
  mirror: `void main() { vec2 uv = v_uv; if (u_strength > 0.5) uv.y = uv.y > 0.5 ? 1.0 - uv.y : uv.y; uv.x = uv.x > 0.5 ? 1.0 - uv.x : uv.x; outColor = src(uv); }`,
  kaleidoscope: `void main() { vec2 p = v_uv - 0.5; p.x *= u_res.x / u_res.y; float a = atan(p.y, p.x) + u_time * rate() * 0.3; float r = length(p); float seg = 6.2831 / floor(4.0 + u_strength * 8.0); a = mod(a, seg); a = abs(a - seg * 0.5); vec2 q = vec2(cos(a), sin(a)) * r; q.x /= u_res.x / u_res.y; outColor = mix(src(v_uv), src(q + 0.5), smoothstep(0.0, 0.08, u_strength)); }`,
  edge: `void main() {
    vec2 d = u_texel * u_px;
    float tl = luma(src(v_uv + d * vec2(-1, 1)).rgb), t = luma(src(v_uv + d * vec2(0, 1)).rgb), tr = luma(src(v_uv + d * vec2(1, 1)).rgb);
    float l = luma(src(v_uv + d * vec2(-1, 0)).rgb), r = luma(src(v_uv + d * vec2(1, 0)).rgb);
    float bl = luma(src(v_uv + d * vec2(-1, -1)).rgb), b = luma(src(v_uv + d * vec2(0, -1)).rgb), br = luma(src(v_uv + d * vec2(1, -1)).rgb);
    float gx = -tl - 2.0 * l - bl + tr + 2.0 * r + br; float gy = -bl - 2.0 * b - br + tl + 2.0 * t + tr;
    float e = clamp(length(vec2(gx, gy)) * 2.0, 0.0, 1.0);
    vec4 c = src(v_uv); vec3 sketch = vec3(1.0 - e);
    outColor = vec4(mix(c.rgb, sketch * c.a, u_strength), c.a); }`,
  halftone: `void main() {
    float cells = mix(140.0, 36.0, u_strength); vec2 g = v_uv * vec2(cells * u_res.x / u_res.y, cells);
    vec2 id = floor(g); vec2 f = fract(g) - 0.5;
    vec4 orig = src(v_uv);
    vec4 c = src((id + 0.5) / vec2(cells * u_res.x / u_res.y, cells)); float l = luma(c.rgb);
    float dot = smoothstep(0.05, 0.0, length(f) - sqrt(1.0 - l) * 0.55);
    vec3 ht = mix(vec3(1.0), c.rgb * 0.6, dot) * c.a;
    outColor = vec4(mix(orig.rgb, ht, smoothstep(0.0, 0.08, u_strength)), orig.a); }`,
  'split-screen': `void main() { vec2 uv = v_uv; float n = u_strength > 0.66 ? 4.0 : u_strength > 0.33 ? 3.0 : 2.0; uv.x = fract(uv.x * n); uv.x = (uv.x - 0.5) / n * 1.0 + 0.5; outColor = src(vec2(uv.x * 1.0, v_uv.y)); }`,
  letterbox: `void main() { vec4 c = src(v_uv); float bar = u_strength * 0.16; float m = step(bar, v_uv.y) * step(v_uv.y, 1.0 - bar); outColor = vec4(c.rgb * m, mix(1.0, c.a, m)); }`,
  ...EXTRA_EFFECT_SHADERS,
  ...BODY_EFFECT_SHADERS,
};

export function effectShader(id) {
  const body = Object.hasOwn(EFFECT_SHADERS, id) ? EFFECT_SHADERS[id] : null;
  return body ? FX_HEAD + FX_LIB + body : null;
}

const fxFull = (body) => FX_HEAD + FX_LIB + body;

export const KAWASE_DOWN_FS = fxFull(`
void main() {
  vec2 d = u_texel * (u_strength * 2.2);
  vec4 acc = src(v_uv) * 4.0;
  acc += src(v_uv + vec2(-d.x, -d.y));
  acc += src(v_uv + vec2( d.x, -d.y));
  acc += src(v_uv + vec2(-d.x,  d.y));
  acc += src(v_uv + vec2( d.x,  d.y));
  outColor = acc * 0.125;
}`);

export const KAWASE_UP_FS = fxFull(`
void main() {
  vec2 d = u_texel * (u_strength * 2.2);
  vec4 acc = src(v_uv + vec2(-d.x * 2.0, 0.0));
  acc += src(v_uv + vec2( d.x * 2.0, 0.0));
  acc += src(v_uv + vec2(0.0, -d.y * 2.0));
  acc += src(v_uv + vec2(0.0,  d.y * 2.0));
  acc += src(v_uv + vec2(-d.x, -d.y)) * 2.0;
  acc += src(v_uv + vec2( d.x, -d.y)) * 2.0;
  acc += src(v_uv + vec2(-d.x,  d.y)) * 2.0;
  acc += src(v_uv + vec2( d.x,  d.y)) * 2.0;
  outColor = acc / 12.0;
}`);

const KAWASE_DOWN_RADIUS_FS = fxFull(`uniform float u_radius;
void main() {
  vec2 d = u_texel * (0.75 + u_radius * 2.2);
  vec4 acc = src(v_uv) * 4.0;
  acc += src(v_uv + vec2(-d.x, -d.y));
  acc += src(v_uv + vec2( d.x, -d.y));
  acc += src(v_uv + vec2(-d.x,  d.y));
  acc += src(v_uv + vec2( d.x,  d.y));
  outColor = acc * 0.125;
}`);

const KAWASE_UP_RADIUS_FS = fxFull(`uniform float u_radius;
void main() {
  vec2 d = u_texel * (0.75 + u_radius * 2.2);
  vec4 acc = src(v_uv + vec2(-d.x * 2.0, 0.0));
  acc += src(v_uv + vec2( d.x * 2.0, 0.0));
  acc += src(v_uv + vec2(0.0, -d.y * 2.0));
  acc += src(v_uv + vec2(0.0,  d.y * 2.0));
  acc += src(v_uv + vec2(-d.x, -d.y)) * 2.0;
  acc += src(v_uv + vec2( d.x, -d.y)) * 2.0;
  acc += src(v_uv + vec2(-d.x,  d.y)) * 2.0;
  acc += src(v_uv + vec2( d.x,  d.y)) * 2.0;
  outColor = acc / 12.0;
}`);

const KAWASE_DOWN_FIXED_FS = fxFull(`
void main() {
  vec2 d = u_texel * 1.5;
  vec4 acc = src(v_uv) * 4.0;
  acc += src(v_uv + vec2(-d.x, -d.y));
  acc += src(v_uv + vec2( d.x, -d.y));
  acc += src(v_uv + vec2(-d.x,  d.y));
  acc += src(v_uv + vec2( d.x,  d.y));
  outColor = acc * 0.125;
}`);

const KAWASE_UP_FIXED_FS = fxFull(`
void main() {
  vec2 d = u_texel * 1.5;
  vec4 acc = src(v_uv + vec2(-d.x * 2.0, 0.0));
  acc += src(v_uv + vec2( d.x * 2.0, 0.0));
  acc += src(v_uv + vec2(0.0, -d.y * 2.0));
  acc += src(v_uv + vec2(0.0,  d.y * 2.0));
  acc += src(v_uv + vec2(-d.x, -d.y)) * 2.0;
  acc += src(v_uv + vec2( d.x, -d.y)) * 2.0;
  acc += src(v_uv + vec2(-d.x,  d.y)) * 2.0;
  acc += src(v_uv + vec2( d.x,  d.y)) * 2.0;
  outColor = acc / 12.0;
}`);

const EFFECT_MULTIPASS = {
  blur: {
    kind: 'pyramid',
    levels: 3,
    down: KAWASE_DOWN_FS,
    up: KAWASE_UP_FS,
  },
  'soft-focus': {
    kind: 'pyramid',
    levels: 3,
    down: KAWASE_DOWN_RADIUS_FS,
    up: KAWASE_UP_RADIUS_FS,
    composite: fxFull(`uniform sampler2D u_aux; uniform float u_radius;
void main() {
  vec4 c = src(v_uv);
  vec4 b = texture(u_aux, v_uv);
  vec3 soft = mix(b.rgb, max(b.rgb, c.rgb), 0.6);
  outColor = vec4(mix(c.rgb, soft, u_strength * 0.85), c.a);
}`),
  },
  'tilt-shift': {
    kind: 'pyramid',
    levels: 3,
    down: KAWASE_DOWN_FS,
    up: KAWASE_UP_FS,
    composite: fxFull(`uniform sampler2D u_aux; uniform float u_focus, u_size;
void main() {
  float d = abs(v_uv.y - u_focus);
  float m = smoothstep(u_size * 0.3, u_size * 0.3 + 0.28, d);
  vec4 c = mix(src(v_uv), texture(u_aux, v_uv), m);
  vec3 rgb = unpre(c);
  rgb = mix(vec3(luma(rgb)), rgb, 1.0 + 0.35 * u_strength);
  rgb = (rgb - 0.5) * (1.0 + 0.1 * u_strength) + 0.5;
  outColor = repre(rgb, c.a);
}`),
  },
  'blur-fill': {
    kind: 'pyramid',
    levels: 3,
    down: KAWASE_DOWN_FIXED_FS,
    up: KAWASE_UP_FIXED_FS,
    composite: fxFull(`uniform sampler2D u_aux; uniform float u_size;
void main() {
  float s = 1.0 - u_size * 0.5;
  vec2 uv = (v_uv - 0.5) / s + 0.5;
  vec2 bu = (v_uv - 0.5) * 0.82 + 0.5;
  vec4 bg = texture(u_aux, bu);
  bg.rgb *= 0.65 * (1.0 - (1.0 - smoothstep(0.0, 0.03, sdBox(v_uv - 0.5 + vec2(0.0, 0.006), vec2(0.5 * s)))) * 0.35);
  vec4 fg = inside(uv) ? src(uv) : vec4(0.0);
  outColor = fg + bg * (1.0 - fg.a);
}`),
  },
  bloom: {
    kind: 'pyramid',
    levels: 3,
    prefilter: fxFull(`uniform float u_threshold;
void main() {
  vec2 d = u_texel * 0.5;
  vec4 s = (src(v_uv + vec2(-d.x, -d.y)) + src(v_uv + vec2(d.x, -d.y)) + src(v_uv + vec2(-d.x, d.y)) + src(v_uv + vec2(d.x, d.y))) * 0.25;
  vec3 hi = softKnee(s.rgb, u_threshold, 0.22);
  outColor = vec4(hi * vec3(1.12, 0.9, 0.72), s.a);
}`),
    down: KAWASE_DOWN_FIXED_FS,
    up: KAWASE_UP_FIXED_FS,
    composite: fxFull(`uniform sampler2D u_aux; uniform float u_threshold;
void main() {
  vec4 c = src(v_uv);
  vec3 b = texture(u_aux, v_uv).rgb;
  outColor = vec4(c.rgb + b * u_strength * 1.35, c.a);
}`),
  },
  glow: {
    kind: 'pyramid',
    levels: 3,
    prefilter: fxFull(`
void main() {
  vec2 d = u_texel * 0.5;
  vec4 s = (src(v_uv + vec2(-d.x, -d.y)) + src(v_uv + vec2(d.x, -d.y)) + src(v_uv + vec2(-d.x, d.y)) + src(v_uv + vec2(d.x, d.y))) * 0.25;
  vec3 hi = softKnee(s.rgb, 0.42, 0.25) * 1.65;
  outColor = vec4(hi * vec3(1.12, 0.9, 0.72), s.a);
}`),
    down: KAWASE_DOWN_FIXED_FS,
    up: KAWASE_UP_FIXED_FS,
    composite: fxFull(`uniform sampler2D u_aux;
void main() {
  vec4 c = src(v_uv);
  vec3 halation = texture(u_aux, v_uv).rgb;
  c.rgb = 1.0 - (1.0 - c.rgb) * (1.0 - halation * (u_strength * 1.6));
  c.rgb = mix(c.rgb, c.rgb * 0.9 + 0.08, 0.3 * u_strength);
  outColor = c;
}`),
  },
  'spin-blur': {
    kind: 'passes',
    passes: [
      { key: 'spin0', fs: fxFull(`void main() { vec2 c = v_uv - 0.5; vec4 acc = vec4(0.0); float a = u_strength * 0.08 * (0.5 + 0.5 * sin(u_time * rate() * 3.0)); float j = ign(gl_FragCoord.xy) - 0.5; for (int i = 0; i < 6; i++) { float t = ((float(i) + 0.5 + j) / 6.0 - 0.5) * a; acc += src(rot(t) * c + 0.5); } outColor = acc / 6.0; }`) },
      { key: 'spin1', fs: fxFull(`void main() { vec2 c = v_uv - 0.5; vec4 acc = vec4(0.0); float a = u_strength * 0.04 * (0.5 + 0.5 * sin(u_time * rate() * 3.0)); float j = ign(gl_FragCoord.xy + 13.0) - 0.5; for (int i = 0; i < 6; i++) { float t = ((float(i) + 0.5 + j) / 6.0 - 0.5) * a; acc += src(rot(t) * c + 0.5); } outColor = acc / 6.0; }`) },
    ],
  },
  'zoom-blur': {
    kind: 'passes',
    passes: [
      { key: 'zoom0', fs: fxFull(`void main() { vec2 c = v_uv - 0.5; vec4 acc = vec4(0.0); float s = u_strength * 0.1 * (0.6 + 0.4 * sin(u_time * rate() * 4.0)); float j = ign(gl_FragCoord.xy) * 0.16667; for (int i = 0; i < 6; i++) acc += src(c * (1.0 - s * (float(i) / 6.0 + j)) + 0.5); outColor = acc / 6.0; }`) },
      { key: 'zoom1', fs: fxFull(`void main() { vec2 c = v_uv - 0.5; vec4 acc = vec4(0.0); float s = u_strength * 0.05 * (0.6 + 0.4 * sin(u_time * rate() * 4.0)); float j = ign(gl_FragCoord.xy + 19.0) * 0.16667; for (int i = 0; i < 6; i++) acc += src(c * (1.0 - s * (float(i) / 6.0 + j)) + 0.5); outColor = acc / 6.0; }`) },
    ],
  },
  'whip-blur': {
    kind: 'passes',
    passes: [
      { key: 'whip0', fs: fxFull(`uniform float u_angle; void main() { float t = u_time * (0.4 + u_speed * 2.5); float w = pow(abs(sin(t * PI)), 8.0); vec2 dir = vec2(cos(radians(u_angle)) / aspect(), sin(radians(u_angle))); vec2 px = vec2(1.0 / aspect(), 1.0) * 0.002; float gx = luma(src(v_uv + vec2(px.x, 0.0)).rgb) - luma(src(v_uv - vec2(px.x, 0.0)).rgb); float gy = luma(src(v_uv + vec2(0.0, px.y)).rgb) - luma(src(v_uv - vec2(0.0, px.y)).rgb); vec2 flow = mix(dir, normalize(vec2(gx, gy) + dir * 0.25 + 1e-4), 0.18); float len = (0.008 + 0.13 * w) * u_strength; float j = ign(gl_FragCoord.xy) - 0.5; vec4 acc = vec4(0.0); for (int i = 0; i < 6; i++) acc += src(v_uv + flow * (((float(i) + 0.5 + j) / 6.0 - 0.5) * len + w * u_strength * 0.02)); outColor = acc / 6.0; }`) },
      { key: 'whip1', fs: fxFull(`uniform float u_angle; void main() { float t = u_time * (0.4 + u_speed * 2.5); float w = pow(abs(sin(t * PI)), 8.0); vec2 dir = vec2(cos(radians(u_angle)) / aspect(), sin(radians(u_angle))); float len = (0.004 + 0.06 * w) * u_strength; float j = ign(gl_FragCoord.xy + 11.0) - 0.5; vec4 acc = vec4(0.0); for (int i = 0; i < 6; i++) acc += src(v_uv + dir * (((float(i) + 0.5 + j) / 6.0 - 0.5) * len)); outColor = acc / 6.0; }`) },
    ],
  },
  'sun-rays': {
    kind: 'passes',
    passes: [
      {
        key: 'rays-half',
        scale: 0.5,
        fs: fxFull(`uniform float u_pos;
void main() {
  vec2 L = vec2(u_pos, 0.95);
  vec2 stp = (L - v_uv) / 8.0;
  vec2 uv = v_uv + stp * ign(gl_FragCoord.xy);
  float decay = 1.0; vec3 acc = vec3(0.0);
  for (int i = 0; i < 8; i++) { uv += stp; vec3 s = src(uv).rgb; acc += s * smoothstep(0.5, 0.95, luma(s)) * decay; decay *= 0.84; }
  outColor = vec4(acc / 8.0, 1.0);
}`),
      },
      {
        key: 'rays-comp',
        input: 'both',
        fs: fxFull(`uniform sampler2D u_aux; uniform float u_pos;
void main() {
  vec4 c = src(v_uv);
  vec2 L = vec2(u_pos, 0.95);
  vec2 stp = (L - v_uv) * 0.25 / 8.0;
  vec2 uv = v_uv + stp * ign(gl_FragCoord.xy + 7.0);
  vec3 acc = vec3(0.0); float decay = 1.0;
  for (int i = 0; i < 8; i++) { uv += stp; acc += texture(u_aux, uv).rgb * decay; decay *= 0.88; }
  acc /= 8.0;
  float flick = 0.85 + 0.15 * vnoise(vec2(u_time * rate(), 3.0));
  float halo = exp(-length((v_uv - L) * vec2(aspect(), 1.0)) * 3.5);
  outColor = vec4(c.rgb + (acc * 2.3 + halo * 0.3) * vec3(1.0, 0.9, 0.7) * u_strength * flick, c.a);
}`),
      },
    ],
  },
};

export function multiPassEffect(id) {
  return Object.hasOwn(EFFECT_MULTIPASS, id) ? EFFECT_MULTIPASS[id] : null;
}

/** Place a premultiplied texture with a layer's transform and opacity (per-clip effects). */
export const PLACE_FS = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_tex;
uniform float u_opacity;
uniform vec2 u_texel;
uniform float u_blur;
out vec4 outColor;
void main() {
  vec4 c;
  if (u_blur > 0.0) {
    vec2 d = u_texel * u_blur * 1.4;
    c = texture(u_tex, v_uv) * 0.25;
    c += (texture(u_tex, v_uv + vec2(d.x, 0.0)) + texture(u_tex, v_uv - vec2(d.x, 0.0)) + texture(u_tex, v_uv + vec2(0.0, d.y)) + texture(u_tex, v_uv - vec2(0.0, d.y))) * 0.125;
    c += (texture(u_tex, v_uv + d) + texture(u_tex, v_uv - d) + texture(u_tex, v_uv + vec2(d.x, -d.y)) + texture(u_tex, v_uv + vec2(-d.x, d.y))) * 0.0625;
  } else {
    c = texture(u_tex, v_uv);
  }
  outColor = c * u_opacity;
}`;

const TR_HEAD = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_from;
uniform sampler2D u_to;
uniform float u_progress;
uniform vec2 u_res;
uniform float u_px; // output pixels per project pixel
out vec4 outColor;
float hash12(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
float hash11(float p) { p = fract(p * 0.1031); p *= p + 33.33; p *= p + p; return fract(p); }
vec4 A(vec2 uv) { return (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) ? vec4(0.0) : texture(u_from, uv); }
vec4 B(vec2 uv) { return (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) ? vec4(0.0) : texture(u_to, uv); }
float ease(float p) { return p < 0.5 ? 4.0 * p * p * p : 1.0 - pow(-2.0 * p + 2.0, 3.0) / 2.0; }
float aspect() { return u_res.x / u_res.y; }
`;

export { TRANSITION_SHADERS };

export function transitionShader(id) {
  const body = Object.hasOwn(TRANSITION_SHADERS, id) ? TRANSITION_SHADERS[id] : TRANSITION_SHADERS.mix;
  return TR_HEAD + TR_LIB + body;
}
