import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  registerFaceParseIpc,
  resolveModelPath,
  resolveYunetModelPath,
  validateDetectPayload,
  validateRunPayload,
  clampOutputSize,
  computeOutputDims,
  rgbaToModelNchw,
  rgbaToYunetLetterboxBgr,
  decodeYunetOutputs,
  computeSquareFaceRoi,
  packSoftMasks,
  computeStats,
  MODEL_INPUT_SIZE,
  YUNET_INPUT_SIZE,
  NUM_CLASSES,
  MAX_PENDING_QUEUE,
} from '../electron/face-parse-ipc.cjs';
import { getDesktopFaceParse } from '../src/desktop/bridge.js';
import {
  FACE_PARSE_MODEL,
  YUNET_MODEL,
  FACE_PARSE_MODELS,
  fetchFaceParseModel,
  sha256Buffer,
} from '../tools/fetch-face-parse-model.mjs';

function createFakeIpc() {
  const handlers = new Map();
  return {
    handlers,
    handle(channel, fn) {
      handlers.set(channel, fn);
    },
    invoke(channel, event = {}, ...args) {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`Missing handler for ${channel}`);
      return fn(event, ...args);
    },
  };
}

function createFakeSender(id) {
  const emitter = new EventEmitter();
  let destroyed = false;
  return Object.assign(emitter, {
    id,
    isDestroyed: () => destroyed,
    destroy() {
      destroyed = true;
      emitter.emit('destroyed');
    },
  });
}

function makeLogits({ w = MODEL_INPUT_SIZE, h = MODEL_INPUT_SIZE, fill = -10, setPixel } = {}) {
  const plane = w * h;
  const out = new Float32Array(NUM_CLASSES * plane);
  out.fill(fill);
  for (let i = 0; i < plane; i++) out[i] = 0; // class 0 background
  if (setPixel) {
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        setPixel(out, x, y, y * w + x, plane);
      }
    }
  }
  return out;
}

function makeFakeOrt({ createImpl, runImpl } = {}) {
  class FakeTensor {
    constructor(type, data, dims) {
      this.type = type;
      this.data = data;
      this.dims = dims;
      this.disposed = false;
    }
    dispose() {
      this.disposed = true;
    }
  }
  const defaultRun = async () => ({
    output: { data: makeLogits(), dispose: vi.fn() },
  });
  return {
    Tensor: FakeTensor,
    InferenceSession: {
      create: vi.fn(createImpl || (async () => ({
        inputNames: ['input'],
        outputNames: ['output', 'upsample_bilinear2d_1', 'upsample_bilinear2d_2'],
        run: vi.fn(runImpl || defaultRun),
        release: vi.fn(async () => {}),
      }))),
    },
  };
}

