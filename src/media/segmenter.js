/**
 * On-device foreground person matting powered by RobustVideoMatting ResNet50 FP32
 * (`rvm_resnet50_fp32.onnx`, GPL-3.0, recurrent `r1..r4`). Runs on native
 * `onnxruntime-node` (DirectML GPU with CPU SIMD fallback) via
 * `electron/cutout-ipc.cjs` in the Electron Desktop Shell.
 */
import { lazyModel } from './lazy-model.js';

/** Maximum long-side resolution sent to RVM ResNet50 FP32 (native aspect ratio). */
export const SEG_SIZE = 720;

/** Default downsample ratio for ~720p RVM inference. */
export const DEFAULT_DOWNSAMPLE_RATIO = 0.4;

let activeProvider = null;
let memoryInfo = { totalMemMB: 0, freeMemMB: 0 };
let nextSessionId = 1;

const desktopCutout = () => (typeof window !== 'undefined' ? window.sibcutDesktop?.cutout || null : null);

const model = lazyModel(async () => {
  const dc = desktopCutout();
  if (!dc) throw new Error('Cutout requires the Sibcut Desktop app.');
  const info = await dc.ready();
  activeProvider = info?.provider || 'ort-node-cpu';
  if (info?.totalMemMB || info?.freeMemMB) {
    memoryInfo = { totalMemMB: info.totalMemMB || 0, freeMemMB: info.freeMemMB || 0 };
  }
  return { desktop: dc };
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

/**
 * Compute native-aspect-ratio even input dimensions for RVM ResNet50 FP32,
 * capped at `maxLongSide` (default 720p).
 */
export function computeMatteDims(srcW = 640, srcH = 360, maxLongSide = SEG_SIZE) {
  const sw = Math.max(2, Number.isFinite(+srcW) && +srcW > 0 ? +srcW : 640);
  const sh = Math.max(2, Number.isFinite(+srcH) && +srcH > 0 ? +srcH : 360);
  const cap = Math.max(2, Number.isFinite(+maxLongSide) && +maxLongSide > 0 ? +maxLongSide : SEG_SIZE);
  const longSide = Math.max(sw, sh);
  const scale = longSide > cap ? cap / longSide : 1;
  const width = Math.max(2, Math.round((sw * scale) / 2) * 2);
  const height = Math.max(2, Math.round((sh * scale) / 2) * 2);
  return { width, height, downsampleRatio: DEFAULT_DOWNSAMPLE_RATIO };
}

/** Per-clip session handle for cutout inference cleanup and recurrent state resets. */
export function createMatteSession() {
  const id = `cutout-${nextSessionId++}`;
  return {
    id,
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
      const dc = desktopCutout();
      if (dc?.reset) void dc.reset(this.id).catch(() => {});
    },
  };
}

/**
 * Run RVM ResNet50 FP32 on a native-aspect upright RGBA frame buffer and return
 * a continuous alpha matte `{ bytes: Uint8Array, width, height, inferenceMs }`,
 * or null if not ready.
 */
export function segmentFrame(
  rgba,
  width,
  height,
  clipState,
  { downsampleRatio = DEFAULT_DOWNSAMPLE_RATIO, frameIdx = null, reset = undefined, flipY = true, priority = 'normal', seq = 0 } = {},
) {
  const inst = model.instance;
  if (!inst || clipState?.disposed) return Promise.resolve(null);
  const shouldReset = reset !== undefined ? Boolean(reset) : Boolean(clipState?.pendingReset);
  const bytes = new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength);
  return inst.desktop.run({
    sessionId: clipState?.id || 'default',
    rgba: bytes,
    width,
    height,
    downsampleRatio,
    frameIdx: Number.isInteger(frameIdx) ? frameIdx : null,
    reset: shouldReset,
    flipY,
    priority,
    seq,
  }).then((res) => {
    if (clipState && shouldReset && !clipState.disposed) clipState.pendingReset = false;
    if (!res || res.canceled) return null;
    return res;
  });
}
