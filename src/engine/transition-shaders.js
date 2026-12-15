/**
 * Cinema-grade GLSL ES 3.00 transition shader library and bodies.
 * Exported for shaders.js (TR_HEAD + TR_LIB + body).
 */

/** Shared GLSL ES 3.00 helpers for transition bodies. */
export const TR_LIB = `
const float PI = 3.14159265;
const float TAU = 6.28318531;
float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
vec4 Ac(vec2 uv) { return texture(u_from, clamp(uv, 0.0, 1.0)); }
vec4 Bc(vec2 uv) { return texture(u_to, clamp(uv, 0.0, 1.0)); }
bool inside(vec2 uv) { return uv.x >= 0.0 && uv.y >= 0.0 && uv.x <= 1.0 && uv.y <= 1.0; }
float easeIn(float p) { return p * p * p; }
float easeOut(float p) { float q = 1.0 - p; return 1.0 - q * q * q; }
float sCurve(float p) { float x = clamp(p, 0.0, 1.0); return x * x * x * (x * (x * 6.0 - 15.0) + 10.0); }

// True 1D cubic-bezier solver (4 Newton-Raphson iterations).
float cubicBezier(float t, vec2 p1, vec2 p2) {
  float x = clamp(t, 0.0, 1.0);
  float s = x;
  for (int i = 0; i < 4; i++) {
    float inv = 1.0 - s;
    float bx = 3.0 * inv * inv * s * p1.x + 3.0 * inv * s * s * p2.x + s * s * s - x;
    float dx = 3.0 * inv * inv * p1.x + 6.0 * inv * s * (p2.x - p1.x) + 3.0 * s * s * (1.0 - p2.x);
    s = clamp(s - bx / max(abs(dx), 1e-4) * sign(dx + 1e-6), 0.0, 1.0);
  }
  float inv = 1.0 - s;
  return 3.0 * inv * inv * s * p1.y + 3.0 * inv * s * s * p2.y + s * s * s;
}
float easeCinema(float p) { return cubicBezier(p, vec2(0.65, 0.0), vec2(0.35, 1.0)); }
float easeSnap(float p) { return cubicBezier(p, vec2(0.16, 1.0), vec2(0.3, 1.0)); }

// Damped harmonic spring (normalized so f(0)=0, f(1)=1).
float spring(float t, float zeta, float omega) {
  float x = clamp(t, 0.0, 1.0);
  float wd = omega * sqrt(max(1.0 - zeta * zeta, 0.01));
  float f = 1.0 - exp(-zeta * omega * x) * (cos(wd * x) + (zeta * omega / wd) * sin(wd * x));
  float f1 = 1.0 - exp(-zeta * omega) * (cos(wd) + (zeta * omega / wd) * sin(wd));
  return f / max(f1, 1e-4);
}

// Pulls back a little, then overshoots and settles.
float backInOut(float p) {
  float c = 1.70158 * 1.525;
  if (p < 0.5) { float x = 2.0 * p; return x * x * ((c + 1.0) * x - c) / 2.0; }
  float x = 2.0 * p - 2.0; return (x * x * ((c + 1.0) * x + c) + 2.0) / 2.0;
}

vec2 hash22(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973)); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.xx + p3.yz) * p3.zy); }
float vnoise(vec2 p) {
  vec2 i = floor(p); vec2 f = fract(p); vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash12(i), hash12(i + vec2(1.0, 0.0)), u.x), mix(hash12(i + vec2(0.0, 1.0)), hash12(i + vec2(1.0, 1.0)), u.x), u.y);
}
float fbm(vec2 p) { float s = 0.0; float a = 0.5; for (int i = 0; i < 4; i++) { s += a * vnoise(p); p = p * 2.03 + vec2(17.1, 9.7); a *= 0.5; } return s / 0.9375; }
mat2 rot(float a) { float c = cos(a); float s = sin(a); return mat2(c, -s, s, c); }

// Spatial luminance gradient for optical-flow contour morphing and displacement warps.
vec2 flowVec(sampler2D tex, vec2 uv) {
  vec2 e = (u_px * 2.0) / u_res;
  float lx = luma(texture(tex, clamp(uv + vec2(e.x, 0.0), 0.0, 1.0)).rgb) - luma(texture(tex, clamp(uv - vec2(e.x, 0.0), 0.0, 1.0)).rgb);
  float ly = luma(texture(tex, clamp(uv + vec2(0.0, e.y), 0.0, 1.0)).rgb) - luma(texture(tex, clamp(uv - vec2(0.0, e.y), 0.0, 1.0)).rgb);
  return vec2(lx, ly);
}

// 9-tap jittered directional motion-smear with subtle chromatic dispersion.
vec4 dirBlur(sampler2D tex, vec2 uv, vec2 dir) {
  float jit = hash12(uv * u_res) - 0.5;
  vec4 acc = vec4(0.0);
  for (int i = 0; i < 9; i++) {
    float t = (float(i) + jit) / 8.0 - 0.5;
    vec2 q = clamp(uv + dir * t, 0.0, 1.0);
    acc += texture(tex, q);
  }
  return acc / 9.0;
}

// 9-tap Vogel-disk bokeh blur (replaces brute-force 49-tap / 24-tap loops).
vec4 vogelBlur(sampler2D tex, vec2 uv, vec2 radiusUv) {
  float jit = hash12(uv * u_res) * TAU;
  vec4 acc = vec4(0.0);
  float wsum = 0.0;
  for (int i = 0; i < 9; i++) {
    float fi = float(i);
    float ang = fi * 2.39996323 + jit;
    float r = sqrt((fi + 0.5) / 9.0);
    vec4 s = texture(tex, clamp(uv + vec2(cos(ang), sin(ang)) * r * radiusUv, 0.0, 1.0));
    float w = 1.0 + 0.6 * smoothstep(0.65, 1.0, luma(s.rgb));
    acc += s * w;
    wsum += w;
  }
  return acc / wsum;
}

// 9-tap jittered radial zoom smear.
vec4 radialBlur(sampler2D tex, vec2 uv, float amt, float zoom) {
  vec2 c = uv - 0.5;
  float jit = hash12(uv * u_res) - 0.5;
  vec4 acc = vec4(0.0);
  for (int i = 0; i < 9; i++) {
    float k = 1.0 - amt * ((float(i) + 0.5 + jit) / 9.0);
    acc += texture(tex, clamp(c * k / zoom + 0.5, 0.0, 1.0));
  }
  return acc / 9.0;
}

// Luma-keyed organic light leak.
vec3 lightLeak(vec2 uv, float p, float seed) {
  float s = sin(clamp(p, 0.0, 1.0) * PI);
  vec2 pAsp = uv * vec2(aspect(), 1.0);
  float n1 = fbm(pAsp * 2.2 + vec2(p * 1.4, seed));
  float n2 = fbm(pAsp * 4.1 - vec2(p * 0.9, seed * 1.7));
  float mask = smoothstep(0.32, 0.85, n1 * 0.7 + n2 * 0.35) * s * s;
  vec3 warm = mix(vec3(1.0, 0.42, 0.12), vec3(1.0, 0.92, 0.68), smoothstep(0.45, 0.9, n1));
  return warm * mask * 1.35;
}
`;