function makeTempModelFile({ withYunet = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sibcut-fp-test-'));
  const file = path.join(dir, 'resnet18_v2.onnx');
  fs.writeFileSync(file, 'fake-onnx');
  let yunetFile = null;
  if (withYunet) {
    yunetFile = path.join(dir, 'face_detection_yunet_2023mar.onnx');
    fs.writeFileSync(yunetFile, 'fake-yunet');
  }
  return { dir, file, yunetFile };
}

function makeYunetOutputs(detections = []) {
  const outputs = {};
  for (const stride of [8, 16, 32]) {
    const grid = Math.floor(YUNET_INPUT_SIZE / stride);
    const n = grid * grid;
    outputs[`cls_${stride}`] = { data: new Float32Array(n), dispose: vi.fn() };
    outputs[`obj_${stride}`] = { data: new Float32Array(n), dispose: vi.fn() };
    outputs[`bbox_${stride}`] = { data: new Float32Array(n * 4), dispose: vi.fn() };
    outputs[`kps_${stride}`] = { data: new Float32Array(n * 10), dispose: vi.fn() };
  }
  for (const det of detections) {
    const stride = det.stride ?? 16;
    const grid = Math.floor(YUNET_INPUT_SIZE / stride);
    const { cx, cy, w, h, cls = 0.9, obj = 0.95, upsideDown = false } = det;
    const c = Math.max(0, Math.min(grid - 1, Math.floor(cx / stride)));
    const r = Math.max(0, Math.min(grid - 1, Math.floor(cy / stride)));
    const idx = r * grid + c;
    outputs[`cls_${stride}`].data[idx] = cls;
    outputs[`obj_${stride}`].data[idx] = obj;
    outputs[`bbox_${stride}`].data[idx * 4 + 0] = cx / stride - c;
    outputs[`bbox_${stride}`].data[idx * 4 + 1] = cy / stride - r;
    outputs[`bbox_${stride}`].data[idx * 4 + 2] = Math.log(w / stride);
    outputs[`bbox_${stride}`].data[idx * 4 + 3] = Math.log(h / stride);
    const eyeY = upsideDown ? cy + h * 0.2 : cy - h * 0.2;
    const mouthY = upsideDown ? cy - h * 0.2 : cy + h * 0.2;
    const pts = [
      [cx - w * 0.18, eyeY],
      [cx + w * 0.18, eyeY],
      [cx, cy],
      [cx - w * 0.15, mouthY],
      [cx + w * 0.15, mouthY],
    ];
    for (let k = 0; k < 5; k++) {
      outputs[`kps_${stride}`].data[idx * 10 + k * 2] = pts[k][0] / stride - c;
      outputs[`kps_${stride}`].data[idx * 10 + k * 2 + 1] = pts[k][1] / stride - r;
    }
  }
  return outputs;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('electron/face-parse-ipc.cjs', () => {
  const prevEnvModel = process.env.SIBCUT_FACE_PARSE_MODEL_PATH;
  const prevEnvYunet = process.env.SIBCUT_YUNET_MODEL_PATH;
  const prevEnvEp = process.env.SIBCUT_ORT_EP;
  const prevEnvFpEp = process.env.SIBCUT_FACE_PARSE_EP;
  const tempDirs = [];

  function trackTemp(dir) {
    tempDirs.push(dir);
    return dir;
  }

  beforeEach(() => {
    delete process.env.SIBCUT_FACE_PARSE_MODEL_PATH;
    delete process.env.SIBCUT_YUNET_MODEL_PATH;
    delete process.env.SIBCUT_ORT_EP;
    delete process.env.SIBCUT_FACE_PARSE_EP;
  });

  afterEach(() => {
    if (prevEnvModel === undefined) delete process.env.SIBCUT_FACE_PARSE_MODEL_PATH;
    else process.env.SIBCUT_FACE_PARSE_MODEL_PATH = prevEnvModel;
    if (prevEnvYunet === undefined) delete process.env.SIBCUT_YUNET_MODEL_PATH;
    else process.env.SIBCUT_YUNET_MODEL_PATH = prevEnvYunet;
    if (prevEnvEp === undefined) delete process.env.SIBCUT_ORT_EP;
    else process.env.SIBCUT_ORT_EP = prevEnvEp;
    if (prevEnvFpEp === undefined) delete process.env.SIBCUT_FACE_PARSE_EP;
    else process.env.SIBCUT_FACE_PARSE_EP = prevEnvFpEp;
    while (tempDirs.length) {
      fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
    vi.restoreAllMocks();
  });

  it('resolves model path from SIBCUT_FACE_PARSE_MODEL_PATH when it exists', () => {
    const { dir, file, yunetFile } = makeTempModelFile({ withYunet: true });
    trackTemp(dir);
    process.env.SIBCUT_FACE_PARSE_MODEL_PATH = file;
    expect(resolveModelPath()).toBe(path.resolve(file));
    expect(resolveYunetModelPath(file)).toBe(path.resolve(yunetFile));

    process.env.SIBCUT_YUNET_MODEL_PATH = yunetFile;
    expect(resolveYunetModelPath()).toBe(path.resolve(yunetFile));
  });

  it('reports unavailable when model file is missing', async () => {
    const ipc = createFakeIpc();
    const app = new EventEmitter();
    const ort = makeFakeOrt();
    registerFaceParseIpc({
      ipcMain: ipc,
      app,
      ort,
      modelPath: path.join(os.tmpdir(), 'definitely-missing-bisenet-model.onnx'),
      logger: { info: vi.fn(), warn: vi.fn() },
    });

    const info = await ipc.invoke('sibcut:face-parse-info', {});
    expect(info).toEqual({ available: false, backend: 'unavailable', modelPath: null });
    expect(ort.InferenceSession.create).not.toHaveBeenCalled();

    const rgba = new Uint8Array(512 * 512 * 4);
    await expect(ipc.invoke('sibcut:face-parse-run', {}, { rgba, width: 512, height: 512 }))
      .rejects.toThrow(/unavailable/i);
  });

  it('validates input payload dimensions, exact byteLength, and clamps size to 256..512', () => {
    const rgba512 = new Uint8Array(512 * 512 * 4);
    expect(() => validateRunPayload(null)).toThrow();
    expect(() => validateRunPayload({ rgba: rgba512, width: 0, height: 512 })).toThrow();
    expect(() => validateRunPayload({ rgba: rgba512, width: 512.5, height: 512 })).toThrow();
    expect(() => validateRunPayload({ rgba: new Uint8Array(100), width: 512, height: 512 })).toThrow(/byte|size/i);
    expect(() => validateRunPayload({ rgba: new Uint8Array(512 * 512 * 4 + 4), width: 512, height: 512 })).toThrow(/expected/i);

    expect(clampOutputSize(undefined)).toBe(512);
    expect(clampOutputSize(128)).toBe(256);
    expect(clampOutputSize(999)).toBe(512);
    expect(clampOutputSize(384.4)).toBe(384);
    expect(() => clampOutputSize(NaN)).toThrow();

    expect(computeOutputDims(512, 512, 512)).toEqual({ width: 512, height: 512 });
    expect(computeOutputDims(640, 360, 512)).toEqual({ width: 512, height: 288 });
    expect(computeOutputDims(256, 256, 128)).toEqual({ width: 256, height: 256 });

    // Supports Uint8Array view with non-zero byteOffset
    const backing = new Uint8Array(4 + 2 * 2 * 4);
    const view = backing.subarray(4, 4 + 16);
    const parsed = validateRunPayload({ rgba: view, width: 2, height: 2, size: 256 });
    expect(parsed.bytes.byteLength).toBe(16);
    expect(parsed.outW).toBe(256);
    expect(parsed.outH).toBe(256);
  });

  it('normalizes RGB with ImageNet mean/std for direct and resized inputs', () => {
    const plane = 2 * 2;
    const rgba = new Uint8Array([
      255, 0, 128, 255,
      0, 255, 0, 255,
      128, 128, 128, 255,
      0, 0, 255, 255,
    ]);
    const direct = rgbaToModelNchw(rgba, 2, 2, null, 2);
    expect(direct[0]).toBeCloseTo((1 - 0.485) / 0.229, 4);
    expect(direct[plane]).toBeCloseTo((0 - 0.456) / 0.224, 4);
    expect(direct[plane * 2 + 3]).toBeCloseTo((1 - 0.406) / 0.225, 4);

    const resized = rgbaToModelNchw(rgba, 2, 2, null, 4);
    expect(resized.length).toBe(3 * 4 * 4);
    expect(resized[0]).toBeCloseTo((1 - 0.485) / 0.229, 4);
  });

  it('packs numerically stable soft softmax probabilities across all 19 classes', () => {
    // 2x1 test image
    const plane = 2;
    const logits = new Float32Array(NUM_CLASSES * plane).fill(-1000);
    // Pixel 0: large logits (+1000) testing stability: skin(1)=1000, nose(10)=1000 => ~0.5 + 0.5 = 1.0
    logits[1 * plane + 0] = 1000;
    logits[10 * plane + 0] = 1000;
    // Pixel 1: equal logits for lips(12), mouth(11), brows(2), eyes(4), neck(14), hair(17) => 1/6 each
    const active = [2, 4, 11, 12, 14, 17];
    for (const c of active) logits[c * plane + 1] = 10;

    const { masks, features } = packSoftMasks(logits, 2, 1);

    // Pixel 0: R=skin+nose=255, G=0, B=0, A=0; faceUnion=255
    expect(masks[0]).toBe(255);
    expect(masks[1]).toBe(0);
    expect(masks[2]).toBe(0);
    expect(masks[3]).toBe(0);
    expect(features[0]).toBe(0);
    expect(features[1]).toBe(0);
    expect(features[2]).toBe(0);
    expect(features[3]).toBe(255);

    // Pixel 1: each active class ~ 1/6 (43/255); hair (1/6 < 0.35) is suppressed to 0 to kill haze bleed.
    const sixth = Math.round((1 / 6) * 255);
    expect(Math.abs(masks[4] - 0)).toBeLessThanOrEqual(1); // skin
    expect(Math.abs(masks[5] - sixth)).toBeLessThanOrEqual(1); // lips
    expect(Math.abs(masks[6] - sixth)).toBeLessThanOrEqual(1); // mouth
    expect(masks[7]).toBe(0); // hair below 0.35 threshold suppressed
    expect(Math.abs(features[4] - sixth)).toBeLessThanOrEqual(1); // brows
    expect(Math.abs(features[5] - sixth)).toBeLessThanOrEqual(1); // eyes
    expect(Math.abs(features[6] - sixth)).toBeLessThanOrEqual(1); // neck
    // faceUnion = brows + eyes + mouth + lips = 4/6
    expect(Math.abs(features[7] - Math.round((4 / 6) * 255))).toBeLessThanOrEqual(1);
  });

  it('suppresses hair haze below 0.35, ramps 0.35..0.65, and suppresses hat/hijab overlap', () => {
    const plane = 4;
    const logits = new Float32Array(NUM_CLASSES * plane).fill(-1000);
    // Pixel 0: pure hair (p ~ 1.0) -> 255
    logits[17 * plane + 0] = 10;
    // Pixel 1: hair = 0.5, hat = 0.5 -> rawHair = 0.5 * (1 - 0.5*1.15) = 0.2125 < 0.35 -> 0
    logits[17 * plane + 1] = 10;
    logits[18 * plane + 1] = 10;
    // Pixel 2: hair = 0.5, background = 0.5 -> rawHair = 0.5 -> smooth ramp midpoint (~0.25 -> ~64)
    logits[17 * plane + 2] = 10;
    logits[0 * plane + 2] = 10;
    // Pixel 3: hair = 0.85, hat = 0.15 -> rawHair = 0.85 * (1 - 0.15*1.15) = 0.703 >= 0.65 -> preserved
    logits[17 * plane + 3] = Math.log(0.85);
    logits[18 * plane + 3] = Math.log(0.15);

    const { masks } = packSoftMasks(logits, 4, 1);
    expect(masks[0 * 4 + 3]).toBe(255);
    expect(masks[1 * 4 + 3]).toBe(0);
    expect(masks[2 * 4 + 3]).toBeGreaterThan(50);
    expect(masks[2 * 4 + 3]).toBeLessThan(80);
    expect(masks[3 * 4 + 3]).toBeGreaterThan(170);
    expect(masks[3 * 4 + 3]).toBeLessThan(190);
  });

  it('letterboxes RGBA to 640x640 BGR without squish and decodes YuNet outputs with NMS and orientation filter', () => {
    const srcW = 1080;
    const srcH = 1920;
    const rgba = new Uint8Array(srcW * srcH * 4);
    for (let i = 0; i < srcW * srcH; i++) {
      rgba[i * 4 + 0] = 200; // R
      rgba[i * 4 + 1] = 100; // G
      rgba[i * 4 + 2] = 50;  // B
      rgba[i * 4 + 3] = 255;
    }
    const lb = rgbaToYunetLetterboxBgr(rgba, srcW, srcH);
    expect(lb.drawW).toBe(360);
    expect(lb.drawH).toBe(640);
    expect(lb.padX).toBe(140);
    expect(lb.padY).toBe(0);

    const plane = 640 * 640;
    // Left black pad pixel must be 0,0,0
    expect(lb.input[0]).toBe(0);
    expect(lb.input[plane]).toBe(0);
    expect(lb.input[plane * 2]).toBe(0);
    // Center pixel must be BGR = [50, 100, 200]
    const center = 320 * 640 + 320;
    expect(lb.input[center]).toBeCloseTo(50, 1);
    expect(lb.input[plane + center]).toBeCloseTo(100, 1);
    expect(lb.input[plane * 2 + center]).toBeCloseTo(200, 1);

    const outputs = makeYunetOutputs([
      // Main face inside letterboxed region (score ~ 0.925)
      { stride: 16, cx: 320, cy: 200, w: 100, h: 120, cls: 0.9, obj: 0.95 },
      // Duplicate overlapping face with lower score (should be NMS-suppressed)
      { stride: 8, cx: 324, cy: 202, w: 100, h: 120, cls: 0.7, obj: 0.8 },
      // Upside-down reflection (should be skipped)
      { stride: 16, cx: 320, cy: 520, w: 100, h: 120, cls: 0.95, obj: 0.95, upsideDown: true },
      // Larger face with slightly lower score (should sort first by area * score)
      { stride: 32, cx: 220, cy: 320, w: 140, h: 160, cls: 0.85, obj: 0.85 },
      // Below score threshold (should be ignored)
      { stride: 16, cx: 400, cy: 100, w: 60, h: 60, cls: 0.2, obj: 0.9 },
      // Two more valid smaller faces to verify top-3 cap
      { stride: 16, cx: 180, cy: 100, w: 40, h: 48, cls: 0.8, obj: 0.8 },
      { stride: 16, cx: 450, cy: 450, w: 30, h: 36, cls: 0.8, obj: 0.8 },
    ]);

    const faces = decodeYunetOutputs(outputs, lb);
    expect(faces).toHaveLength(3);
    // Largest area*score first
    expect(faces[0].box[2] * faces[0].box[3]).toBeGreaterThan(faces[1].box[2] * faces[1].box[3]);
    expect(faces[0].score).toBeCloseTo(Math.sqrt(0.85 * 0.85), 3);
    expect(faces[1].score).toBeCloseTo(Math.sqrt(0.9 * 0.95), 3);
    // Normalized box maps back into [0..1] of the 1080x1920 frame
    expect(faces[1].box[0]).toBeCloseTo((320 - 50 - 140) / 360, 2);
    expect(faces[1].box[1]).toBeCloseTo((200 - 60) / 640, 2);
    expect(faces[1].kps).toHaveLength(5);

    const roi = computeSquareFaceRoi(faces[1].box, srcW, srcH);
    expect(roi.side).toBeGreaterThanOrEqual(128);
    expect(roi.side).toBeLessThanOrEqual(srcW);
    expect(roi.x0).toBeGreaterThanOrEqual(0);
    expect(roi.y0).toBeGreaterThanOrEqual(0);
    expect(roi.x0 + roi.side).toBeLessThanOrEqual(srcW);
    expect(roi.y0 + roi.side).toBeLessThanOrEqual(srcH);
  });

  it('validates detect payload and handles missing YuNet model gracefully', async () => {
    expect(() => validateDetectPayload(null)).toThrow();
    expect(() => validateDetectPayload({ rgba: new Uint8Array(4), width: 2, height: 2 })).toThrow(/size/i);

    const { dir, file } = makeTempModelFile({ withYunet: false });
    trackTemp(dir);
    const ipc = createFakeIpc();
    const app = new EventEmitter();
    const ort = makeFakeOrt();
    registerFaceParseIpc({
      ipcMain: ipc,
      app,
      ort,
      modelPath: file,
      yunetModelPath: path.join(dir, 'missing-yunet.onnx'),
      probeDml: false,
      logger: { info: vi.fn(), warn: vi.fn() },
    });

    const rgba = new Uint8Array(64 * 64 * 4);
    const det = await ipc.invoke('sibcut:face-parse-detect', {}, { rgba, width: 64, height: 64 });
    expect(det).toEqual({ faces: [], elapsedMs: 0 });
  });

  it('exposes sibcut:face-parse-detect and auto-crops portrait frames in sibcut:face-parse-run', async () => {
    process.env.SIBCUT_ORT_EP = 'cpu';
    const { dir, file, yunetFile } = makeTempModelFile({ withYunet: true });
    trackTemp(dir);
    const ipc = createFakeIpc();
    const app = new EventEmitter();
    const yunetRelease = vi.fn(async () => {});
    const bisenetRelease = vi.fn(async () => {});
    let yunetCalls = 0;

    // Put a skin square inside the center of the BiSeNet 512x512 output
    const bisenetLogits = makeLogits({
      setPixel: (arr, x, y, i, plane) => {
        if (x >= 128 && x < 384 && y >= 128 && y < 384) arr[1 * plane + i] = 8;
      },
    });
    const yunetOutputs = makeYunetOutputs([
      { stride: 16, cx: 320, cy: 200, w: 96, h: 120, cls: 0.92, obj: 0.95 },
    ]);

    const ort = makeFakeOrt({
      createImpl: async (modelPath) => {
        const isYunet = modelPath === yunetFile;
        return {
          inputNames: ['input'],
          outputNames: isYunet ? Object.keys(yunetOutputs) : ['output'],
          run: vi.fn(async () => {
            if (isYunet) {
              yunetCalls++;
              return yunetOutputs;
            }
            return { output: { data: bisenetLogits, dispose: vi.fn() } };
          }),
          release: isYunet ? yunetRelease : bisenetRelease,
        };
      },
    });

    const ctrl = registerFaceParseIpc({
      ipcMain: ipc,
      app,
      ort,
      modelPath: file,
      yunetModelPath: yunetFile,
      probeDml: false,
      logger: { info: vi.fn(), warn: vi.fn() },
    });

    const portraitW = 360;
    const portraitH = 640;
    const portraitRgba = new Uint8Array(portraitW * portraitH * 4).fill(180);

    // Direct detect endpoint returns normalized boxes & keypoints
    const det = await ipc.invoke('sibcut:face-parse-detect', {}, { rgba: portraitRgba, width: portraitW, height: portraitH });
    expect(det.faces).toHaveLength(1);
    expect(det.faces[0].score).toBeCloseTo(Math.sqrt(0.92 * 0.95), 3);
    expect(typeof det.elapsedMs).toBe('number');
    expect(yunetCalls).toBe(1);

    // Auto-ROI run on full portrait frame crops square ROI at 512x512 and returns normalized roi + mapped faceBox
    const autoRes = await ipc.invoke('sibcut:face-parse-run', {}, { rgba: portraitRgba, width: portraitW, height: portraitH, size: 512 });
    expect(yunetCalls).toBe(2);
    expect(autoRes.width).toBe(512);
    expect(autoRes.height).toBe(512);
    expect(autoRes.roi[0]).toBeGreaterThanOrEqual(0);
    expect(autoRes.roi[2]).toBeLessThanOrEqual(1);
    expect(autoRes.roi[3] - autoRes.roi[1]).toBeLessThan(0.9);
    expect(autoRes.faceBox[1]).toBeGreaterThan(autoRes.roi[1]);
    expect(autoRes.faceBox[3]).toBeLessThan(autoRes.roi[3]);

    // Caller-cropped ROI skips YuNet and returns roi: [0, 0, 1, 1]
    const roiRgba = new Uint8Array(512 * 512 * 4).fill(180);
    const cropRes = await ipc.invoke('sibcut:face-parse-run', {}, {
      rgba: roiRgba,
      width: 512,
      height: 512,
      size: 512,
      roi: [0, 0, 1, 1],
    });
    expect(yunetCalls).toBe(2);
    expect(cropRes.roi).toEqual([0, 0, 1, 1]);

    await ctrl.dispose();
    expect(yunetRelease).toHaveBeenCalledTimes(1);
    expect(bisenetRelease).toHaveBeenCalledTimes(1);
  });

  it('computes hasFace, coverages, alpha-weighted hairLuma, and normalized faceBox', () => {
    const w = 10;
    const h = 10;
    const masks = new Uint8Array(w * h * 4);
    const features = new Uint8Array(w * h * 4);
    const rgba = new Uint8Array(w * h * 4);

    // Face box at x=[2..4], y=[3..5] (9 pixels, 9% coverage > 0.4%)
    for (let y = 3; y <= 5; y++) {
      for (let x = 2; x <= 4; x++) {
        const p = (y * w + x) * 4;
        features[p + 3] = 255;
      }
    }
    // Hair pixel 1: alpha=255, pure white (luma=1)
    const hp1 = (0 * w + 0) * 4;
    masks[hp1 + 3] = 255;
    rgba[hp1] = 255; rgba[hp1 + 1] = 255; rgba[hp1 + 2] = 255; rgba[hp1 + 3] = 255;
    // Hair pixel 2: alpha=128, pure black (luma=0)
    const hp2 = (0 * w + 1) * 4;
    masks[hp2 + 3] = 128;
    rgba[hp2] = 0; rgba[hp2 + 1] = 0; rgba[hp2 + 2] = 0; rgba[hp2 + 3] = 255;
    // Hair pixel 3: alpha=127 (ignored by hairLuma!)
    const hp3 = (0 * w + 2) * 4;
    masks[hp3 + 3] = 127;
    rgba[hp3] = 255; rgba[hp3 + 1] = 0; rgba[hp3 + 2] = 0; rgba[hp3 + 3] = 255;

    const stats = computeStats(masks, features, rgba, w, h, w, h);
    expect(stats.hasFace).toBe(true);
    expect(stats.faceCoverage).toBeCloseTo(0.09, 4);
    expect(stats.faceBox).toEqual([0.2, 0.3, 0.5, 0.6]);
    const expectedLuma = (1 * 1 + 0 * (128 / 255)) / (1 + 128 / 255);
    expect(stats.hairLuma).toBeCloseTo(expectedLuma, 4);

    // No hair / no face case
    const empty = computeStats(new Uint8Array(400), new Uint8Array(400), rgba, w, h, w, h);
    expect(empty.hasFace).toBe(false);
    expect(empty.faceBox).toBeNull();
    expect(empty.hairLuma).toBeNull();

    // Low-confidence uniform softmax noise must not trigger a false-positive face on blank frames.
    const noisyMasks = new Uint8Array(w * h * 4);
    const noisyFeat = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      noisyMasks[i * 4 + 3] = 30;
      noisyFeat[i * 4 + 3] = 40;
    }
    const noisy = computeStats(noisyMasks, noisyFeat, rgba, w, h, w, h);
    expect(noisy.hasFace).toBe(false);
    expect(noisy.faceCoverage).toBe(0);
    expect(noisy.hairCoverage).toBe(0);
    expect(noisy.hairLuma).toBeNull();
    expect(noisy.faceBox).toBeNull();
  });

  it('benchmarks CPU vs DML on startup and picks CPU when DML is slower', async () => {
    const { dir, file } = makeTempModelFile();
    trackTemp(dir);
    const ipc = createFakeIpc();
    const app = new EventEmitter();
    const logger = { info: vi.fn(), warn: vi.fn() };
    const cpuRelease = vi.fn(async () => {});
    const dmlRelease = vi.fn(async () => {});
    const logits = makeLogits();

    const ort = makeFakeOrt({
      createImpl: async (_path, opts) => {
        const ep = opts.executionProviders[0];
        const isDml = typeof ep === 'object' && ep.name === 'dml';
        return {
          inputNames: ['input'],
          outputNames: ['output', 'upsample_bilinear2d_1', 'upsample_bilinear2d_2'],
          run: vi.fn(async () => {
            await delay(isDml ? 30 : 2);
            return { output: { data: logits, dispose: vi.fn() } };
          }),
          release: isDml ? dmlRelease : cpuRelease,
        };
      },
    });

    const ctrl = registerFaceParseIpc({ ipcMain: ipc, app, ort, modelPath: file, logger });
    const info = await ipc.invoke('sibcut:face-parse-info', {});
    expect(info).toEqual({ available: true, backend: 'cpu', modelPath: file });
    expect(cpuRelease).not.toHaveBeenCalled();
    expect(dmlRelease).toHaveBeenCalledTimes(2);
    expect(logger.info.mock.calls[0][0]).toContain('selected cpu');

    await ctrl.dispose();
    expect(cpuRelease).toHaveBeenCalledTimes(1);
  });

  it('picks DML when DML matches CPU numerically and is faster', async () => {
    const { dir, file } = makeTempModelFile();
    trackTemp(dir);
    const ipc = createFakeIpc();
    const app = new EventEmitter();
    const logger = { info: vi.fn(), warn: vi.fn() };
    const cpuRelease = vi.fn(async () => {});
    const dml1Release = vi.fn(async () => {});
    const dml0Release = vi.fn(async () => {});
    const logits = makeLogits();
    // Simulate deterministic probe durations (warmup + timed run per EP):
    // cpu = 120ms, dml(1) = 18ms, dml(0) = 65ms.
    let nowMs = 0;
    const probeMs = { cpu: 120, dml1: 18, dml0: 65 };
    vi.spyOn(performance, 'now').mockImplementation(() => nowMs);

    const ort = makeFakeOrt({
      createImpl: async (_path, opts) => {
        const ep = opts.executionProviders[0];
        const isDml1 = typeof ep === 'object' && ep.deviceId === 1;
        const isDml0 = typeof ep === 'object' && ep.deviceId === 0;
        const cost = isDml1 ? probeMs.dml1 : isDml0 ? probeMs.dml0 : probeMs.cpu;
        return {
          inputNames: ['input'],
          outputNames: ['output', 'upsample_bilinear2d_1', 'upsample_bilinear2d_2'],
          run: vi.fn(async () => {
            nowMs += cost;
            return { output: { data: logits, dispose: vi.fn() } };
          }),
          release: isDml1 ? dml1Release : isDml0 ? dml0Release : cpuRelease,
        };
      },
    });

    registerFaceParseIpc({ ipcMain: ipc, app, ort, modelPath: file, logger });
    const info = await ipc.invoke('sibcut:face-parse-info', {});
    expect(info.available).toBe(true);
    expect(info.backend).toBe('dml');
    expect(cpuRelease).toHaveBeenCalledTimes(1);
    expect(dml0Release).toHaveBeenCalledTimes(1);
    expect(dml1Release).not.toHaveBeenCalled();
  });

  it('rejects DML when correctness guard diverges from CPU', async () => {
    const { dir, file } = makeTempModelFile();
    trackTemp(dir);
    const ipc = createFakeIpc();
    const app = new EventEmitter();
    const logger = { info: vi.fn(), warn: vi.fn() };
    const goodLogits = makeLogits();
    const badLogits = makeLogits({
      setPixel: (arr, x, y, i, plane) => {
        if (x < 64 && y < 64) arr[1 * plane + i] = 20;
      },
    });

    const ort = makeFakeOrt({
      createImpl: async (_path, opts) => {
        const ep = opts.executionProviders[0];
        const isDml = typeof ep === 'object' && ep.name === 'dml';
        return {
          inputNames: ['input'],
          outputNames: ['output'],
          run: vi.fn(async () => ({
            output: { data: isDml ? badLogits : goodLogits, dispose: vi.fn() },
          })),
          release: vi.fn(async () => {}),
        };
      },
    });

    registerFaceParseIpc({ ipcMain: ipc, app, ort, modelPath: file, logger });
    const info = await ipc.invoke('sibcut:face-parse-info', {});
    expect(info.backend).toBe('cpu');
    expect(logger.warn.mock.calls.some((c) => c[0].includes('correctness guard'))).toBe(true);
  });

  it('skips DML completely when SIBCUT_ORT_EP=cpu and fetches only primary output tensor', async () => {
    process.env.SIBCUT_ORT_EP = 'cpu';
    const { dir, file } = makeTempModelFile();
    trackTemp(dir);
    const ipc = createFakeIpc();
    const app = new EventEmitter();
    const runSpy = vi.fn(async () => ({
      output: { data: makeLogits({ setPixel: (a, _x, _y, i, p) => { a[1 * p + i] = 5; } }), dispose: vi.fn() },
    }));
    const ort = makeFakeOrt({
      createImpl: async () => ({
        inputNames: ['input'],
        outputNames: ['output', 'upsample_bilinear2d_1', 'upsample_bilinear2d_2'],
        run: runSpy,
        release: vi.fn(async () => {}),
      }),
    });

    registerFaceParseIpc({ ipcMain: ipc, app, ort, modelPath: file, logger: { info: vi.fn(), warn: vi.fn() } });
    const info = await ipc.invoke('sibcut:face-parse-info', {});
    expect(info.backend).toBe('cpu');
    expect(ort.InferenceSession.create).toHaveBeenCalledTimes(1);

    const rgba = new Uint8Array(512 * 512 * 4).fill(180);
    const res = await ipc.invoke('sibcut:face-parse-run', {}, { rgba, width: 512, height: 512 });
    expect(runSpy).toHaveBeenCalledWith(expect.any(Object), ['output']);
    expect(res.width).toBe(512);
    expect(res.height).toBe(512);
    expect(res.masks).toBeInstanceOf(Uint8Array);
    expect(res.masks.byteLength).toBe(512 * 512 * 4);
    expect(res.features).toBeInstanceOf(Uint8Array);
    expect(res.features.byteLength).toBe(512 * 512 * 4);
    expect(res.hasFace).toBe(true);
    expect(res.backend).toBe('cpu');
    expect(typeof res.elapsedMs).toBe('number');
  });

  it('supports aspect-ratio-preserving inputs and resizes outputs cleanly', async () => {
    process.env.SIBCUT_ORT_EP = 'cpu';
    const { dir, file } = makeTempModelFile();
    trackTemp(dir);
    const ipc = createFakeIpc();
    const app = new EventEmitter();
    const ort = makeFakeOrt();
    registerFaceParseIpc({ ipcMain: ipc, app, ort, modelPath: file, logger: { info: vi.fn(), warn: vi.fn() } });

    const rgba = new Uint8Array(640 * 360 * 4).fill(100);
    const res = await ipc.invoke('sibcut:face-parse-run', {}, { rgba, width: 640, height: 360, size: 512 });
    expect(res.width).toBe(512);
    expect(res.height).toBe(288);
    expect(res.masks.byteLength).toBe(512 * 288 * 4);
    expect(res.features.byteLength).toBe(512 * 288 * 4);
  });

  it('falls back to CPU when DML throws during runtime inference', async () => {
    const { dir, file } = makeTempModelFile();
    trackTemp(dir);
    const ipc = createFakeIpc();
    const app = new EventEmitter();
    const logger = { info: vi.fn(), warn: vi.fn() };
    let calls = 0;

    const ort = makeFakeOrt({
      createImpl: async (_path, opts) => {
        calls++;
        const ep = opts.executionProviders[0];
        const isDml = typeof ep === 'object' && ep.name === 'dml';
        // Fail initial CPU creation so DML is selected with probeDml=false, then succeed on fallback.
        if (calls === 1 && !isDml) throw new Error('Transient CPU init error');
        return {
          inputNames: ['input'],
          outputNames: ['output'],
          run: vi.fn(async () => {
            if (isDml) throw new Error('DXGI_ERROR_DEVICE_REMOVED');
            return { output: { data: makeLogits(), dispose: vi.fn() } };
          }),
          release: vi.fn(async () => {}),
        };
      },
    });

    registerFaceParseIpc({ ipcMain: ipc, app, ort, modelPath: file, probeDml: false, logger });
    const info = await ipc.invoke('sibcut:face-parse-info', {});
    expect(info.backend).toBe('dml');

    const rgba = new Uint8Array(512 * 512 * 4).fill(120);
    const res = await ipc.invoke('sibcut:face-parse-run', {}, { rgba, width: 512, height: 512 });
    expect(res.backend).toBe('cpu');
    expect(logger.warn.mock.calls.some((c) => c[0].includes('falling back to CPU'))).toBe(true);
  });

  it('bounds pending queue (latest wins) and cancels queued jobs on sender destroy', async () => {
    process.env.SIBCUT_ORT_EP = 'cpu';
    const { dir, file } = makeTempModelFile();
    trackTemp(dir);
    const ipc = createFakeIpc();
    const app = new EventEmitter();
    let releaseFirst;
    let calls = 0;
    const ort = makeFakeOrt({
      createImpl: async () => ({
        inputNames: ['input'],
        outputNames: ['output'],
        run: vi.fn(async () => {
          calls++;
          if (calls === 1) {
            await new Promise((r) => { releaseFirst = r; });
          }
          return { output: { data: makeLogits(), dispose: vi.fn() } };
        }),
        release: vi.fn(async () => {}),
      }),
    });

    registerFaceParseIpc({ ipcMain: ipc, app, ort, modelPath: file, probeDml: false, logger: { info: vi.fn(), warn: vi.fn() } });
    await ipc.invoke('sibcut:face-parse-info', {});

    const sender = createFakeSender(42);
    const rgba = new Uint8Array(512 * 512 * 4);
    const p1 = ipc.invoke('sibcut:face-parse-run', { sender }, { rgba, width: 512, height: 512 });
    // Queue more than MAX_PENDING_QUEUE while p1 is running
    const p2 = ipc.invoke('sibcut:face-parse-run', { sender }, { rgba, width: 512, height: 512 });
    const p3 = ipc.invoke('sibcut:face-parse-run', { sender }, { rgba, width: 512, height: 512 });
    const p4 = ipc.invoke('sibcut:face-parse-run', { sender }, { rgba, width: 512, height: 512 });

    expect(MAX_PENDING_QUEUE).toBe(2);
    await expect(p2).resolves.toEqual({ canceled: true });
    sender.destroy();
    releaseFirst();
    const [r1, r3, r4] = await Promise.all([p1, p3, p4]);
    expect(r1.backend).toBe('cpu');
    expect(r3).toEqual({ canceled: true });
    expect(r4).toEqual({ canceled: true });
  });

  it('cancels pending work cleanly via cancelForWindow with destroyed BrowserWindow or numeric webContentsId', async () => {
    process.env.SIBCUT_ORT_EP = 'cpu';
    const { dir, file } = makeTempModelFile();
    trackTemp(dir);
    const ipc = createFakeIpc();
    const app = new EventEmitter();
    const blockers = [];
    const ort = makeFakeOrt({
      createImpl: async () => ({
        inputNames: ['input'],
        outputNames: ['output'],
        run: vi.fn(async () => {
          if (blockers.length > 0) {
            await blockers.shift();
          }
          return { output: { data: makeLogits(), dispose: vi.fn() } };
        }),
        release: vi.fn(async () => {}),
      }),
    });

    const ctrl = registerFaceParseIpc({ ipcMain: ipc, app, ort, modelPath: file, probeDml: false, logger: { info: vi.fn(), warn: vi.fn() } });
    await ipc.invoke('sibcut:face-parse-info', {});

    const rgba = new Uint8Array(512 * 512 * 4);

    // Case 1: destroyed BrowserWindow whose .webContents getter throws TypeError: Object has been destroyed
    let release1;
    blockers.push(new Promise((r) => { release1 = r; }));
    const sender1 = createFakeSender(7);
    const p1 = ipc.invoke('sibcut:face-parse-run', { sender: sender1 }, { rgba, width: 512, height: 512 });
    const p2 = ipc.invoke('sibcut:face-parse-run', { sender: sender1 }, { rgba, width: 512, height: 512 });
    const destroyedWin = {
      isDestroyed: () => false,
      get webContents() {
        throw new TypeError('Object has been destroyed');
      },
    };
    expect(() => ctrl.cancelForWindow(destroyedWin)).not.toThrow();
    release1();
    await expect(p2).resolves.toEqual({ canceled: true });
    await expect(p1).resolves.toMatchObject({ backend: 'cpu' });

    // Case 2: destroyed BrowserWindow reporting isDestroyed() === true cancels cleanly without reading .webContents
    let release2;
    blockers.push(new Promise((r) => { release2 = r; }));
    const p3 = ipc.invoke('sibcut:face-parse-run', { sender: sender1 }, { rgba, width: 512, height: 512 });
    const p4 = ipc.invoke('sibcut:face-parse-run', { sender: sender1 }, { rgba, width: 512, height: 512 });
    const webContentsGetter = vi.fn(() => {
      throw new TypeError('Object has been destroyed');
    });
    const flaggedDestroyedWin = {
      isDestroyed: () => true,
      get webContents() {
        return webContentsGetter();
      },
    };
    expect(() => ctrl.cancelForWindow(flaggedDestroyedWin)).not.toThrow();
    expect(webContentsGetter).not.toHaveBeenCalled();
    release2();
    await expect(p4).resolves.toEqual({ canceled: true });
    await expect(p3).resolves.toMatchObject({ backend: 'cpu' });

    // Case 3: numeric webContentsId cancels only that window's queued jobs even after sender.id throws
    let release3;
    blockers.push(new Promise((r) => { release3 = r; }));
    const senderA = createFakeSender(101);
    const senderB = createFakeSender(202);
    const pBlocker = ipc.invoke('sibcut:face-parse-run', { sender: senderA }, { rgba, width: 512, height: 512 });
    const pA = ipc.invoke('sibcut:face-parse-run', { sender: senderA }, { rgba, width: 512, height: 512 });
    const pB = ipc.invoke('sibcut:face-parse-run', { sender: senderB }, { rgba, width: 512, height: 512 });
    Object.defineProperty(senderA, 'id', {
      get() {
        throw new TypeError('Object has been destroyed');
      },
    });
    expect(() => ctrl.cancelForWindow(101)).not.toThrow();
    release3();
    const [resBlocker, resA, resB] = await Promise.all([pBlocker, pA, pB]);
    expect(resBlocker.backend).toBe('cpu');
    expect(resA).toEqual({ canceled: true });
    expect(resB.backend).toBe('cpu');
  });
});

describe('getDesktopFaceParse bridge & Electron wiring', () => {
  const prevDescriptor = Object.getOwnPropertyDescriptor(globalThis.window, 'sibcutDesktop');

  afterEach(() => {
    if (prevDescriptor) {
      Object.defineProperty(globalThis.window, 'sibcutDesktop', prevDescriptor);
    } else {
      delete globalThis.window.sibcutDesktop;
    }
  });

  it('returns { info, run } on desktop and null on web or incomplete bridges', () => {
    delete globalThis.window.sibcutDesktop;
    expect(getDesktopFaceParse()).toBeNull();

    globalThis.window.sibcutDesktop = { isDesktop: false, faceParse: { info: () => {}, run: () => {} } };
    expect(getDesktopFaceParse()).toBeNull();

    globalThis.window.sibcutDesktop = { isDesktop: true, faceParse: { info: () => {} } };
    expect(getDesktopFaceParse()).toBeNull();

    const api = { info: vi.fn(), run: vi.fn() };
    globalThis.window.sibcutDesktop = { isDesktop: true, faceParse: api };
    expect(getDesktopFaceParse()).toBe(api);
  });

  it('wires preload, main, and package.json extraResources correctly', () => {
    const mainSrc = fs.readFileSync(path.resolve('electron/main.cjs'), 'utf8');
    const preloadSrc = fs.readFileSync(path.resolve('electron/preload.cjs'), 'utf8');
    const pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8'));

    expect(mainSrc).toContain("require('./face-parse-ipc.cjs')");
    expect(mainSrc).toContain('registerFaceParseIpc({ ipcMain, app })');
    expect(preloadSrc).toContain("info: () => ipcRenderer.invoke('sibcut:face-parse-info')");
    expect(preloadSrc).toContain("detect: (payload) => ipcRenderer.invoke('sibcut:face-parse-detect', payload)");
    expect(preloadSrc).toContain("run: (payload) => ipcRenderer.invoke('sibcut:face-parse-run', payload)");
    expect(pkg.scripts['fetch:face-parse']).toBe('node tools/fetch-face-parse-model.mjs');
    expect(pkg.build.extraResources).toContainEqual({
      from: 'build/face-parse',
      to: 'models/face-parse',
      filter: ['resnet18_v2.onnx', 'face_detection_yunet_2023mar.onnx'],
    });
  });

  it('exposes verified BiSeNet and YuNet model metadata and rejects missing file in --verify-only', async () => {
    expect(FACE_PARSE_MODEL.license).toBe('MIT');
    expect(FACE_PARSE_MODEL.url).toBe('https://github.com/yakhyo/face-parsing/releases/download/weights/resnet18_v2.onnx');
    expect(FACE_PARSE_MODEL.sha256).toBe('e2be78c67f667d59d2ab4a21071b00954824c4c3b329dd92593afd319dd70a16');
    expect(FACE_PARSE_MODEL.bytes).toBe(53374205);
    expect(YUNET_MODEL.license).toBe('MIT');
    expect(YUNET_MODEL.url).toBe('https://github.com/opencv/opencv_zoo/raw/main/models/face_detection_yunet/face_detection_yunet_2023mar.onnx');
    expect(YUNET_MODEL.sha256).toBe('8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4');
    expect(YUNET_MODEL.bytes).toBe(232589);
    expect(FACE_PARSE_MODELS).toEqual([FACE_PARSE_MODEL, YUNET_MODEL]);
    expect(sha256Buffer(Buffer.from('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');

    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sibcut-fp-fetch-'));
    try {
      await expect(fetchFaceParseModel({ verifyOnly: true, outDir: emptyDir })).rejects.toThrow(/not found/i);
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  });
});
