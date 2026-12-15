/**
 * Effects & Transitions Performance Benchmark (Before / After comparison).
 *
 * Exercises Sibcut's compositor, fx-render, shaders, and transitions pipeline
 * headlessly using a WebGL2 mock with 15+ stacked effects and overlapping
 * transitions, measuring:
 *   1. Static GLSL shader texture-tap counts (per-shader & stacked total).
 *   2. CPU / frame render time (mean, p50, p95, min, max in ms).
 *   3. Per-frame heap allocations (bytes/frame via v8/process.memoryUsage) and
 *      WebGL object/draw/program/uniform call counts per frame.
 *
 * Usage:
 *   node --expose-gc tools/bench-effects.mjs
 *   node tools/bench-effects.mjs --frames 120 --warmup 20 --json
 */
import { performance } from 'node:perf_hooks';
import v8 from 'node:v8';
import { register } from 'node:module';

// Handle Vite `?url` / `?raw` / `?worker` asset imports when running directly under Node.js.
const viteAssetLoader = `
export async function resolve(specifier, context, nextResolve) {
  if (/\\?(url|raw|worker)$/.test(specifier)) {
    return { url: 'vite-asset:///' + encodeURIComponent(specifier), shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
export async function load(url, context, nextLoad) {
  if (url.startsWith('vite-asset:///')) {
    return { format: 'module', source: 'export default "";', shortCircuit: true };
  }
  return nextLoad(url, context);
}
`;
register('data:text/javascript,' + encodeURIComponent(viteAssetLoader));

const { Compositor } = await import('../src/engine/compositor.js');
const { EFFECT_SHADERS, TRANSITION_SHADERS, effectShader, transitionShader } = await import('../src/engine/shaders.js');
const { effectDefaults } = await import('../src/model/effect-params.js');

const args = process.argv.slice(2);
const argNum = (flag, def) => {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] ? Number(args[idx + 1]) : def;
};
const FRAMES = argNum('--frames', 120);
const WARMUP = argNum('--warmup', 20);
const JSON_OUT = args.includes('--json');

/* -------------------------------------------------------------------------- */
/* 1. Static GLSL Texture-Tap Analyzer                                        */
/* -------------------------------------------------------------------------- */