/** Transition bodies: mix u_from (outgoing) into u_to (incoming) by u_progress. */
export const TRANSITION_SHADERS = {
  // ---- Basic --------------------------------------------------------------
  mix: `void main() {
  float p = easeCinema(u_progress);
  float bell = sin(p * PI);
  vec2 fa = flowVec(u_from, v_uv);
  vec2 fb = flowVec(u_to, v_uv);
  vec2 morph = (fb - fa) * 0.018 * bell;
  vec4 a = Ac(v_uv + morph * p);
  vec4 b = Bc(v_uv - morph * (1.0 - p));
  outColor = mix(a, b, p);
}`,
  'dip-black': `void main() {
  float p = easeCinema(u_progress);
  vec4 c = p < 0.5 ? A(v_uv) : B(v_uv);
  float env = abs(p * 2.0 - 1.0);
  float l = luma(c.rgb);
  float roll = smoothstep(0.0, 1.0, env * (0.85 + 0.3 * l));
  outColor = vec4(c.rgb * roll, c.a);
}`,
  'dip-white': `void main() {
  float p = easeCinema(u_progress);
  vec4 c = p < 0.5 ? A(v_uv) : B(v_uv);
  float bell = 1.0 - abs(p * 2.0 - 1.0);
  float l = luma(c.rgb);
  float bloom = smoothstep(0.0, 1.0, bell * (0.85 + 0.35 * l));
  vec3 tint = mix(vec3(1.0, 0.95, 0.86), vec3(1.0), bloom);
  outColor = vec4(mix(c.rgb, tint, bloom), max(c.a, bloom * 0.95));
}`,
  'luma-fade': `void main() {
  float p = easeCinema(u_progress);
  vec4 a = A(v_uv); vec4 b = B(v_uv);
  float lb = luma(b.a > 0.0 ? b.rgb / b.a : b.rgb);
  float la = luma(a.a > 0.0 ? a.rgb / a.a : a.rgb);
  float r = (1.0 - lb * 0.75 - la * 0.15) * 0.72;
  float m = smoothstep(r, r + 0.28, p);
  float edge = exp(-pow((m - 0.5) * 4.5, 2.0)) * sin(p * PI);
  vec4 c = mix(a, b, m);
  vec3 leak = vec3(1.0, 0.76, 0.45) * edge * 0.42 * (0.4 + 0.6 * lb);
  outColor = vec4(c.rgb + leak * c.a, c.a);
}`,
  'noise-dissolve': `void main() {
  float p = easeCinema(u_progress);
  vec2 asp = vec2(aspect(), 1.0);
  float n = fbm(v_uv * asp * 5.5) * 0.78 + hash12(floor(v_uv * u_res * 0.5)) * 0.22;
  vec2 disp = (vec2(fbm(v_uv * asp * 5.0 + 4.1), fbm(v_uv * asp * 5.0 + 9.3)) - 0.5) * 0.04 * sin(p * PI);
  float m = smoothstep(n * 0.78, n * 0.78 + 0.22, p);
  vec4 a = Ac(v_uv + disp * p);
  vec4 b = Bc(v_uv - disp * (1.0 - p));
  vec4 c = mix(a, b, m);
  float rim = smoothstep(0.0, 0.5, m) * (1.0 - smoothstep(0.5, 1.0, m));
  outColor = vec4(c.rgb + vec3(1.0, 0.85, 0.65) * rim * 0.35 * c.a, c.a);
}`,

  // ---- Blur ---------------------------------------------------------------
  blur: `void main() {
  float p = easeCinema(u_progress);
  float s = sin(p * PI);
  float r = s * s * 28.0;
  vec2 rad = r * u_px / u_res;
  vec4 a = vogelBlur(u_from, v_uv, rad);
  vec4 b = vogelBlur(u_to, v_uv, rad);
  outColor = mix(a, b, sCurve(smoothstep(0.2, 0.8, p)));
}`,
  'whip-pan': `vec4 pushAt(vec2 uv, float off) { vec2 q = uv + vec2(off, 0.0); return q.x < 1.0 ? Ac(q) : Bc(q - vec2(1.0, 0.0)); }
void main() {
  float p = easeCinema(u_progress);
  float s = sin(u_progress * PI);
  float jit = hash12(v_uv * u_res) - 0.5;
  vec4 acc = vec4(0.0);
  for (int i = 0; i < 8; i++) {
    float k = (float(i) + 0.5 + jit) / 8.0 - 0.5;
    acc += pushAt(v_uv, p + k * 0.28 * s * s);
  }
  acc /= 8.0;
  float ca = 0.012 * s * s;
  float r = pushAt(v_uv, p + ca).r;
  float b = pushAt(v_uv, p - ca).b;
  outColor = vec4(mix(acc.r, r, 0.5), acc.g, mix(acc.b, b, 0.5), acc.a);
}`,
  'focus-pull': `void main() {
  float p = easeCinema(u_progress);
  float s = sin(u_progress * PI);
  vec2 r = vec2(1.0 / aspect(), 1.0) * 0.042 * s * s;
  vec4 a = vogelBlur(u_from, v_uv, r * smoothstep(0.0, 0.65, u_progress));
  vec4 b = vogelBlur(u_to, v_uv, r * smoothstep(1.0, 0.35, u_progress));
  outColor = mix(a, b, sCurve(smoothstep(0.25, 0.75, p)));
}`,
  'spin-smear': `void main() {
  float p = easeCinema(u_progress);
  float s = sin(u_progress * PI);
  vec2 asp = vec2(aspect(), 1.0);
  vec2 q = (v_uv - 0.5) * asp * (1.0 - 0.28 * s * s);
  float base = u_progress < 0.5 ? p * PI : (p - 1.0) * PI;
  float jit = hash12(v_uv * u_res) - 0.5;
  vec4 acc = vec4(0.0);
  for (int i = 0; i < 10; i++) {
    float k = (float(i) + 0.5 + jit) / 10.0 - 0.5;
    vec2 r = rot(base + k * 0.65 * s * s) * q / asp + 0.5;
    acc += u_progress < 0.5 ? Ac(r) : Bc(r);
  }
  outColor = acc / 10.0;
}`,

  // ---- Zoom & Spin --------------------------------------------------------
  'zoom-in': `void main() {
  float p = easeCinema(u_progress);
  float s = sin(u_progress * PI);
  vec2 dir = (v_uv - 0.5) * 0.06 * s * s;
  vec4 a = dirBlur(u_from, (v_uv - 0.5) / (1.0 + p * 1.4) + 0.5, dir);
  vec4 b = dirBlur(u_to, (v_uv - 0.5) * (1.0 + (1.0 - p) * 0.38) + 0.5, dir * 0.6);
  outColor = mix(a, b, sCurve(smoothstep(0.32, 0.72, u_progress)));
}`,
  'zoom-out': `void main() {
  float p = easeCinema(u_progress);
  float s = sin(u_progress * PI);
  vec2 dir = (v_uv - 0.5) * 0.06 * s * s;
  vec4 a = dirBlur(u_from, (v_uv - 0.5) * (1.0 + p * 1.0) + 0.5, dir * 0.6);
  vec4 b = dirBlur(u_to, (v_uv - 0.5) / (1.0 + (1.0 - p) * 1.2) + 0.5, dir);
  outColor = mix(a, b, sCurve(smoothstep(0.32, 0.72, u_progress)));
}`,
  spin: `void main() {
  float p = easeCinema(u_progress);
  float s = sin(u_progress * PI);
  vec2 asp = vec2(aspect(), 1.0);
  vec2 c = (v_uv - 0.5) * asp;
  float ang = p * TAU;
  float z = 1.0 + sin(p * PI) * 1.4;
  vec2 q = rot(ang) * c * z; q.x /= aspect(); q += 0.5;
  vec2 tang = rot(ang + PI * 0.5) * normalize(c + 1e-4) * 0.04 * s * s;
  vec4 a = dirBlur(u_from, q, tang);
  vec4 b = dirBlur(u_to, q, tang);
  outColor = mix(a, b, sCurve(smoothstep(0.38, 0.62, u_progress)));
}`,
  'zoom-punch': `void main() {
  float p = u_progress;
  float s = sin(p * PI);
  float e = spring(p, 0.72, 9.0);
  float zA = 1.0 + e * 0.85;
  float zB = 1.0 + (1.0 - e) * 0.85;
  vec4 acc = p < 0.5 ? radialBlur(u_from, v_uv, 0.24 * s, zA) : radialBlur(u_to, v_uv, 0.24 * s, zB);
  float glow = s * s * s * s * 0.22;
  outColor = vec4(acc.rgb + glow * acc.a, acc.a);
}`,
  twist: `void main() {
  float p = easeCinema(u_progress);
  float s = sin(p * PI);
  vec2 asp = vec2(aspect(), 1.0);
  vec2 q = (v_uv - 0.5) * asp;
  float ang = s * s * 7.0 * (1.0 - smoothstep(0.0, 0.9, length(q)));
  vec2 uvA = rot(ang) * q / asp + 0.5;
  vec2 uvB = rot(-ang) * q / asp + 0.5;
  vec2 sm = vec2(-q.y, q.x) * 0.05 * s * s;
  outColor = mix(dirBlur(u_from, uvA, sm), dirBlur(u_to, uvB, -sm), sCurve(smoothstep(0.36, 0.64, p)));
}`,
  roll: `void main() {
  float p = easeCinema(u_progress);
  float s = sin(u_progress * PI);
  vec2 asp = vec2(aspect(), 1.0);
  vec2 q = (v_uv - 0.5) * asp;
  vec2 qa = rot(-p * PI * 0.5) * q * (1.0 + p * 1.15);
  vec2 qb = rot((1.0 - p) * PI * 0.5) * q * (1.0 + (1.0 - p) * 1.15);
  vec2 sm = vec2(-q.y, q.x) * 0.035 * s * s;
  outColor = mix(dirBlur(u_from, qa / asp + 0.5, sm), dirBlur(u_to, qb / asp + 0.5, -sm), sCurve(smoothstep(0.28, 0.72, u_progress)));
}`,

  // ---- Wipe & Shape -------------------------------------------------------
  'wipe-left': `void main() { float p = easeCinema(u_progress); float e = 2.0 * u_px / u_res.x + 0.012; float m = smoothstep(p - e, p + e, 1.0 - v_uv.x); outColor = mix(B(v_uv), A(v_uv), m); }`,
  'wipe-right': `void main() { float p = easeCinema(u_progress); float e = 2.0 * u_px / u_res.x + 0.012; float m = smoothstep(p - e, p + e, v_uv.x); outColor = mix(B(v_uv), A(v_uv), m); }`,
  'wipe-up': `void main() { float p = easeCinema(u_progress); float e = 2.0 * u_px / u_res.y + 0.012; float m = smoothstep(p - e, p + e, v_uv.y); outColor = mix(B(v_uv), A(v_uv), m); }`,
  'wipe-down': `void main() { float p = easeCinema(u_progress); float e = 2.0 * u_px / u_res.y + 0.012; float m = smoothstep(p - e, p + e, 1.0 - v_uv.y); outColor = mix(B(v_uv), A(v_uv), m); }`,
  'circle-open': `void main() { vec2 p = (v_uv - 0.5) * vec2(aspect(), 1.0); float r = easeCinema(u_progress) * length(vec2(aspect(), 1.0)) * 0.52; outColor = mix(A(v_uv), B(v_uv), 1.0 - smoothstep(r - 0.012, r + 0.012, length(p))); }`,
  'circle-close': `void main() { vec2 p = (v_uv - 0.5) * vec2(aspect(), 1.0); float r = (1.0 - easeCinema(u_progress)) * length(vec2(aspect(), 1.0)) * 0.52; outColor = mix(B(v_uv), A(v_uv), 1.0 - smoothstep(r - 0.012, r + 0.012, length(p))); }`,
  diamond: `void main() { vec2 p = abs(v_uv - 0.5) * vec2(aspect(), 1.0); float d = p.x + p.y; float r = easeCinema(u_progress) * (aspect() * 0.52 + 0.52); outColor = mix(A(v_uv), B(v_uv), 1.0 - smoothstep(r - 0.012, r + 0.012, d)); }`,
  clock: `void main() { float pr = easeCinema(u_progress); vec2 p = v_uv - 0.5; float a = atan(p.x, p.y); float t = (a + PI) / TAU; float e = 0.008; outColor = mix(A(v_uv), B(v_uv), smoothstep(t - e, t + e, pr)); }`,
  blinds: `void main() { float pr = easeCinema(u_progress); float n = 10.0; float f = fract(v_uv.x * n); float e = 0.015; outColor = mix(A(v_uv), B(v_uv), smoothstep(f - e, f + e, pr)); }`,
  'split-open': `void main() {
  float p = easeCinema(u_progress);
  float d = abs(v_uv.x - 0.5) * 2.0;
  float sh = exp(-max(0.0, d - p) * 24.0) * 0.45 * sin(u_progress * PI);
  vec4 a = A(vec2(v_uv.x < 0.5 ? v_uv.x + p * 0.5 : v_uv.x - p * 0.5, v_uv.y));
  vec4 b = B(v_uv); b.rgb *= (1.0 - sh);
  outColor = mix(b, a, smoothstep(p - 0.006, p + 0.006, d));
}`,
  'diagonal-wipe': `void main() {
  float d = (v_uv.x * aspect() + (1.0 - v_uv.y)) / (aspect() + 1.0);
  float p = easeCinema(u_progress) * 1.12 - 0.06;
  vec4 c = mix(A(v_uv), B(v_uv), smoothstep(d - 0.025, d + 0.025, p));
  float line = (1.0 - smoothstep(0.0, 0.014, abs(d - p))) * step(0.01, u_progress) * step(u_progress, 0.99);
  outColor = vec4(c.rgb + line * 0.45 * c.a, c.a);
}`,
  'heart-iris': `float heartF(vec2 p) { p.y += 0.15; float a = p.x * p.x + p.y * p.y - 1.0; return a * a * a - p.x * p.x * p.y * p.y * p.y; }
void main() {
  vec2 p = (v_uv - 0.5) * vec2(aspect(), 1.0);
  float s = easeCinema(u_progress) * 3.2 + 1e-3;
  float m = 1.0 - smoothstep(-0.02, 0.02, heartF(p / s * 2.0));
  outColor = mix(A(v_uv), B(v_uv), m);
}`,
  'star-iris': `float starF(vec2 p) {
  float seg = TAU / 5.0;
  float k = abs(mod(atan(p.x, p.y), seg) - seg * 0.5) / (seg * 0.5);
  return length(p) / mix(0.45, 1.0, k);
}
void main() {
  float e = easeCinema(u_progress);
  vec2 p = rot(e * 1.2) * ((v_uv - 0.5) * vec2(aspect(), 1.0));
  float m = 1.0 - smoothstep(0.97, 1.03, starF(p / (e * 2.6 + 1e-3)));
  outColor = mix(A(v_uv), B(v_uv), m);
}`,
  checker: `void main() {
  float ny = 6.0; float nx = floor(ny * aspect() + 0.5);
  vec2 g = v_uv * vec2(nx, ny); vec2 id = floor(g); vec2 f = fract(g) - 0.5;
  float d = (id.x + id.y) / (nx + ny) * 0.5 + hash12(id) * 0.1;
  float p = easeCinema(clamp((u_progress - d) / 0.4, 0.0, 1.0));
  float m = 1.0 - smoothstep(p * 0.5 - 0.01, p * 0.5 + 0.01, max(abs(f.x), abs(f.y)));
  outColor = mix(A(v_uv), B(v_uv), m * step(0.0001, p));
}`,
  'fan-wipe': `void main() {
  vec2 p = (v_uv - 0.5) * vec2(aspect(), 1.0);
  float f = fract((atan(p.y, p.x) / TAU + 0.5) * 4.0);
  outColor = mix(A(v_uv), B(v_uv), smoothstep(f - 0.012, f + 0.012, easeCinema(u_progress) * 1.03 - 0.015));
}`,
  'wave-wipe': `void main() {
  float edge = easeCinema(u_progress) * 1.3 - 0.15 + sin(v_uv.y * 14.0 + u_progress * 8.0) * 0.05;
  outColor = mix(A(v_uv), B(v_uv), smoothstep(v_uv.x - 0.015, v_uv.x + 0.015, edge));
}`,

  // ---- Slide & Push -------------------------------------------------------
  'slide-left': `void main() {
  float p = easeCinema(u_progress);
  float vel = sin(u_progress * PI) * 0.065;
  vec2 uv = v_uv + vec2(p, 0.0);
  outColor = uv.x < 1.0 ? dirBlur(u_from, uv, vec2(vel, 0.0)) : dirBlur(u_to, uv - vec2(1.0, 0.0), vec2(vel, 0.0));
}`,
  'slide-right': `void main() {
  float p = easeCinema(u_progress);
  float vel = sin(u_progress * PI) * 0.065;
  vec2 uv = v_uv - vec2(p, 0.0);
  outColor = uv.x >= 0.0 ? dirBlur(u_from, uv, vec2(vel, 0.0)) : dirBlur(u_to, uv + vec2(1.0, 0.0), vec2(vel, 0.0));
}`,
  'slide-up': `void main() {
  float p = easeCinema(u_progress);
  float vel = sin(u_progress * PI) * 0.065;
  vec2 uv = v_uv - vec2(0.0, p);
  outColor = uv.y >= 0.0 ? dirBlur(u_from, uv, vec2(0.0, vel)) : dirBlur(u_to, uv + vec2(0.0, 1.0), vec2(0.0, vel));
}`,
  'slide-down': `void main() {
  float p = easeCinema(u_progress);
  float vel = sin(u_progress * PI) * 0.065;
  vec2 uv = v_uv + vec2(0.0, p);
  outColor = uv.y < 1.0 ? dirBlur(u_from, uv, vec2(0.0, vel)) : dirBlur(u_to, uv - vec2(0.0, 1.0), vec2(0.0, vel));
}`,
  'cover-left': `void main() {
  float p = easeCinema(u_progress); float x0 = 1.0 - p;
  if (v_uv.x >= x0) { outColor = dirBlur(u_to, v_uv - vec2(x0, 0.0), vec2(sin(u_progress * PI) * 0.045, 0.0)); return; }
  vec4 a = A(v_uv);
  float sh = exp(-(x0 - v_uv.x) * 35.0) * 0.55 * step(0.001, p);
  outColor = vec4(a.rgb * (1.0 - 0.35 * p) * (1.0 - sh), a.a);
}`,
  'reveal-right': `void main() {
  float p = easeCinema(u_progress);
  if (v_uv.x >= p) { outColor = dirBlur(u_from, v_uv - vec2(p, 0.0), vec2(sin(u_progress * PI) * 0.045, 0.0)); return; }
  vec4 b = B(v_uv);
  float sh = exp(-(p - v_uv.x) * 35.0) * 0.55 * step(p, 0.999);
  outColor = vec4(b.rgb * (0.65 + 0.35 * p) * (1.0 - sh), b.a);
}`,
  'bounce-push': `void main() {
  float p = backInOut(u_progress);
  float vel = sin(u_progress * PI) * 0.05;
  vec2 uv = v_uv + vec2(p, 0.0);
  outColor = uv.x < 1.0 ? dirBlur(u_from, uv, vec2(vel, 0.0)) : dirBlur(u_to, uv - vec2(1.0, 0.0), vec2(vel, 0.0));
}`,
  'corner-slide': `void main() {
  float p = easeCinema(u_progress);
  vec2 uv = v_uv - vec2(1.0 - p);
  if (uv.x >= 0.0 && uv.y >= 0.0) { outColor = dirBlur(u_to, uv, vec2(sin(u_progress * PI) * 0.035)); return; }
  vec4 a = A(v_uv);
  float d = max(-uv.x, -uv.y);
  float sh = exp(-d * 38.0) * 0.55 * step(0.001, p);
  outColor = vec4(a.rgb * (1.0 - 0.35 * p) * (1.0 - sh), a.a);
}`,
  stripes: `void main() {
  float n = 8.0;
  float id = floor(v_uv.y * n);
  float p = easeCinema(clamp((u_progress - id / (n - 1.0) * 0.35) / 0.65, 0.0, 1.0));
  float dir = mod(id, 2.0) < 0.5 ? 1.0 : -1.0;
  vec2 uv = v_uv - vec2(dir * (1.0 - p), 0.0);
  outColor = (uv.x >= 0.0 && uv.x <= 1.0) ? dirBlur(u_to, uv, vec2(sin(p * PI) * 0.04, 0.0)) : A(v_uv);
}`,

  // ---- Light & Leak -------------------------------------------------------
  flash: `void main() {
  float p = easeCinema(u_progress);
  float w = pow(1.0 - abs(u_progress * 2.0 - 1.0), 2.2);
  vec4 c = mix(A(v_uv), B(v_uv), smoothstep(0.45, 0.55, p));
  vec3 leak = lightLeak(v_uv, u_progress, 1.3);
  outColor = vec4(mix(c.rgb + leak * 0.4, vec3(1.0), w), max(c.a, w));
}`,
  'light-sweep': `void main() {
  float p = easeCinema(u_progress);
  float d = (v_uv.x * aspect() + v_uv.y * 0.6) / (aspect() + 0.6);
  float x = p * 1.5 - 0.25;
  vec4 c = mix(A(v_uv), B(v_uv), smoothstep(x + 0.045, x - 0.045, d));
  float k = (d - x) / 0.075;
  float band = exp(-k * k);
  vec3 tint = mix(vec3(1.0, 0.88, 0.72), vec3(1.0, 0.98, 0.94), band);
  outColor = vec4(c.rgb + tint * band * (0.9 + 0.5 * luma(c.rgb)), max(c.a, band));
}`,
  'film-burn': `void main() {
  float p = easeCinema(u_progress);
  float v = fbm(v_uv * vec2(aspect(), 1.0) * 2.6 + 3.0);
  float d = p * 1.52 - 0.26 - v;
  float glow = exp(-abs(d - 0.05) * 24.0);
  float s = sin(u_progress * PI);
  vec4 c = mix(A(v_uv), B(v_uv), smoothstep(0.0, 0.16, d));
  vec3 hot = mix(vec3(1.0, 0.32, 0.05), vec3(1.0, 0.92, 0.62), glow);
  vec3 leak = lightLeak(v_uv, u_progress, 4.7);
  outColor = vec4(c.rgb + hot * glow * 1.35 * s + leak * 0.55, c.a);
}`,
  'flare-pass': `void main() {
  float p = easeCinema(u_progress);
  float s = sin(u_progress * PI);
  vec4 c = mix(A(v_uv), B(v_uv), smoothstep(0.4, 0.6, p));
  vec2 d = (v_uv - vec2(mix(-0.1, 1.1, p), 0.55)) * vec2(aspect(), 1.0);
  float core = 0.022 / (length(d) + 0.022);
  float streak = exp(-abs(d.y) * 65.0) * exp(-abs(d.x) * 1.15);
  vec3 f = vec3(1.0, 0.95, 0.85) * core * 0.65 + vec3(0.45, 0.72, 1.0) * streak * 0.95;
  outColor = vec4(c.rgb * (1.0 + s * s * 0.45) + f * s + lightLeak(v_uv, u_progress, 2.9) * 0.35, c.a);
}`,
  'color-burn': `void main() {
  float p = easeCinema(u_progress);
  float s = sin(u_progress * PI);
  vec4 a = A(v_uv); vec4 b = B(v_uv);
  vec3 leak = lightLeak(v_uv, u_progress, 7.1);
  vec3 burn = mix(a.rgb, vec3(1.0, 0.52, 0.12) * (a.rgb + 0.22), s) + leak * 0.5;
  outColor = mix(vec4(burn, a.a), b, smoothstep(0.42, 0.74, p));
}`,

  // ---- Glitch & Displacement ----------------------------------------------
  pixelize: `void main() {
  float s = sin(easeCinema(u_progress) * PI);
  float cells = mix(420.0, 14.0, s * s);
  vec2 size = vec2(cells * aspect(), cells);
  vec2 uv = s > 0.02 ? (floor(v_uv * size) + 0.5) / size : v_uv;
  outColor = mix(A(uv), B(uv), smoothstep(0.42, 0.58, u_progress));
}`,
  glitch: `void main() {
  float s = sin(u_progress * PI);
  float t = floor(u_progress * 30.0);
  float block = floor(v_uv.y * 18.0);
  float off = (hash11(block + t) - 0.5) * 0.2 * s * step(0.38, hash11(block * 1.3 + t));
  vec2 uv = v_uv + vec2(off, 0.0);
  vec2 disp = vec2(0.022 * s, 0.0);
  vec4 a = vec4(Ac(uv + disp).r, Ac(uv).g, Ac(uv - disp).b, Ac(uv).a);
  vec4 b = vec4(Bc(uv + disp).r, Bc(uv).g, Bc(uv - disp).b, Bc(uv).a);
  outColor = mix(a, b, smoothstep(0.44, 0.56, u_progress));
}`,
  ripple: `void main() {
  float p = easeCinema(u_progress);
  vec2 p2 = v_uv - 0.5;
  float d = length(p2 * vec2(aspect(), 1.0));
  float s = sin(u_progress * PI);
  vec2 dir = normalize(p2 + 1e-5);
  float wave = sin(d * 52.0 - p * 26.0) * 0.028 * s;
  vec2 uv = v_uv + dir * wave;
  vec2 ca = dir * 0.008 * s;
  vec4 a = vec4(Ac(uv + ca).r, Ac(uv).g, Ac(uv - ca).b, Ac(uv).a);
  vec4 b = vec4(Bc(uv + ca).r, Bc(uv).g, Bc(uv - ca).b, Bc(uv).a);
  outColor = mix(a, b, sCurve(smoothstep(0.2, 0.8, p)));
}`,
  'channel-tear': `void main() {
  float p = easeCinema(u_progress); float s = sin(u_progress * PI);
  float t = floor(p * 14.0);
  vec2 uv = v_uv + vec2(0.0, (hash11(floor(v_uv.x * 18.0) + t * 3.1) - 0.5) * 0.25 * s);
  vec2 o = vec2(0.022 * s, 0.0);
  vec4 r = p < 0.42 ? Ac(uv + o) : Bc(uv + o);
  vec4 g = p < 0.5 ? Ac(uv) : Bc(uv);
  vec4 b = p < 0.58 ? Ac(uv - o) : Bc(uv - o);
  outColor = vec4(r.r, g.g, b.b, g.a);
}`,
  melt: `void main() {
  float n = fbm(vec2(v_uv.x * 14.0, 0.5)) * 0.65 + hash11(floor(v_uv.x * 120.0)) * 0.15;
  float y = v_uv.y + easeIn(u_progress) * (1.0 + n * 1.5) * 1.1;
  outColor = y > 1.0 ? B(v_uv) : A(vec2(v_uv.x, y));
}`,
  shatter: `void main() {
  vec2 asp = vec2(aspect(), 1.0);
  vec2 g = v_uv * asp * 5.0; vec2 id = floor(g);
  float best = 9.0; float second = 9.0; vec2 cell = id;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    vec2 c = id + vec2(float(x), float(y));
    float d = length(g - c - hash22(c));
    if (d < best) { second = best; best = d; cell = c; } else if (d < second) second = d;
  }
  float q = clamp((easeCinema(u_progress) - hash12(cell * 1.3) * 0.5) / 0.5, 0.0, 1.0);
  q *= q;
  vec2 vel = (hash22(cell * 2.7) - 0.5) * vec2(0.6, 0.3) + vec2(0.0, -0.9);
  vec4 a = A(v_uv - vel * q / asp) * (1.0 - q);
  float crack = (1.0 - smoothstep(0.0, 0.04, second - best)) * step(0.001, u_progress) * (1.0 - q);
  a.rgb = mix(a.rgb, vec3(0.95) * a.a, crack * 0.65);
  outColor = a + B(v_uv) * (1.0 - a.a);
}`,
  'wave-warp': `void main() {
  float p = easeCinema(u_progress); float s = sin(u_progress * PI);
  vec2 disp = vec2(
    sin(v_uv.y * 20.0 + p * 11.0) * 0.045 + (fbm(v_uv * 5.0 + p * 2.0) - 0.5) * 0.03,
    cos(v_uv.x * 15.0 + p * 8.0) * 0.03
  ) * s;
  vec2 uv = v_uv + disp;
  vec2 ca = disp * 0.25;
  vec4 a = vec4(Ac(uv + ca).r, Ac(uv).g, Ac(uv - ca).b, Ac(uv).a);
  vec4 b = vec4(Bc(uv + ca).r, Bc(uv).g, Bc(uv - ca).b, Bc(uv).a);
  outColor = mix(a, b, sCurve(smoothstep(0.28, 0.72, p)));
}`,

  // ---- 3D -----------------------------------------------------------------
  cube: `void main() {
  float th = ease(u_progress) * PI * 0.5;
  vec2 sp = (v_uv - 0.5) * (1.0 + 0.35 * sin(u_progress * PI));
  float D = 2.2;
  vec3 o = vec3(0.0, 0.0, -D); vec3 d = vec3(sp, D); vec3 nd = normalize(d);
  float cs = cos(th); float sn = sin(th);
  vec3 piv = vec3(0.0, 0.0, 0.5);
  vec3 cA = piv + vec3(-0.5 * sn, 0.0, -0.5 * cs); vec3 nA = vec3(-sn, 0.0, -cs); vec3 tA = vec3(cs, 0.0, -sn);
  vec3 cB = piv + vec3(0.5 * cs, 0.0, -0.5 * sn); vec3 nB = vec3(cs, 0.0, -sn); vec3 tB = vec3(sn, 0.0, cs);
  vec4 col = vec4(0.0); float best = 1e9;
  float dn = dot(d, nA);
  if (dn < 0.0) {
    float t = dot(cA - o, nA) / dn; vec3 h = o + d * t;
    vec2 uv = vec2(dot(h - cA, tA) + 0.5, h.y + 0.5);
    if (t > 0.0 && inside(uv)) { vec4 a = A(uv); col = vec4(a.rgb * (0.45 + 0.55 * -dot(nd, nA)), a.a); best = t; }
  }
  dn = dot(d, nB);
  if (dn < 0.0) {
    float t = dot(cB - o, nB) / dn; vec3 h = o + d * t;
    vec2 uv = vec2(dot(h - cB, tB) + 0.5, h.y + 0.5);
    if (t > 0.0 && t < best && inside(uv)) { vec4 b = B(uv); col = vec4(b.rgb * (0.45 + 0.55 * -dot(nd, nB)), b.a); }
  }
  outColor = col;
}`,
  'card-flip': `void main() {
  float th = ease(u_progress) * PI;
  vec2 sp = (v_uv - 0.5) * (1.0 + 0.3 * sin(u_progress * PI));
  float D = 2.5;
  vec3 o = vec3(0.0, 0.0, -D); vec3 d = vec3(sp, D);
  vec3 n = vec3(-sin(th), 0.0, -cos(th)); vec3 t = vec3(cos(th), 0.0, -sin(th));
  float dn = dot(d, n);
  if (abs(dn) < 1e-5) { outColor = vec4(0.0); return; }
  vec3 h = o + d * (dot(-o, n) / dn);
  vec2 uv = vec2(dot(h, t) + 0.5, h.y + 0.5);
  if (!inside(uv)) { outColor = vec4(0.0); return; }
  float shade = 0.5 + 0.5 * abs(dot(normalize(d), n));
  vec4 c = dn < 0.0 ? A(uv) : B(vec2(1.0 - uv.x, uv.y));
  outColor = vec4(c.rgb * shade, c.a);
}`,
  'page-turn': `void main() {
  float asp = aspect();
  vec2 P = vec2(v_uv.x * asp, v_uv.y);
  vec2 corner = vec2(asp, 0.0);
  vec2 dir = normalize(vec2(-1.0, 0.5));
  float L = max(dot(vec2(0.0, 1.0) - corner, dir), dot(-corner, dir));
  float R = 0.1;
  float f = ease(u_progress) * (L + PI * R + 0.02) - 0.01;
  float x = dot(P - corner, dir);
  vec4 b = B(v_uv);
  if (x > f) {
    float ub = 2.0 * f - PI * R - x;
    vec2 Q = P + dir * (ub - x); vec2 bu = vec2(Q.x / asp, Q.y);
    if (inside(bu)) { vec4 a = A(bu); outColor = vec4(mix(a.rgb, vec3(0.94) * a.a, 0.7), a.a); return; }
    vec4 a = A(v_uv);
    outColor = vec4(a.rgb * (1.0 - 0.25 * exp(-(x - f) * 30.0) * step(0.001, u_progress)), a.a);
    return;
  }
  if (x > f - R) {
    float s1 = asin(clamp((f - x) / R, -1.0, 1.0));
    float u2 = f - R * (PI - s1);
    vec2 Q = P + dir * (u2 - x); vec2 uv2 = vec2(Q.x / asp, Q.y);
    if (inside(uv2)) { vec4 a = A(uv2); outColor = vec4(mix(a.rgb, vec3(0.94) * a.a, 0.7) * (0.75 + 0.25 * sin(s1)), a.a); return; }
    float u1 = f - R * s1;
    Q = P + dir * (u1 - x); vec2 uv1 = vec2(Q.x / asp, Q.y);
    if (inside(uv1)) { vec4 a = A(uv1); outColor = vec4(a.rgb * (0.65 + 0.35 * cos(s1)), a.a); return; }
  }
  float sh = 0.45 * exp(-max(0.0, f - R - x) * 18.0) * step(0.001, u_progress);
  outColor = vec4(b.rgb * (1.0 - sh), b.a);
}`,
  'swing-door': `void main() {
  float p = ease(u_progress);
  float th = p * 1.45;
  float D = 2.0;
  vec3 o = vec3(0.0, 0.0, -D); vec3 d = vec3(v_uv - 0.5, D);
  vec3 hinge = vec3(-0.5, 0.0, 0.0);
  vec3 t = vec3(cos(th), 0.0, -sin(th)); vec3 n = vec3(-sin(th), 0.0, -cos(th));
  vec4 b = B(v_uv); b.rgb *= 0.6 + 0.4 * p;
  float dn = dot(d, n);
  if (dn < -1e-5) {
    float k = dot(hinge - o, n) / dn; vec3 h = o + d * k;
    vec2 uv = vec2(dot(h - hinge, t), h.y + 0.5);
    if (k > 0.0 && inside(uv)) {
      vec4 a = A(uv) * (1.0 - smoothstep(0.85, 1.0, u_progress));
      outColor = vec4(a.rgb * (0.5 + 0.5 * -dot(normalize(d), n)), a.a) + b * (1.0 - a.a);
      return;
    }
  }
  outColor = b;
}`,
};
