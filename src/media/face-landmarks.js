/**
 * Face landmarks found on this device: MediaPipe FaceLandmarker in IMAGE mode
 * (scrub-safe, multi-clip safe), running in a standard Web Worker using
 * postMessage + transferable ImageBitmap / Uint8ClampedArray (zero
 * SharedArrayBuffer / COOP-COEP dependency), with automatic main-thread
 * fallback if workers are unavailable. Tries GPU delegate with automatic CPU
 * fallback.
 */
import loaderUrl from '@mediapipe/tasks-vision/vision_wasm_internal.js?url';
import wasmUrl from '@mediapipe/tasks-vision/vision_wasm_internal.wasm?url';
import modelUrl from './models/face-landmarker.task?url';
import { lazyModel } from './lazy-model.js';

/** Most faces looked for in one frame. */
export const MAX_FACES = 3;
/** Points per face (the face mesh plus both irises). */
export const FACE_POINTS = 478;

const resolveUrl = (u) =>
  typeof location !== 'undefined' && location.href ? new URL(u, location.href).href : u;

const makeCanvas = (w, h) =>
  typeof OffscreenCanvas === 'function'
    ? new OffscreenCanvas(w, h)
    : Object.assign(document.createElement('canvas'), { width: w, height: h });

let helperCanvas = null;
let helperCtx = null;
function getHelper(w, h) {
  if (!helperCanvas || helperCanvas.width !== w || helperCanvas.height !== h) {
    helperCanvas = makeCanvas(w, h);
    helperCtx = helperCanvas.getContext('2d', { willReadFrequently: true });
  }
  return helperCtx;
}

let workerInstance = null;
let workerMsgId = 1;
const workerPending = new Map();

function callWorker(payload, transfer = []) {
  return new Promise((resolve, reject) => {
    const id = workerMsgId++;
    workerPending.set(id, { resolve, reject });
    workerInstance.postMessage({ ...payload, id }, transfer);
  });
}

async function createDirectLandmarker(absLoader, absWasm, absModel) {
  const { FaceLandmarker } = await import('@mediapipe/tasks-vision');
  const fileset = { wasmLoaderPath: absLoader, wasmBinaryPath: absWasm };
  const opts = {
    runningMode: 'IMAGE',
    numFaces: MAX_FACES,
    minFaceDetectionConfidence: 0.5,
    minFacePresenceConfidence: 0.5,
    outputFaceBlendshapes: false,
    outputFacialTransformationMatrixes: false,
  };
  try {
    return await FaceLandmarker.createFromOptions(fileset, {
      ...opts,
      baseOptions: { modelAssetPath: absModel, delegate: 'GPU' },
    });
  } catch {
    return await FaceLandmarker.createFromOptions(fileset, {
      ...opts,
      baseOptions: { modelAssetPath: absModel, delegate: 'CPU' },
    });
  }
}

const model = lazyModel(async () => {
  const absLoader = resolveUrl(loaderUrl);
  const absWasm = resolveUrl(wasmUrl);
  const absModel = resolveUrl(modelUrl);

  if (typeof Worker === 'function') {
    try {
      const w = new Worker(new URL('./face-worker.js', import.meta.url), { type: 'module' });
      w.onmessage = (e) => {
        const msg = e.data;
        const p = workerPending.get(msg.id);
        if (!p) return;
        workerPending.delete(msg.id);
        if (msg.ok) p.resolve(msg);
        else p.reject(new Error(msg.error || 'Face worker error'));
      };
      w.onerror = (err) => {
        for (const [, p] of workerPending) p.reject(err);
        workerPending.clear();
      };
      workerInstance = w;
      await callWorker({
        type: 'init',
        wasmLoaderPath: absLoader,
        wasmBinaryPath: absWasm,
        modelAssetPath: absModel,
      });
      return { mode: 'worker' };
    } catch {
      workerInstance?.terminate?.();
      workerInstance = null;
    }
  }

  const landmarker = await createDirectLandmarker(absLoader, absWasm, absModel);
  return { mode: 'direct', landmarker };
}, 'Face detection could not start in this browser.');

export const faceModelReady = (opts) => model.ready(opts);
export const faceModelState = () => model.state();
export const faceModelError = () => model.error();
export const onFaceModelChange = (fn) => model.onChange(fn);

function extractLandmarks(res) {
  return (res.faceLandmarks || [])
    .filter((f) => f.length >= FACE_POINTS)
    .map((f) => {
      const out = new Float32Array(FACE_POINTS * 2);
      for (let i = 0; i < FACE_POINTS; i++) {
        out[i * 2] = f[i].x;
        out[i * 2 + 1] = f[i].y;
      }
      return out;
    });
}

/**
 * Faces in an upright image: resolves to one Float32Array per face of
 * FACE_POINTS x, y pairs in 0..1 of the image (y down), or null while the
 * model is not ready. Runs off-thread in a Web Worker when available.
 */
export async function detectFaces(image) {
  const inst = model.instance;
  if (!inst) return null;

  if (inst.mode === 'worker' && workerInstance) {
    if (typeof ImageBitmap !== 'undefined' && image instanceof ImageBitmap) {
      const res = await callWorker({ type: 'detect', bitmap: image }, [image]);
      return res.buffers.map((b) => new Float32Array(b));
    }
    if (typeof createImageBitmap === 'function' && !(typeof ImageData !== 'undefined' && image instanceof ImageData)) {
      try {
        const bitmap = await createImageBitmap(image);
        const res = await callWorker({ type: 'detect', bitmap }, [bitmap]);
        return res.buffers.map((b) => new Float32Array(b));
      } catch {
        // Fall through to ImageData transfer.
      }
    }
    let w = image.width || image.videoWidth || image.naturalWidth || 1;
    let h = image.height || image.videoHeight || image.naturalHeight || 1;
    let px;
    if (typeof ImageData !== 'undefined' && image instanceof ImageData) {
      w = image.width;
      h = image.height;
      px = new Uint8ClampedArray(image.data);
    } else if (
      (typeof HTMLCanvasElement !== 'undefined' && image instanceof HTMLCanvasElement) ||
      (typeof OffscreenCanvas !== 'undefined' && image instanceof OffscreenCanvas)
    ) {
      px = new Uint8ClampedArray(image.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h).data);
    } else {
      const g = getHelper(w, h);
      g.clearRect(0, 0, w, h);
      g.drawImage(image, 0, 0, w, h);
      px = new Uint8ClampedArray(g.getImageData(0, 0, w, h).data);
    }
    const res = await callWorker(
      { type: 'detect', width: w, height: h, rgbaBuffer: px.buffer },
      [px.buffer]
    );
    return res.buffers.map((b) => new Float32Array(b));
  }

  return extractLandmarks(inst.landmarker.detect(image));
}
