'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MODEL_FILENAME = 'resnet18_v2.onnx';
const MODEL_INPUT_SIZE = 512;
const NUM_CLASSES = 19;
const DEFAULT_OUTPUT_SIZE = 512;
const MIN_OUTPUT_SIZE = 256;
const MAX_OUTPUT_SIZE = 512;
const MAX_INPUT_DIM = 8192;
const FACE_COVERAGE_THRESHOLD = 0.004;
const FACE_BOX_THRESHOLD = 0.4;
const HAIR_LUMA_MIN_ALPHA = 128;
const DML_CORRECTNESS_MAX_ABS = 0.05;
const MAX_PENDING_QUEUE = 2;

// ImageNet normalization LUTs matching yakhyo/face-parsing BiSeNet ResNet18 v2 training.
const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];
const NORM_R = new Float32Array(256);
const NORM_G = new Float32Array(256);
const NORM_B = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const v = i / 255;
  NORM_R[i] = (v - MEAN[0]) / STD[0];
  NORM_G[i] = (v - MEAN[1]) / STD[1];
  NORM_B[i] = (v - MEAN[2]) / STD[2];
}

function resolveModelPath() {
  if (process.env.SIBCUT_FACE_PARSE_MODEL_PATH && fs.existsSync(process.env.SIBCUT_FACE_PARSE_MODEL_PATH)) {
    return path.resolve(process.env.SIBCUT_FACE_PARSE_MODEL_PATH);
  }
  const candidates = [
    path.join(__dirname, '..', 'build', 'face-parse', MODEL_FILENAME),
    path.join(process.resourcesPath || '', 'models', 'face-parse', MODEL_FILENAME),
  ];
  return candidates.find((p) => p && fs.existsSync(p)) || null;
}

function formatEp(ep) {
  return typeof ep === 'string' ? ep : `${ep.name}(deviceId=${ep.deviceId})`;
}

function toByteView(input) {
  if (!input) return null;
  if (input instanceof Uint8Array) return input;
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  if (input instanceof ArrayBuffer || Object.prototype.toString.call(input) === '[object ArrayBuffer]') {
    return new Uint8Array(input);
  }
  return null;
}

function clampOutputSize(size) {
  if (size === undefined || size === null) return DEFAULT_OUTPUT_SIZE;
  const n = Number(size);
  if (!Number.isFinite(n)) {
    throw new Error('Face parse size must be a finite number.');
  }
  return Math.max(MIN_OUTPUT_SIZE, Math.min(MAX_OUTPUT_SIZE, Math.round(n)));
}

function computeOutputDims(width, height, requestedSize) {
  const target = clampOutputSize(requestedSize);
  if (width === height) {
    return { width: target, height: target };
  }
  const scale = target / Math.max(width, height);
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

function validateRunPayload(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('Face parse payload must be an object.');
  }
  const { rgba, width, height, size } = payload;
  if (!Number.isInteger(width) || width <= 0 || width > MAX_INPUT_DIM) {
    throw new Error(`Invalid face parse width: ${width}`);
  }
  if (!Number.isInteger(height) || height <= 0 || height > MAX_INPUT_DIM) {
    throw new Error(`Invalid face parse height: ${height}`);
  }
  const bytes = toByteView(rgba);
  const expectedBytes = width * height * 4;
  if (!bytes || bytes.byteLength !== expectedBytes) {
    throw new Error(
      `Invalid face parse RGBA buffer size: expected ${expectedBytes} bytes, got ${bytes ? bytes.byteLength : 0}.`,
    );
  }
  const out = computeOutputDims(width, height, size);
  return { bytes, width, height, outW: out.width, outH: out.height };
}

