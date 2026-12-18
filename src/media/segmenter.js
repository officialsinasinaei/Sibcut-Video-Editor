/**
 * On-device foreground person matting powered by PP-MattingV2 (512x512,
 * Apache-2.0). Runs on native `onnxruntime-node` (DirectML GPU with CPU SIMD
 * fallback) via `electron/cutout-ipc.cjs` in the Electron Desktop Shell.
 */
import { lazyModel } from './lazy-model.js';

/** Fixed model input resolution for PP-MattingV2 (512x512). */
export const SEG_SIZE = 512;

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

/** Compute PP-MattingV2 fixed 512x512 input dimensions. */
export function computeMatteDims() {
  return { width: SEG_SIZE, height: SEG_SIZE, downsampleRatio: 1.0 };
}

/** Per-clip session handle for cutout inference cleanup. */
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
 * Run PP-MattingV2 on an upright RGBA frame buffer and return a continuous alpha
 * matte `{ bytes: Uint8Array, width, height, inferenceMs }`, or null if not ready.
 */
export function segmentFrame(
  rgba,
  width,
  height,
  clipState,
  { downsampleRatio = 1.0, flipY = true, priority = 'normal', seq = 0 } = {},
) {
  const inst = model.instance;
  if (!inst || clipState?.disposed) return Promise.resolve(null);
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