function parseLoopCount(header) {
  // Matches: int i = -4; i <= 4; i++  or  int i = 0; i < 24; i++
  const m = header.match(/for\s*\(\s*int\s+\w+\s*=\s*(-?\d+)\s*;\s*\w+\s*(<=|<|>=|>)\s*(-?\d+)/);
  if (!m) return 1;
  const start = Number(m[1]);
  const op = m[2];
  const end = Number(m[3]);
  if (op === '<=') return Math.max(0, end - start + 1);
  if (op === '<') return Math.max(0, end - start);
  if (op === '>=') return Math.max(0, start - end + 1);
  if (op === '>') return Math.max(0, start - end);
  return 1;
}

/**
 * Estimate texture taps in a GLSL function body by tracking brace depth and
 * nested `for` loop multipliers. Counts `src(`, `A(`, `B(`, `texture(` and
 * known multi-tap library helpers (`discBlur`, `radialBlur`, etc.) if present.
 */
function countBodyTaps(body, helperTaps = new Map()) {
  const clean = body.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  let taps = 0;
  const loopStack = []; // { braceDepth, mult }
  let braceDepth = 0;
  let pendingMult = null;

  // Tokenize by characters/words so we handle single-statement `for (...) stmt;`
  // as well as block `for (...) { ... }` and nested loops like `for (...) for (...) { ... }`.
  let i = 0;
  const n = clean.length;
  const skipWs = () => { while (i < n && /\s/.test(clean[i])) i++; };

  while (i < n) {
    skipWs();
    if (i >= n) break;

    if (clean.startsWith('for', i) && !/\w/.test(clean[i + 3] || '')) {
      const open = clean.indexOf('(', i + 3);
      if (open !== -1) {
        let depth = 1;
        let j = open + 1;
        while (j < n && depth > 0) {
          if (clean[j] === '(') depth++;
          else if (clean[j] === ')') depth--;
          j++;
        }
        const header = clean.slice(i, j);
        const mult = parseLoopCount(header);
        pendingMult = (pendingMult ?? 1) * mult;
        i = j;
        continue;
      }
    }

    const ch = clean[i];
    if (ch === '{') {
      braceDepth++;
      if (pendingMult !== null) {
        loopStack.push({ braceDepth, mult: pendingMult, single: false });
        pendingMult = null;
      }
      i++;
      continue;
    }
    if (ch === '}') {
      while (loopStack.length && loopStack[loopStack.length - 1].braceDepth === braceDepth) {
        loopStack.pop();
      }
      braceDepth = Math.max(0, braceDepth - 1);
      i++;
      continue;
    }
    if (ch === ';') {
      while (loopStack.length && loopStack[loopStack.length - 1].single) {
        loopStack.pop();
      }
      i++;
      continue;
    }

    // Check if we're entering a single-statement loop body without braces
    if (pendingMult !== null) {
      loopStack.push({ braceDepth, mult: pendingMult, single: true });
      pendingMult = null;
    }

    // Match identifier followed by '('
    const idMatch = clean.slice(i).match(/^([A-Za-z_]\w*)\s*\(/);
    if (idMatch) {
      const fn = idMatch[1];
      let currentMult = 1;
      for (const l of loopStack) currentMult *= l.mult;

      if (fn === 'src' || fn === 'A' || fn === 'B' || fn === 'texture') {
        taps += currentMult;
      } else if (helperTaps.has(fn)) {
        taps += helperTaps.get(fn) * currentMult;
      }
      i += idMatch[1].length;
      continue;
    }

    i++;
  }
  return taps;
}

function extractHelperTaps(fullGlsl) {
  const helpers = new Map();
  // Find helper function definitions before `void main()`
  const mainIdx = fullGlsl.indexOf('void main');
  const preamble = mainIdx >= 0 ? fullGlsl.slice(0, mainIdx) : fullGlsl;
  const fnRe = /(?:vec[234]|float|int|void)\s+([A-Za-z_]\w*)\s*\([^)]*\)\s*\{/g;
  let m;
  while ((m = fnRe.exec(preamble)) !== null) {
    const name = m[1];
    if (name === 'src' || name === 'A' || name === 'B' || name === 'main') continue;
    let depth = 1;
    let j = m.index + m[0].length;
    while (j < preamble.length && depth > 0) {
      if (preamble[j] === '{') depth++;
      else if (preamble[j] === '}') depth--;
      j++;
    }
    const body = preamble.slice(m.index + m[0].length, j - 1);
    const t = countBodyTaps(body, helpers);
    if (t > 0) helpers.set(name, t);
  }
  return helpers;
}

function measureShaderTaps(fullGlsl, bodyOnly) {
  const helpers = extractHelperTaps(fullGlsl);
  return countBodyTaps(bodyOnly, helpers);
}

/* -------------------------------------------------------------------------- */
/* 2. Headless WebGL2 Mock with Telemetry                                     */
/* -------------------------------------------------------------------------- */

function parseUniformNames(src) {
  const names = [];
  const clean = src.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  const re = /uniform\s+(?:lowp\s+|mediump\s+|highp\s+)?\w+\s+([^;]+);/g;
  let m;
  while ((m = re.exec(clean)) !== null) {
    for (const part of m[1].split(',')) {
      const name = part.trim().replace(/\[.*\]/, '').split(/\s+/)[0];
      if (name) names.push(name);
    }
  }
  return names;
}

function createMockWebGL2(stats) {
  let nextId = 1;
  const gl = {
    // Constants
    TEXTURE_2D: 0x0DE1,
    TEXTURE_3D: 0x806F,
    TEXTURE0: 0x84C0,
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
    RGBA32F: 0x8814,
    UNSIGNED_BYTE: 0x1401,
    FLOAT: 0x1406,
    FRAMEBUFFER: 0x8D40,
    COLOR_ATTACHMENT0: 0x8CE0,
    ARRAY_BUFFER: 0x8892,
    STATIC_DRAW: 0x88E4,
    TRIANGLE_STRIP: 0x0005,
    COLOR_BUFFER_BIT: 0x4000,
    DEPTH_TEST: 0x0B71,
    BLEND: 0x0BE2,
    ONE: 1,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    UNPACK_FLIP_Y_WEBGL: 0x9240,
    UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
    UNPACK_COLORSPACE_CONVERSION_WEBGL: 0x9243,
    UNPACK_ALIGNMENT: 0x0CF5,
    BROWSER_DEFAULT_WEBGL: 0x9244,
    VERTEX_SHADER: 0x8B31,
    FRAGMENT_SHADER: 0x8B30,
    COMPILE_STATUS: 0x8B81,
    LINK_STATUS: 0x8B82,
    ACTIVE_UNIFORMS: 0x8B86,

    getExtension() { return {}; },
    createBuffer() { stats.buffersCreated++; return { id: nextId++ }; },
    bindBuffer() {},
    bufferData() {},
    createVertexArray() { return { id: nextId++ }; },
    bindVertexArray() {},
    enableVertexAttribArray() {},
    vertexAttribPointer() {},
    pixelStorei() {},
    createShader(type) { return { id: nextId++, type, src: '' }; },
    shaderSource(s, src) { s.src = src; },
    compileShader() {},
    getShaderParameter() { return true; },
    getShaderInfoLog() { return ''; },
    deleteShader() {},
    createProgram() { stats.programsCompiled++; return { id: nextId++, shaders: [], uniforms: [] }; },
    attachShader(p, s) { p.shaders.push(s.src); },
    bindAttribLocation() {},
    linkProgram(p) {
      const set = new Set();
      for (const s of p.shaders) {
        for (const u of parseUniformNames(s)) set.add(u);
      }
      p.uniforms = [...set];
    },
    getProgramParameter(p, pname) {
      if (pname === gl.ACTIVE_UNIFORMS) return p.uniforms.length;
      return true;
    },
    getProgramInfoLog() { return ''; },
    getActiveUniform(p, i) { return { name: p.uniforms[i] }; },
    getUniformLocation(p, name) { return { progId: p.id, name }; },
    useProgram() { stats.programSwitches++; },

    createTexture() { stats.texturesCreated++; return { id: nextId++ }; },
    deleteTexture() { stats.texturesDeleted++; },
    bindTexture() { stats.textureBinds++; },
    activeTexture() {},
    texParameteri() {},
    texStorage2D() { stats.texStorageCalls++; },
    texStorage3D() { stats.texStorageCalls++; },
    texImage2D() { stats.texUploads++; },
    texImage3D() { stats.texUploads++; },
    texSubImage2D() { stats.texUploads++; },
    texSubImage3D() { stats.texUploads++; },
    deleteBuffer() {},
    deleteVertexArray() {},
    deleteProgram() {},

    createFramebuffer() { stats.fbosCreated++; return { id: nextId++ }; },
    deleteFramebuffer() { stats.fbosDeleted++; },
    bindFramebuffer() { stats.fboBinds++; },
    framebufferTexture2D() {},

    viewport() {},
    enable() {},
    disable() {},
    blendFunc() {},
    clearColor() {},
    clear() {},

    uniform1i() { stats.uniformCalls++; },
    uniform1f() { stats.uniformCalls++; },
    uniform2f() { stats.uniformCalls++; },
    uniform3f() { stats.uniformCalls++; },
    uniform4f() { stats.uniformCalls++; },
    uniform2fv() { stats.uniformCalls++; },
    uniform3fv() { stats.uniformCalls++; },
    uniform4fv() { stats.uniformCalls++; },
    uniformMatrix3fv() { stats.uniformCalls++; },

    drawArrays() { stats.drawCalls++; },
    readPixels() {},
  };
  return gl;
}

function createMockCanvas(gl) {
  return {
    width: 1920,
    height: 1080,
    getContext(kind) {
      return kind === 'webgl2' ? gl : null;
    },
    addEventListener() {},
  };
}

/* -------------------------------------------------------------------------- */
/* 3. Workload: 18 Stacked Effects + 2 Overlapping Transitions + 4 Global FX  */
/* -------------------------------------------------------------------------- */

const STACKED_EFFECT_IDS = [
  'blur', 'glow', 'bloom', 'bokeh', 'soft-focus', 'tilt-shift',
  'spin-blur', 'zoom-blur', 'whip-blur', 'lens-flare', 'sun-rays',
  'rgb-split', 'film-grain', 'shake', 'handheld', 'vignette',
  'sharpen', 'edge',
].filter((id) => Object.hasOwn(EFFECT_SHADERS, id));

const OVERLAPPING_TRANSITION_IDS = [
  'blur', 'whip-pan',
].filter((id) => Object.hasOwn(TRANSITION_SHADERS, id));

const GLOBAL_EFFECT_IDS = [
  'bloom', 'film-grain', 'vignette', 'rgb-split',
].filter((id) => Object.hasOwn(EFFECT_SHADERS, id));

function buildEffectInstance(id) {
  const params = effectDefaults(id);
  // Ensure every effect is active (non-zero strength/amount)
  if ('strength' in params && params.strength === 0) params.strength = 65;
  return { id, on: true, params };
}

function buildMediaLayer(id, xOffset, effects) {
  return {
    kind: 'media',
    clip: { id, duration: 10_000_000 },
    width: 1920,
    height: 1080,
    x: xOffset,
    y: 0,
    scale: 1,
    sx: 1,
    sy: 1,
    skew: 0,
    rotation: 0,
    opacity: 1,
    blur: 0,
    blend: 'normal',
    flipH: false,
    flipV: false,
    fxTime: 2_500_000,
    fxDur: 10_000_000,
    effects,
  };
}

function buildWorkload() {
  const stackedEffects = STACKED_EFFECT_IDS.map(buildEffectInstance);
  const halfEffects = STACKED_EFFECT_IDS.slice(0, 8).map(buildEffectInstance);

  const clipA = buildMediaLayer('clip-a', 0, stackedEffects);
  const clipB = buildMediaLayer('clip-b', 0.05, halfEffects);
  const clipC = buildMediaLayer('clip-c', -0.05, halfEffects);
  const clipD = buildMediaLayer('clip-d', 0, []);

  const layers = [
    clipA,
    {
      kind: 'transition',
      id: OVERLAPPING_TRANSITION_IDS[0] || 'blur',
      progress: 0.42,
      from: clipB,
      to: clipC,
    },
    {
      kind: 'transition',
      id: OVERLAPPING_TRANSITION_IDS[1] || 'mix',
      progress: 0.65,
      from: clipC,
      to: clipD,
    },
    ...GLOBAL_EFFECT_IDS.map((id, idx) => ({
      kind: 'effect',
      effect: id,
      params: buildEffectInstance(id).params,
      local: 1_500_000 + idx * 250_000,
      duration: 5_000_000,
    })),
  ];
  return layers;
}

/* -------------------------------------------------------------------------- */
/* 4. Run Benchmark                                                           */
/* -------------------------------------------------------------------------- */

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
  return sorted[idx];
}

function run() {
  // Part A: Static Shader Tap Counts
  const effectTaps = {};
  for (const id of Object.keys(EFFECT_SHADERS)) {
    const full = effectShader(id);
    if (full) effectTaps[id] = measureShaderTaps(full, EFFECT_SHADERS[id]);
  }
  const transitionTaps = {};
  for (const id of Object.keys(TRANSITION_SHADERS)) {
    const full = transitionShader(id);
    if (full) transitionTaps[id] = measureShaderTaps(full, TRANSITION_SHADERS[id]);
  }

  const stackedTapSum = STACKED_EFFECT_IDS.reduce((s, id) => s + (effectTaps[id] || 0), 0);
  const transitionTapSum = OVERLAPPING_TRANSITION_IDS.reduce((s, id) => s + (transitionTaps[id] || 0), 0);
  const globalTapSum = GLOBAL_EFFECT_IDS.reduce((s, id) => s + (effectTaps[id] || 0), 0);

  const allFxVals = Object.values(effectTaps);
  const allTrVals = Object.values(transitionTaps);

  // Part B: Runtime Compositor Benchmark
  const stats = {
    buffersCreated: 0,
    programsCompiled: 0,
    programSwitches: 0,
    texturesCreated: 0,
    texturesDeleted: 0,
    textureBinds: 0,
    texStorageCalls: 0,
    texUploads: 0,
    fbosCreated: 0,
    fbosDeleted: 0,
    fboBinds: 0,
    uniformCalls: 0,
    drawCalls: 0,
  };

  const gl = createMockWebGL2(stats);
  const canvas = createMockCanvas(gl);
  const sources = {
    'clip-a': { key: 'clip-a', source: { width: 1920, height: 1080 }, width: 1920, height: 1080, version: 1, dynamic: false },
    'clip-b': { key: 'clip-b', source: { width: 1920, height: 1080 }, width: 1920, height: 1080, version: 1, dynamic: false },
    'clip-c': { key: 'clip-c', source: { width: 1920, height: 1080 }, width: 1920, height: 1080, version: 1, dynamic: false },
    'clip-d': { key: 'clip-d', source: { width: 1920, height: 1080 }, width: 1920, height: 1080, version: 1, dynamic: false },
  };

  const comp = new Compositor(canvas, {
    resolve: (layer) => sources[layer.clip?.id] || null,
  });
  comp.resize(1920, 1080, 1920, 1080);

  const layers = buildWorkload();
  const settings = { bg: '#000000' };

  // Warmup (compiles shaders, allocates pooled FBOs/textures)
  for (let i = 0; i < WARMUP; i++) {
    for (const l of layers) {
      if (l.kind === 'transition') l.progress = (i % 60) / 60;
    }
    comp.render(layers, { settings, time: i / 30 });
  }

  // Snapshot stats after warmup
  const warmupStats = { ...stats };
  if (typeof globalThis.gc === 'function') globalThis.gc();

  const heapBefore = process.memoryUsage().heapUsed;
  const v8Before = v8.getHeapStatistics().used_heap_size;
  const times = [];

  for (let i = 0; i < FRAMES; i++) {
    for (const l of layers) {
      if (l.kind === 'transition') l.progress = (i % 60) / 60;
    }
    const t0 = performance.now();
    comp.render(layers, { settings, time: (WARMUP + i) / 30 });
    const t1 = performance.now();
    times.push(t1 - t0);
  }

  const heapAfter = process.memoryUsage().heapUsed;
  const v8After = v8.getHeapStatistics().used_heap_size;

  const sorted = [...times].sort((a, b) => a - b);
  const meanMs = times.reduce((a, b) => a + b, 0) / times.length;

  const deltaStats = {};
  for (const k of Object.keys(stats)) {
    deltaStats[k] = (stats[k] - warmupStats[k]) / FRAMES;
  }

  const report = {
    config: {
      resolution: '1920x1080',
      stackedClipEffects: STACKED_EFFECT_IDS.length,
      overlappingTransitions: OVERLAPPING_TRANSITION_IDS.length,
      globalEffects: GLOBAL_EFFECT_IDS.length,
      warmupFrames: WARMUP,
      measuredFrames: FRAMES,
      gcExposed: typeof globalThis.gc === 'function',
    },
    shaderTaps: {
      totalEffectsCatalog: allFxVals.length,
      maxEffectTaps: Math.max(...allFxVals),
      meanEffectTaps: Number((allFxVals.reduce((a, b) => a + b, 0) / allFxVals.length).toFixed(2)),
      totalTransitionsCatalog: allTrVals.length,
      maxTransitionTaps: Math.max(...allTrVals),
      meanTransitionTaps: Number((allTrVals.reduce((a, b) => a + b, 0) / allTrVals.length).toFixed(2)),
      workloadStackedEffectsTaps: stackedTapSum,
      workloadTransitionsTaps: transitionTapSum,
      workloadGlobalEffectsTaps: globalTapSum,
      workloadTotalTapsPerFrame: stackedTapSum + transitionTapSum + globalTapSum + (8 * 2 * 4), // approx
      keyShaders: {
        'fx:blur': effectTaps.blur,
        'fx:glow': effectTaps.glow,
        'fx:bloom': effectTaps.bloom,
        'fx:bokeh': effectTaps.bokeh,
        'fx:tilt-shift': effectTaps['tilt-shift'],
        'fx:spin-blur': effectTaps['spin-blur'],
        'fx:zoom-blur': effectTaps['zoom-blur'],
        'fx:whip-blur': effectTaps['whip-blur'],
        'fx:lens-flare': effectTaps['lens-flare'],
        'fx:sun-rays': effectTaps['sun-rays'],
        'tr:blur': transitionTaps.blur,
        'tr:whip-pan': transitionTaps['whip-pan'],
        'tr:focus-pull': transitionTaps['focus-pull'],
        'tr:spin-smear': transitionTaps['spin-smear'],
      },
    },
    frameTimingMs: {
      mean: Number(meanMs.toFixed(4)),
      p50: Number(percentile(sorted, 0.5).toFixed(4)),
      p95: Number(percentile(sorted, 0.95).toFixed(4)),
      min: Number(sorted[0].toFixed(4)),
      max: Number(sorted[sorted.length - 1].toFixed(4)),
    },
    heapAllocations: {
      nodeHeapDeltaBytes: heapAfter - heapBefore,
      nodeHeapBytesPerFrame: Math.round((heapAfter - heapBefore) / FRAMES),
      v8UsedHeapDeltaBytes: v8After - v8Before,
      v8UsedHeapBytesPerFrame: Math.round((v8After - v8Before) / FRAMES),
    },
    webglPerFrame: deltaStats,
  };

  if (JSON_OUT) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log('=== Sibcut Effects & Transitions Benchmark ===');
  console.log(`Workload: ${STACKED_EFFECT_IDS.length} stacked clip effects + ${OVERLAPPING_TRANSITION_IDS.length} overlapping transitions + ${GLOBAL_EFFECT_IDS.length} global effects @ 1920x1080 (${FRAMES} frames, ${WARMUP} warmup, gc=${report.config.gcExposed})`);
  console.log('\n--- Shader Tap Counts ---');
  console.log(`Catalog Effects (${report.shaderTaps.totalEffectsCatalog}): max=${report.shaderTaps.maxEffectTaps}, mean=${report.shaderTaps.meanEffectTaps}`);
  console.log(`Catalog Transitions (${report.shaderTaps.totalTransitionsCatalog}): max=${report.shaderTaps.maxTransitionTaps}, mean=${report.shaderTaps.meanTransitionTaps}`);
  console.log(`Workload Stacked Effects (${STACKED_EFFECT_IDS.length}): ${stackedTapSum} taps`);
  console.log(`Workload Transitions (${OVERLAPPING_TRANSITION_IDS.length}): ${transitionTapSum} taps`);
  console.log(`Workload Global Effects (${GLOBAL_EFFECT_IDS.length}): ${globalTapSum} taps`);
  console.log('Key Shaders:', report.shaderTaps.keyShaders);
  console.log('\n--- CPU Frame Render Time (ms) ---');
  console.log(report.frameTimingMs);
  console.log('\n--- Per-Frame Heap & WebGL Allocations ---');
  console.log(report.heapAllocations);
  console.log('WebGL calls/allocs per frame:', deltaStats);
}

run();