function rgbaToModelNchw(rgba, srcW, srcH, out = null, dstSize = MODEL_INPUT_SIZE) {
  const plane = dstSize * dstSize;
  const dst = out && out.length === plane * 3 ? out : new Float32Array(plane * 3);
  const gOff = plane;
  const bOff = plane * 2;

  if (srcW === dstSize && srcH === dstSize) {
    for (let i = 0, p = 0; i < plane; i++, p += 4) {
      dst[i] = NORM_R[rgba[p]];
      dst[gOff + i] = NORM_G[rgba[p + 1]];
      dst[bOff + i] = NORM_B[rgba[p + 2]];
    }
    return dst;
  }

  const scaleX = srcW > 1 ? (srcW - 1) / Math.max(1, dstSize - 1) : 0;
  const scaleY = srcH > 1 ? (srcH - 1) / Math.max(1, dstSize - 1) : 0;
  const inv255 = 1 / 255;
  const invStdR = 1 / STD[0];
  const invStdG = 1 / STD[1];
  const invStdB = 1 / STD[2];

  for (let y = 0; y < dstSize; y++) {
    const fy = y * scaleY;
    const y0 = fy | 0;
    const y1 = y0 + 1 < srcH ? y0 + 1 : y0;
    const wy = fy - y0;
    const wy0 = 1 - wy;
    const row0 = y0 * srcW * 4;
    const row1 = y1 * srcW * 4;
    const dstRow = y * dstSize;

    for (let x = 0; x < dstSize; x++) {
      const fx = x * scaleX;
      const x0 = fx | 0;
      const x1 = x0 + 1 < srcW ? x0 + 1 : x0;
      const wx = fx - x0;
      const wx0 = 1 - wx;
      const c0 = x0 * 4;
      const c1 = x1 * 4;

      const p00 = row0 + c0;
      const p01 = row0 + c1;
      const p10 = row1 + c0;
      const p11 = row1 + c1;

      const w00 = wx0 * wy0;
      const w01 = wx * wy0;
      const w10 = wx0 * wy;
      const w11 = wx * wy;

      const r = rgba[p00] * w00 + rgba[p01] * w01 + rgba[p10] * w10 + rgba[p11] * w11;
      const g = rgba[p00 + 1] * w00 + rgba[p01 + 1] * w01 + rgba[p10 + 1] * w10 + rgba[p11 + 1] * w11;
      const b = rgba[p00 + 2] * w00 + rgba[p01 + 2] * w01 + rgba[p10 + 2] * w10 + rgba[p11 + 2] * w11;

      const i = dstRow + x;
      dst[i] = (r * inv255 - MEAN[0]) * invStdR;
      dst[gOff + i] = (g * inv255 - MEAN[1]) * invStdG;
      dst[bOff + i] = (b * inv255 - MEAN[2]) * invStdB;
    }
  }
  return dst;
}

function buildProbeInput(width = MODEL_INPUT_SIZE, height = MODEL_INPUT_SIZE) {
  const plane = width * height;
  const out = new Float32Array(plane * 3);
  const gOff = plane;
  const bOff = plane * 2;
  const cx = width * 0.5;
  const cyHead = height * 0.45;
  const cyHair = height * 0.34;
  for (let y = 0; y < height; y++) {
    const dyHead = (y - cyHead) / (height * 0.24);
    const dyHair = (y - cyHair) / (height * 0.22);
    for (let x = 0; x < width; x++) {
      const dxHead = (x - cx) / (width * 0.17);
      const dxHair = (x - cx) / (width * 0.22);
      const inHead = dxHead * dxHead + dyHead * dyHead <= 1;
      const inHair = !inHead && dxHair * dxHair + dyHair * dyHair <= 1;
      let r = 210;
      let g = 214;
      let b = 220;
      if (inHead) {
        r = 205;
        g = 162;
        b = 136;
      } else if (inHair) {
        r = 42;
        g = 32;
        b = 26;
      }
      const i = y * width + x;
      out[i] = NORM_R[r];
      out[gOff + i] = NORM_G[g];
      out[bOff + i] = NORM_B[b];
    }
  }
  return out;
}

function floatToByte(v) {
  if (!(v > 0)) return 0;
  if (v >= 1) return 255;
  return (v * 255 + 0.5) | 0;
}

