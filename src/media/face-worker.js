/**
 * Web Worker for off-main-thread MediaPipe FaceLandmarker (IMAGE mode).
 * Uses postMessage + transferable ImageBitmap / Uint8ClampedArray (no SharedArrayBuffer).
 * Tries GPU delegate first with automatic CPU fallback.
 */
import { FaceLandmarker } from '@mediapipe/tasks-vision';

const MAX_FACES = 3;
const FACE_POINTS = 478;

let landmarker = null;

async function createLandmarker({ wasmLoaderPath, wasmBinaryPath, modelAssetPath }) {
  const fileset = { wasmLoaderPath, wasmBinaryPath };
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
      baseOptions: { modelAssetPath, delegate: 'GPU' },
    });
  } catch {
    return await FaceLandmarker.createFromOptions(fileset, {
      ...opts,
      baseOptions: { modelAssetPath, delegate: 'CPU' },
    });
  }
}

self.onmessage = async (e) => {
  const msg = e.data;
  try {
    if (msg.type === 'init') {
      landmarker = await createLandmarker({
        wasmLoaderPath: msg.wasmLoaderPath,
        wasmBinaryPath: msg.wasmBinaryPath,
        modelAssetPath: msg.modelAssetPath,
      });
      self.postMessage({ id: msg.id, ok: true });
      return;
    }

    if (msg.type === 'detect') {
      if (!landmarker) throw new Error('FaceLandmarker not initialized');
      let res;
      if (msg.bitmap) {
        try {
          res = landmarker.detect(msg.bitmap);
        } finally {
          msg.bitmap.close?.();
        }
      } else {
        const img = new ImageData(new Uint8ClampedArray(msg.rgbaBuffer), msg.width, msg.height);
        res = landmarker.detect(img);
      }
      const buffers = (res.faceLandmarks || [])
        .filter((f) => f.length >= FACE_POINTS)
        .map((f) => {
          const out = new Float32Array(FACE_POINTS * 2);
          for (let i = 0; i < FACE_POINTS; i++) {
            out[i * 2] = f[i].x;
            out[i * 2 + 1] = f[i].y;
          }
          return out.buffer;
        });
      self.postMessage({ id: msg.id, ok: true, buffers }, buffers);
    }
  } catch (err) {
    self.postMessage({ id: msg.id, ok: false, error: err?.message || String(err) });
  }
};
