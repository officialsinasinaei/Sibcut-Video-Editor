import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  registerFaceParseIpc,
  resolveModelPath,
  validateRunPayload,
  clampOutputSize,
  computeOutputDims,
  rgbaToModelNchw,
  packSoftMasks,
  computeStats,
  MODEL_INPUT_SIZE,
  NUM_CLASSES,
  MAX_PENDING_QUEUE,
} from '../electron/face-parse-ipc.cjs';
import { getDesktopFaceParse } from '../src/desktop/bridge.js';
import { FACE_PARSE_MODEL, fetchFaceParseModel, sha256Buffer } from '../tools/fetch-face-parse-model.mjs';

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

function makeTempModelFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sibcut-fp-test-'));
  const file = path.join(dir, 'resnet18_v2.onnx');
  fs.writeFileSync(file, 'fake-onnx');
  return { dir, file };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('electron/face-parse-ipc.cjs', () => {
  const prevEnvModel = process.env.SIBCUT_FACE_PARSE_MODEL_PATH;
  const prevEnvEp = process.env.SIBCUT_ORT_EP;
  const prevEnvFpEp = process.env.SIBCUT_FACE_PARSE_EP;
  const tempDirs = [];

  function trackTemp(dir) {
    tempDirs.push(dir);
    return dir;
  }

  beforeEach(() => {
    delete process.env.SIBCUT_FACE_PARSE_MODEL_PATH;
    delete process.env.SIBCUT_ORT_EP;
    delete process.env.SIBCUT_FACE_PARSE_EP;
  });

  afterEach(() => {
    if (prevEnvModel === undefined) delete process.env.SIBCUT_FACE_PARSE_MODEL_PATH;
    else process.env.SIBCUT_FACE_PARSE_MODEL_PATH = prevEnvModel;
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
    const { dir, file } = makeTempModelFile();
    trackTemp(dir);
    process.env.SIBCUT_FACE_PARSE_MODEL_PATH = file;
    expect(resolveModelPath()).toBe(path.resolve(file));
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

    // Pixel 1: each active class ~ 1/6 (43/255)
    const sixth = Math.round((1 / 6) * 255);
    expect(Math.abs(masks[4] - 0)).toBeLessThanOrEqual(1); // skin
    expect(Math.abs(masks[5] - sixth)).toBeLessThanOrEqual(1); // lips
    expect(Math.abs(masks[6] - sixth)).toBeLessThanOrEqual(1); // mouth
    expect(Math.abs(masks[7] - sixth)).toBeLessThanOrEqual(1); // hair
    expect(Math.abs(features[4] - sixth)).toBeLessThanOrEqual(1); // brows
    expect(Math.abs(features[5] - sixth)).toBeLessThanOrEqual(1); // eyes
    expect(Math.abs(features[6] - sixth)).toBeLessThanOrEqual(1); // neck
    // faceUnion = brows + eyes + mouth + lips = 4/6
    expect(Math.abs(features[7] - Math.round((4 / 6) * 255))).toBeLessThanOrEqual(1);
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
    expect(preloadSrc).toContain("run: (payload) => ipcRenderer.invoke('sibcut:face-parse-run', payload)");
    expect(pkg.scripts['fetch:face-parse']).toBe('node tools/fetch-face-parse-model.mjs');
    expect(pkg.build.extraResources).toContainEqual({
      from: 'build/face-parse',
      to: 'models/face-parse',
      filter: ['resnet18_v2.onnx'],
    });
  });

  it('exposes verified BiSeNet model metadata and rejects missing file in --verify-only', async () => {
    expect(FACE_PARSE_MODEL.license).toBe('MIT');
    expect(FACE_PARSE_MODEL.url).toBe('https://github.com/yakhyo/face-parsing/releases/download/weights/resnet18_v2.onnx');
    expect(FACE_PARSE_MODEL.sha256).toBe('e2be78c67f667d59d2ab4a21071b00954824c4c3b329dd92593afd319dd70a16');
    expect(FACE_PARSE_MODEL.bytes).toBe(53374205);
    expect(sha256Buffer(Buffer.from('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');

    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sibcut-fp-fetch-'));
    try {
      await expect(fetchFaceParseModel({ verifyOnly: true, outDir: emptyDir })).rejects.toThrow(/not found/i);
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  });
});