function bilinearResampleRgba(src, srcW, srcH, dstW, dstH) {
  const dst = new Uint8Array(dstW * dstH * 4);
  if (srcW === dstW && srcH === dstH) {
    dst.set(src);
    return dst;
  }
  const scaleX = srcW > 1 ? (srcW - 1) / Math.max(1, dstW - 1) : 0;
  const scaleY = srcH > 1 ? (srcH - 1) / Math.max(1, dstH - 1) : 0;

  for (let y = 0; y < dstH; y++) {
    const fy = y * scaleY;
    const y0 = fy | 0;
    const y1 = y0 + 1 < srcH ? y0 + 1 : y0;
    const wy = fy - y0;
    const wy0 = 1 - wy;
    const row0 = y0 * srcW * 4;
    const row1 = y1 * srcW * 4;
    const dstRow = y * dstW * 4;

    for (let x = 0; x < dstW; x++) {
      const fx = x * scaleX;
      const x0 = fx | 0;
      const x1 = x0 + 1 < srcW ? x0 + 1 : x0;
      const wx = fx - x0;
      const wx0 = 1 - wx;
      const c0 = x0 * 4;
      const c1 = x1 * 4;

      const p00 = row0 + c0;
      const p01 = row0 + c1;
      const p10 = row1 + c0;
      const p11 = row1 + c1;

      const w00 = wx0 * wy0;
      const w01 = wx * wy0;
      const w10 = wx0 * wy;
      const w11 = wx * wy;

      const dp = dstRow + x * 4;
      for (let ch = 0; ch < 4; ch++) {
        const v = src[p00 + ch] * w00 + src[p01 + ch] * w01 + src[p10 + ch] * w10 + src[p11 + ch] * w11;
        dst[dp + ch] = v <= 0 ? 0 : v >= 255 ? 255 : (v + 0.5) | 0;
      }
    }
  }
  return dst;
}

function packSoftMasks(logits, modelW = MODEL_INPUT_SIZE, modelH = MODEL_INPUT_SIZE, scratch = null) {
  const plane = modelW * modelH;
  const masks = scratch?.masks && scratch.masks.length === plane * 4
    ? scratch.masks
    : new Uint8Array(plane * 4);
  const features = scratch?.features && scratch.features.length === plane * 4
    ? scratch.features
    : new Uint8Array(plane * 4);
  const expBuf = new Float64Array(NUM_CLASSES);

  for (let i = 0, p = 0; i < plane; i++, p += 4) {
    let maxV = -Infinity;
    for (let c = 0; c < NUM_CLASSES; c++) {
      const v = logits[c * plane + i];
      if (v > maxV) maxV = v;
    }

    let sum = 0;
    if (Number.isFinite(maxV)) {
      for (let c = 0; c < NUM_CLASSES; c++) {
        const e = Math.exp(logits[c * plane + i] - maxV);
        expBuf[c] = e;
        sum += e;
      }
    }

    if (!(sum > 0) || !Number.isFinite(sum)) {
      masks[p] = 0;
      masks[p + 1] = 0;
      masks[p + 2] = 0;
      masks[p + 3] = 0;
      features[p] = 0;
      features[p + 1] = 0;
      features[p + 2] = 0;
      features[p + 3] = 0;
      continue;
    }

    const invSum = 1 / sum;
    const skin = (expBuf[1] + expBuf[10]) * invSum;
    const brows = (expBuf[2] + expBuf[3]) * invSum;
    const eyes = (expBuf[4] + expBuf[5]) * invSum;
    const mouth = expBuf[11] * invSum;
    const lips = (expBuf[12] + expBuf[13]) * invSum;
    const neck = expBuf[14] * invSum;
    const hair = expBuf[17] * invSum;
    const faceUnion = (
      expBuf[1] + expBuf[2] + expBuf[3] + expBuf[4] + expBuf[5]
      + expBuf[10] + expBuf[11] + expBuf[12] + expBuf[13]
    ) * invSum;

    masks[p] = floatToByte(skin);
    masks[p + 1] = floatToByte(lips);
    masks[p + 2] = floatToByte(mouth);
    masks[p + 3] = floatToByte(hair);

    features[p] = floatToByte(brows);
    features[p + 1] = floatToByte(eyes);
    features[p + 2] = floatToByte(neck);
    features[p + 3] = floatToByte(faceUnion);
  }

  return { masks, features };
}

function comparePackedOutputs(a, b) {
  if (!a || !b || !a.masks || !b.masks || !a.features || !b.features) {
    return { maxAbs: Infinity, badRatio: 1 };
  }
  if (a.masks.length !== b.masks.length || a.features.length !== b.features.length) {
    return { maxAbs: Infinity, badRatio: 1 };
  }
  const len = a.masks.length + a.features.length;
  let maxAbs = 0;
  let bad = 0;
  for (let i = 0; i < a.masks.length; i++) {
    const d = Math.abs(a.masks[i] - b.masks[i]) / 255;
    if (d > maxAbs) maxAbs = d;
    if (d > DML_CORRECTNESS_MAX_ABS) bad++;
  }
  for (let i = 0; i < a.features.length; i++) {
    const d = Math.abs(a.features[i] - b.features[i]) / 255;
    if (d > maxAbs) maxAbs = d;
    if (d > DML_CORRECTNESS_MAX_ABS) bad++;
  }
  return { maxAbs, badRatio: len > 0 ? bad / len : 1 };
}

