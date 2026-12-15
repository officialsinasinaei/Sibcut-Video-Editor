/**
 * Studio-grade video matting powered by Robust Video Matting (RVM, MobileNetV3,
 * Apache-2.0). Runs on native `onnxruntime-node` in the Electron Desktop Shell
 * with an `onnxruntime-web` WASM fallback for browser mode.
 * Carries 4 recurrent temporal hidden states (r1..r4) per clip and outputs a
 * continuous high-resolution alpha matte (up to 1080p) with adaptive
 * downsample_ratio.
 */
import wasmUrl from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url';
import modelUrl from './models/ppmattingv2-human.onnx?url';
import { lazyModel } from './lazy-model.js';

/** Fixed model input resolution for PP-MattingV2 (512x512). */
export const SEG_SIZE = 512;

let ortModule = null;
let activeProvider = null;
let memoryInfo = { totalMemMB: 0, freeMemMB: 0 };
let runQueue = Promise.resolve();
let nextSessionId = 1;

const desktopCutout = () => (typeof window !== 'undefined' ? window.sibcutDesktop?.cutout || null : null);

function disposeTensors(list) {
  if (!list) return;
  for (const tensor of list) tensor?.dispose?.();
}

async function getOrt() {
  if (!ortModule) {
    ortModule = await import('onnxruntime-web');
    ortModule.env.wasm.wasmPaths = { wasm: wasmUrl };
    ortModule.env.wasm.numThreads = 1;
  }
  return ortModule;
}

const model = lazyModel(async () => {
  const dc = desktopCutout();
  if (dc) {
    const info = await dc.ready();
    activeProvider = info?.provider || 'ort-node-cpu';
    if (info?.totalMemMB || info?.freeMemMB) {
      memoryInfo = { totalMemMB: info.totalMemMB || 0, freeMemMB: info.freeMemMB || 0 };
    }
    return { desktop: dc };
  }
  const ort = await getOrt();
  const session = await ort.InferenceSession.create(modelUrl, {
    executionProviders: ['wasm'],
  });
  activeProvider = 'wasm';
  return { session, ort };
}, 'Cutout could not start on this device.');

/** Subscribe to the model becoming ready (or failing); returns an unsubscribe. */
export const onSegmenterChange = (fn) => model.onChange(fn);
export const segmenterState = () => model.state();
export const segmenterError = () => model.error();
export const executionProvider = () => activeProvider;
export const hostMemoryInfo = () => ({ ...memoryInfo });
/** Trigger idle DirectML session warmup on desktop without blocking UI startup. */
export function warmSegmenter() {
  const dc = desktopCutout();
  if (dc?.warm) return dc.warm().catch(() => false);
  return Promise.resolve(false);
}
/** Load the model (once). Resolves to true when segmentFrame() can be used. */
export const ready = (opts) => model.ready(opts);

/** Compute PP-MattingV2 fixed 512x512 input dimensions. */
export function computeMatteDims() {
  return { width: SEG_SIZE, height: SEG_SIZE, downsampleRatio: 1.0 };
}

const NORM_LUT = new Float32Array(256);
for (let i = 0; i < 256; i++) NORM_LUT[i] = (i / 255 - 0.5) * 2;

/** Convert RGBA Uint8ClampedArray (H x W x 4) to normalized NCHW Float32Array [1, 3, H, W] in [-1, 1]. */
export function rgbaToNchw(rgba, w, h, out = null) {
  const plane = w * h;
  const dst = out && out.length === plane * 3 ? out : new Float32Array(plane * 3);
  const gOff = plane;
  const bOff = plane * 2;
  for (let i = 0, p = 0; i < plane; i++, p += 4) {
    dst[i] = NORM_LUT[rgba[p]];
    dst[gOff + i] = NORM_LUT[rgba[p + 1]];
    dst[bOff + i] = NORM_LUT[rgba[p + 2]];
  }
  return dst;
}

/** Per-clip session handle for cutout inference cleanup. */
export function createMatteSession() {
  const id = `rvm-${nextSessionId++}`;
  return {
    id,
    nchw: null,
    pendingReset: true,
    generation: 0,
    disposed: false,
    reset() {
      this.pendingReset = true;
      this.generation++;
    },
    dispose() {
      if (this.disposed) return;
      this.disposed = true;
      this.generation++;
      this.nchw = null;
      const dc = desktopCutout();
      if (dc?.reset) void dc.reset(this.id).catch(() => {});
    },
  };
}

/**
 * Run PP-MattingV2 on an upright RGBA frame buffer and return a continuous [0, 1] alpha
 * matte `{ data: Float32Array, width, height, inferenceMs }`, or null if not ready.
 */
export function segmentFrame(
  rgba,
  width,
  height,
  clipState,
  { downsampleRatio = 0.25, flipY = true, priority = 'normal', seq = 0 } = {},
) {
  const inst = model.instance;
  if (!inst || clipState?.disposed) return Promise.resolve(null);
  if (inst.desktop) {
    const reset = Boolean(clipState?.pendingReset);
    const bytes = new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength);
    return inst.desktop.run({
      sessionId: clipState?.id || 'default',
      rgba: bytes,
      width,
      height,
      downsampleRatio,
      reset,
      flipY,
      priority,
      seq,
    }).then((res) => {
      if (clipState && reset && !clipState.disposed) clipState.pendingReset = false;
      if (!res || res.canceled) return null;
      return res;
    });
  }
  const { session, ort } = inst;
  const run = async () => {
    if (clipState?.disposed) return null;
    const t0 = performance.now();
    const nchw = rgbaToNchw(rgba, width, height, clipState?.nchw);
    if (clipState) clipState.nchw = nchw;
    const srcTensor = new ort.Tensor('float32', nchw, [1, 3, height, width]);
    let out = null;
    try {
      out = await session.run({ [session.inputNames[0]]: srcTensor });
      const phaData = new Float32Array(out[session.outputNames[0]].data);
      if (clipState && !clipState.disposed) clipState.pendingReset = false;
      return {
        data: phaData,
        width,
        height,
        inferenceMs: performance.now() - t0,
      };
    } finally {
      srcTensor.dispose?.();
      for (const t of Object.values(out || {})) t?.dispose?.();
    }
  };
  const next = runQueue.then(run, run);
  runQueue = next.catch(() => {});
  return next;
}
