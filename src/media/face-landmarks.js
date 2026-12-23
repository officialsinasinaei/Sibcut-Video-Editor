/**
 * Face landmarks found on this device: a small open model (Apache-2.0,
 * MediaPipe face landmarker) on the MediaPipe Tasks runtime, both bundled
 * with the app and only fetched the first time a face tool is used.
 * detectFaces() / detectFacesRich() are synchronous once ready, so the
 * compositor can call them while drawing a frame.
 */
import loaderUrl from '@mediapipe/tasks-vision/vision_wasm_internal.js?url';
import wasmUrl from '@mediapipe/tasks-vision/vision_wasm_internal.wasm?url';
import modelUrl from './models/face-landmarker.task?url';
import { lazyModel } from './lazy-model.js';

/** Most faces looked for in one frame. */
export const MAX_FACES = 3;
/** Points per face (the face mesh plus both irises). */
export const FACE_POINTS = 478;

const BASE_OPTS = {
  runningMode: 'IMAGE',
  numFaces: MAX_FACES,
  minFaceDetectionConfidence: 0.3,
  minFacePresenceConfidence: 0.3,
  outputFaceBlendshapes: true,
  outputFacialTransformationMatrixes: true,
};

async function createLandmarker(FaceLandmarker, delegate) {
  return FaceLandmarker.createFromOptions(
    { wasmLoaderPath: loaderUrl, wasmBinaryPath: wasmUrl },
    { baseOptions: { modelAssetPath: modelUrl, delegate }, ...BASE_OPTS },
  );
}

const model = lazyModel(async () => {
  const { FaceLandmarker } = await import('@mediapipe/tasks-vision');
  try {
    // Prefer CPU first: Electron ANGLE WebGL2 GPU delegate silently returns empty landmarks on some Windows drivers.
    return await createLandmarker(FaceLandmarker, 'CPU');
  } catch {
    return createLandmarker(FaceLandmarker, 'GPU');
  }
}, 'Face detection could not start in this browser.');

export const faceModelReady = (opts) => model.ready(opts);
export const faceModelState = () => model.state();
export const faceModelError = () => model.error();
export const onFaceModelChange = (fn) => model.onChange(fn);

function extractPose(matrix) {
  const d = matrix?.data;
  if (!d || d.length < 16) return null;
  // Column-major 4x4 rotation block (upper-left 3x3).
  const r00 = d[0], r10 = d[1], r20 = d[2];
  const r21 = d[6], r22 = d[10];
  const sy = Math.hypot(r00, r10);
  if (sy < 1e-5) {
    return { pitch: Math.atan2(-r20, sy), yaw: 0, roll: Math.atan2(-d[4], d[5]) };
  }
  return {
    pitch: Math.atan2(r21, r22),
    yaw: Math.atan2(-r20, sy),
    roll: Math.atan2(r10, r00),
  };
}

function extractBlendshapes(bs) {
  const cats = bs?.categories;
  if (!cats?.length) return null;
  let blinkLeft = 0;
  let blinkRight = 0;
  let jawOpen = 0;
  for (let i = 0; i < cats.length; i++) {
    const c = cats[i];
    if (c.categoryName === 'eyeBlinkLeft') blinkLeft = c.score;
    else if (c.categoryName === 'eyeBlinkRight') blinkRight = c.score;
    else if (c.categoryName === 'jawOpen') jawOpen = c.score;
  }
  // Viewer-left eye ("A") is subject's right; viewer-right ("B") is subject's left.
  return { blinkA: blinkRight, blinkB: blinkLeft, jawOpen };
}

/**
 * Rich detection result per face: { pts, meta } where pts is a Float32Array
 * of FACE_POINTS x, y pairs in 0..1 (y down) and meta carries optional blink,
 * jawOpen and 3D head pose angles (radians), or null while not ready.
 */
export function detectFacesRich(image) {
  const m = model.instance;
  if (!m) return null;
  const res = m.detect(image);
  const rawFaces = res.faceLandmarks || [];
  const rawBs = res.faceBlendshapes || [];
  const rawMat = res.facialTransformationMatrixes || [];
  const out = [];
  for (let idx = 0; idx < rawFaces.length; idx++) {
    const f = rawFaces[idx];
    if (!f || f.length < FACE_POINTS) continue;
    const pts = new Float32Array(FACE_POINTS * 2);
    for (let i = 0; i < FACE_POINTS; i++) {
      pts[i * 2] = f[i].x;
      pts[i * 2 + 1] = f[i].y;
    }
    const bs = extractBlendshapes(rawBs[idx]);
    const pose = extractPose(rawMat[idx]);
    const meta = bs || pose ? { ...(bs || {}), ...(pose || {}) } : null;
    out.push({ pts, meta });
  }
  return out;
}

/**
 * Faces in an upright image: one Float32Array per face of FACE_POINTS x, y
 * pairs in 0..1 of the image (y down), or null while the model is not ready.
 */
export function detectFaces(image) {
  const rich = detectFacesRich(image);
  return rich ? rich.map((r) => r.pts) : null;
}