function computeStats(masks, features, rgba, srcW, srcH, outW, outH) {
  const outPlane = outW * outH;
  const faceBoxMinByte = FACE_BOX_THRESHOLD * 255;
  let faceCount = 0;
  let hairCount = 0;
  let hairLumaSum = 0;
  let hairWeightSum = 0;
  let minX = outW;
  let minY = outH;
  let maxX = -1;
  let maxY = -1;

  const sameSize = srcW === outW && srcH === outH;
  const inv255 = 1 / 255;

  for (let y = 0; y < outH; y++) {
    const srcY = sameSize ? y : Math.min(srcH - 1, Math.floor((y * srcH) / outH));
    const srcRow = srcY * srcW * 4;
    const dstRow = y * outW;

    for (let x = 0; x < outW; x++) {
      const i = dstRow + x;
      const p = i * 4;
      const faceByte = features[p + 3];
      const hairByte = masks[p + 3];

      if (faceByte > faceBoxMinByte) {
        faceCount++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }

      if (hairByte >= HAIR_LUMA_MIN_ALPHA) {
        hairCount++;
        const srcX = sameSize ? x : Math.min(srcW - 1, Math.floor((x * srcW) / outW));
        const sp = srcRow + srcX * 4;
        const luma = (0.2126 * rgba[sp] + 0.7152 * rgba[sp + 1] + 0.0722 * rgba[sp + 2]) * inv255;
        const w = hairByte * inv255;
        hairLumaSum += luma * w;
        hairWeightSum += w;
      }
    }
  }

  const faceCoverage = outPlane > 0 ? Math.min(1, faceCount / outPlane) : 0;
  const hairCoverage = outPlane > 0 ? Math.min(1, hairCount / outPlane) : 0;
  const hairLuma = hairWeightSum > 0 ? hairLumaSum / hairWeightSum : null;
  const faceBox = maxX >= minX && maxY >= minY
    ? [minX / outW, minY / outH, (maxX + 1) / outW, (maxY + 1) / outH]
    : null;
  const hasFace = faceCoverage >= FACE_COVERAGE_THRESHOLD;

  return { hasFace, faceCoverage, hairCoverage, hairLuma, faceBox };
}

function getPreferredFetches(session) {
  const outs = Array.isArray(session?.outputNames) ? session.outputNames : null;
  if (!outs || outs.length === 0) return null;
  if (outs.includes('output')) return ['output'];
  return [outs[0]];
}

function extractOutputTensor(out, session) {
  if (!out) return null;
  if (out.output) return out.output;
  const firstName = Array.isArray(session?.outputNames) ? session.outputNames[0] : null;
  if (firstName && out[firstName]) return out[firstName];
  return Object.values(out)[0] || null;
}

function registerFaceParseIpc({
  ipcMain,
  app: appArg,
  ort: ortOverride = null,
  modelPath: modelPathOverride = null,
  logger = console,
  probeDml = true,
} = {}) {
  let ort = ortOverride;
  let inferenceSession = null;
  let activeBackend = 'unavailable';
  let activeModelPath = null;
  let initPromise = null;
  let sharedNchw = null;
  let sharedMasks512 = null;
  let sharedFeatures512 = null;

  const queue = [];
  const watchedSenders = new Set();
  let pumping = false;

  async function createSessionForEp(modelPath, ep) {
    const isDml = typeof ep === 'object' && ep?.name === 'dml';
    const cpuThreads = Math.max(2, Math.min(8, os.cpus()?.length || 4));
    return ort.InferenceSession.create(modelPath, {
      executionProviders: [ep],
      graphOptimizationLevel: isDml ? 'basic' : 'all',
      executionMode: 'sequential',
      enableCpuMemArena: !isDml,
      enableMemPattern: !isDml,
      logSeverityLevel: 3,
      ...(ep === 'cpu' ? { intraOpNumThreads: cpuThreads, interOpNumThreads: 1 } : {}),
    });
  }

  async function runProbePass(session, inputBuf, capture = false) {
    const inputName = Array.isArray(session?.inputNames) && session.inputNames[0] ? session.inputNames[0] : 'input';
    const tensor = new ort.Tensor('float32', inputBuf, [1, 3, MODEL_INPUT_SIZE, MODEL_INPUT_SIZE]);
    let out = null;
    try {
      const fetches = getPreferredFetches(session);
      const feeds = { [inputName]: tensor };
      out = fetches ? await session.run(feeds, fetches) : await session.run(feeds);
      if (!capture) return null;
      const outTensor = extractOutputTensor(out, session);
      if (!outTensor?.data) throw new Error('Face parse probe returned empty output tensor.');
      return packSoftMasks(outTensor.data, MODEL_INPUT_SIZE, MODEL_INPUT_SIZE);
    } finally {
      tensor.dispose?.();
      for (const x of Object.values(out || {})) x?.dispose?.();
    }
  }

  function resolveEffectiveModelPath() {
    if (modelPathOverride !== null) {
      return modelPathOverride && fs.existsSync(modelPathOverride) ? modelPathOverride : null;
    }
    return resolveModelPath();
  }

  async function ensureSession() {
    if (inferenceSession) return inferenceSession;
    if (!initPromise) {
      initPromise = (async () => {
        const modelPath = resolveEffectiveModelPath();
        activeModelPath = modelPath;
        if (!modelPath) {
          activeBackend = 'unavailable';
          return null;
        }
        if (!ort) ort = require('onnxruntime-node');

        const pref = String(process.env.SIBCUT_FACE_PARSE_EP || process.env.SIBCUT_ORT_EP || '').toLowerCase();
        const failures = [];
        let best = null;
        let cpuRefOut = null;
        const probeInput = probeDml && pref !== 'cpu' ? buildProbeInput() : null;

        // Benchmark CPU first so we only pick DirectML when it is both accurate AND faster than CPU.
        try {
          const cpuSession = await createSessionForEp(modelPath, 'cpu');
          if (probeInput) {
            await runProbePass(cpuSession, probeInput, false);
            const t0 = performance.now();
            cpuRefOut = await runProbePass(cpuSession, probeInput, true);
            const cpuMs = performance.now() - t0;
            best = { backend: 'cpu', session: cpuSession, ms: cpuMs, label: 'cpu' };
          } else {
            best = { backend: 'cpu', session: cpuSession, ms: Infinity, label: 'cpu' };
          }
        } catch (err) {
          const reason = err?.message || String(err);
          failures.push(`cpu: ${reason}`);
          logger?.warn?.(`[face-parse-ipc] execution provider cpu failed: ${reason}`);
        }

        if (pref !== 'cpu' && (probeDml || !best)) {
          const dmlCandidates = [
            { name: 'dml', deviceId: 1 },
            { name: 'dml', deviceId: 0 },
          ];
          const probed = [];
          if (best && Number.isFinite(best.ms)) probed.push(`cpu=${best.ms.toFixed(1)}ms`);

          for (const ep of dmlCandidates) {
            let sess = null;
            try {
              sess = await createSessionForEp(modelPath, ep);
              if (!probeDml) {
                best = { backend: 'dml', session: sess, ms: Infinity, label: formatEp(ep) };
                break;
              }
              await runProbePass(sess, probeInput, false);
              const t0 = performance.now();
              const dmlOut = await runProbePass(sess, probeInput, true);
              const dmlMs = performance.now() - t0;

              let diff = null;
              if (cpuRefOut) {
                diff = comparePackedOutputs(dmlOut, cpuRefOut);
                if (!(diff.maxAbs < DML_CORRECTNESS_MAX_ABS)) {
                  const detail = `maxAbs=${diff.maxAbs.toFixed(4)}, badPx=${(diff.badRatio * 100).toFixed(1)}%`;
                  await sess.release?.().catch(() => {});
                  failures.push(`${formatEp(ep)}: failed correctness guard (${detail})`);
                  logger?.warn?.(`[face-parse-ipc] rejecting ${formatEp(ep)} (${dmlMs.toFixed(1)}ms) — failed correctness guard vs CPU (${detail})`);
                  continue;
                }
              }

              const accNote = diff ? ` maxAbs=${diff.maxAbs.toFixed(4)}` : '';
              probed.push(`${formatEp(ep)}=${dmlMs.toFixed(1)}ms${accNote}`);
              if (!best || dmlMs < best.ms) {
                if (best) await best.session.release?.().catch(() => {});
                best = { backend: 'dml', session: sess, ms: dmlMs, label: formatEp(ep) };
              } else {
                await sess.release?.().catch(() => {});
              }
            } catch (err) {
              if (sess) await sess.release?.().catch(() => {});
              const reason = err?.message || String(err);
              failures.push(`${formatEp(ep)}: ${reason}`);
              logger?.warn?.(`[face-parse-ipc] execution provider ${formatEp(ep)} failed: ${reason}`);
            }
          }

          if (best) {
            inferenceSession = best.session;
            activeBackend = best.backend;
            const probeSummary = probed.length ? ` (${probed.join(', ')})` : '';
            const fallbackNote = failures.length ? ` after fallback from ${failures.join('; ')}` : '';
            logger?.info?.(`[face-parse-ipc] selected ${activeBackend} [${best.label}]${probeSummary}${fallbackNote}`);
            return inferenceSession;
          }
        } else if (best) {
          inferenceSession = best.session;
          activeBackend = best.backend;
          logger?.info?.(`[face-parse-ipc] selected ${activeBackend} (forced via env)`);
          return inferenceSession;
        }

        activeBackend = 'unavailable';
        logger?.warn?.(`[face-parse-ipc] no ONNX Runtime execution provider available (${failures.join('; ')})`);
        return null;
      })().catch((err) => {
        initPromise = null;
        activeBackend = 'unavailable';
        logger?.warn?.(`[face-parse-ipc] init failed: ${err?.message || String(err)}`);
        return null;
      });
    }
    return initPromise;
  }

  async function fallbackToCpu(err) {
    const oldSess = inferenceSession;
    inferenceSession = null;
    initPromise = null;
    await oldSess?.release?.().catch(() => {});
    const modelPath = activeModelPath || resolveEffectiveModelPath();
    if (!modelPath) {
      activeBackend = 'unavailable';
      throw err;
    }
    logger?.warn?.(`[face-parse-ipc] DML runtime failure, falling back to CPU: ${err?.message || String(err)}`);
    const cpuSession = await createSessionForEp(modelPath, 'cpu');
    inferenceSession = cpuSession;
    activeBackend = 'cpu';
    return cpuSession;
  }

  function pump() {
    if (pumping) return;
    pumping = true;
    (async () => {
      try {
        while (queue.length > 0) {
          const item = queue.shift();
          try {
            if (item.sender?.isDestroyed?.()) {
              item.resolve({ canceled: true });
              continue;
            }
            const res = await item.fn();
            item.resolve(res);
          } catch (err) {
            item.reject(err);
          }
        }
      } finally {
        pumping = false;
        if (queue.length > 0) pump();
      }
    })();
  }

  function enqueue(fn, sender = null) {
    return new Promise((resolve, reject) => {
      while (queue.length >= MAX_PENDING_QUEUE) {
        const dropped = queue.shift();
        dropped.resolve({ canceled: true });
      }
      queue.push({ fn, resolve, reject, sender });
      pump();
    });
  }

  function cancelForSenderId(senderId) {
    for (let i = queue.length - 1; i >= 0; i--) {
      if ((queue[i].sender?.id ?? 0) === senderId) {
        const [dropped] = queue.splice(i, 1);
        dropped.resolve({ canceled: true });
      }
    }
  }

  function cancelAll() {
    while (queue.length > 0) {
      const dropped = queue.shift();
      dropped.resolve({ canceled: true });
    }
  }

  function watchSender(sender) {
    if (!sender || typeof sender.id !== 'number' || watchedSenders.has(sender.id)) return;
    const senderId = sender.id;
    watchedSenders.add(senderId);
    sender.once?.('destroyed', () => {
      watchedSenders.delete(senderId);
      cancelForSenderId(senderId);
    });
    sender.on?.('did-start-navigation', (_e, _url, _isInPlace, isMainFrame) => {
      if (isMainFrame) cancelForSenderId(senderId);
    });
  }

  function disposeAll() {
    cancelAll();
    sharedNchw = null;
    sharedMasks512 = null;
    sharedFeatures512 = null;
    const sess = inferenceSession;
    inferenceSession = null;
    initPromise = null;
    activeBackend = 'unavailable';
    return sess?.release?.().catch((err) => {
      logger?.warn?.(`[face-parse-ipc] session release failed: ${err?.message || String(err)}`);
    }) || Promise.resolve();
  }

  const electronApp = appArg || (() => { try { return require('electron').app; } catch { return null; } })();
  electronApp?.once?.('will-quit', () => {
    void disposeAll();
  });

  ipcMain.handle('sibcut:face-parse-info', async () => {
    const modelPath = resolveEffectiveModelPath();
    if (!modelPath) {
      activeModelPath = null;
      activeBackend = 'unavailable';
      return { available: false, backend: 'unavailable', modelPath: null };
    }
    const session = await ensureSession();
    return {
      available: Boolean(session),
      backend: session ? activeBackend : 'unavailable',
      modelPath: activeModelPath,
    };
  });

  ipcMain.handle('sibcut:face-parse-run', async (event, payload) => {
    const { bytes, width, height, outW, outH } = validateRunPayload(payload);
    const sender = event?.sender || null;
    watchSender(sender);

    return enqueue(async () => {
      let session = await ensureSession();
      if (!session) {
        throw new Error('Face parsing model is unavailable.');
      }

      const t0 = performance.now();
      sharedNchw = rgbaToModelNchw(bytes, width, height, sharedNchw, MODEL_INPUT_SIZE);
      const execute = async (activeSess) => {
        const inputName = Array.isArray(activeSess?.inputNames) && activeSess.inputNames[0]
          ? activeSess.inputNames[0]
          : 'input';
        const srcTensor = new ort.Tensor('float32', sharedNchw, [1, 3, MODEL_INPUT_SIZE, MODEL_INPUT_SIZE]);
        let out = null;
        try {
          const fetches = getPreferredFetches(activeSess);
          const feeds = { [inputName]: srcTensor };
          out = fetches ? await activeSess.run(feeds, fetches) : await activeSess.run(feeds);
          const outTensor = extractOutputTensor(out, activeSess);
          if (!outTensor?.data) {
            throw new Error('Face parsing inference returned empty output.');
          }
          const needsResize = outW !== MODEL_INPUT_SIZE || outH !== MODEL_INPUT_SIZE;
          const packed = packSoftMasks(
            outTensor.data,
            MODEL_INPUT_SIZE,
            MODEL_INPUT_SIZE,
            needsResize ? { masks: sharedMasks512, features: sharedFeatures512 } : null,
          );
          if (needsResize) {
            sharedMasks512 = packed.masks;
            sharedFeatures512 = packed.features;
            return {
              masks: bilinearResampleRgba(packed.masks, MODEL_INPUT_SIZE, MODEL_INPUT_SIZE, outW, outH),
              features: bilinearResampleRgba(packed.features, MODEL_INPUT_SIZE, MODEL_INPUT_SIZE, outW, outH),
            };
          }
          return packed;
        } finally {
          srcTensor.dispose?.();
          for (const x of Object.values(out || {})) x?.dispose?.();
        }
      };

      let packed;
      try {
        packed = await execute(session);
      } catch (err) {
        if (activeBackend === 'dml') {
          session = await fallbackToCpu(err);
          packed = await execute(session);
        } else {
          throw err;
        }
      }

      const stats = computeStats(packed.masks, packed.features, bytes, width, height, outW, outH);
      return {
        width: outW,
        height: outH,
        masks: packed.masks,
        features: packed.features,
        hasFace: stats.hasFace,
        faceCoverage: stats.faceCoverage,
        hairCoverage: stats.hairCoverage,
        hairLuma: stats.hairLuma,
        faceBox: stats.faceBox,
        backend: activeBackend,
        elapsedMs: performance.now() - t0,
      };
    }, sender);
  });

  return {
    dispose: disposeAll,
    cancelAll,
    cancelForWindow: (win) => {
      const id = win?.webContents?.id;
      if (typeof id === 'number') cancelForSenderId(id);
      else cancelAll();
    },
    getStats: () => ({
      activeBackend,
      activeModelPath,
      queueLength: queue.length,
    }),
  };
}

module.exports = {
  registerFaceParseIpc,
  resolveModelPath,
  validateRunPayload,
  clampOutputSize,
  computeOutputDims,
  rgbaToModelNchw,
  packSoftMasks,
  bilinearResampleRgba,
  computeStats,
  comparePackedOutputs,
  buildProbeInput,
  MODEL_FILENAME,
  MODEL_INPUT_SIZE,
  NUM_CLASSES,
  DEFAULT_OUTPUT_SIZE,
  MIN_OUTPUT_SIZE,
  MAX_OUTPUT_SIZE,
  FACE_COVERAGE_THRESHOLD,
  FACE_BOX_THRESHOLD,
  HAIR_LUMA_MIN_ALPHA,
  DML_CORRECTNESS_MAX_ABS,
  MAX_PENDING_QUEUE,
};
