'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MODEL_FILENAME = 'resnet18_v2.onnx';
const YUNET_MODEL_FILENAME = 'face_detection_yunet_2023mar.onnx';
const MODEL_INPUT_SIZE = 512;
const YUNET_INPUT_SIZE = 640;
const YUNET_STRIDES = Object.freeze([8, 16, 32]);
const YUNET_SCORE_THRESHOLD = 0.55;
const YUNET_NMS_IOU = 0.35;
const YUNET_MAX_FACES = 3;
const AUTO_ROI_SCALE = 2.1;
const AUTO_ROI_MIN_SIDE = 128;
const AUTO_ROI_SKIP_SQUARE_RATIO = 0.82;
const HAIR_HAT_SUPPRESS = 1.15;
const HAIR_PROB_LOW = 0.35;
const HAIR_PROB_HIGH = 0.65;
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

function resolveYunetModelPath(bisenetModelPath = null) {
  if (process.env.SIBCUT_YUNET_MODEL_PATH && fs.existsSync(process.env.SIBCUT_YUNET_MODEL_PATH)) {
    return path.resolve(process.env.SIBCUT_YUNET_MODEL_PATH);
  }
  const candidates = [];
  if (bisenetModelPath) {
    candidates.push(path.join(path.dirname(bisenetModelPath), YUNET_MODEL_FILENAME));
  }
  candidates.push(
    path.join(__dirname, '..', 'build', 'face-parse', YUNET_MODEL_FILENAME),
    path.join(process.resourcesPath || '', 'models', 'face-parse', YUNET_MODEL_FILENAME),
  );
  return candidates.find((p) => p && fs.existsSync(p)) || null;
}

function clamp01(v) {
  if (!(v > 0)) return 0;
  if (v >= 1) return 1;
  return v;
}

function smoothstep01(edge0, edge1, x) {
  if (x <= edge0) return 0;
  if (x >= edge1) return 1;
  const t = (x - edge0) / (edge1 - edge0);
  return t * t * (3 - 2 * t);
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

function validateDetectPayload(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('Face detect payload must be an object.');
  }
  const { rgba, width, height } = payload;
  if (!Number.isInteger(width) || width <= 0 || width > MAX_INPUT_DIM) {
    throw new Error(`Invalid face detect width: ${width}`);
  }
  if (!Number.isInteger(height) || height <= 0 || height > MAX_INPUT_DIM) {
    throw new Error(`Invalid face detect height: ${height}`);
  }
  const bytes = toByteView(rgba);
  const expectedBytes = width * height * 4;
  if (!bytes || bytes.byteLength !== expectedBytes) {
    throw new Error(
      `Invalid face detect RGBA buffer size: expected ${expectedBytes} bytes, got ${bytes ? bytes.byteLength : 0}.`,
    );
  }
  return { bytes, width, height };
}

function validateRunPayload(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('Face parse payload must be an object.');
  }
  const { rgba, width, height, size, roi } = payload;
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
  const clampedSize = clampOutputSize(size);
  const out = computeOutputDims(width, height, clampedSize);
  return {
    bytes,
    width,
    height,
    size: clampedSize,
    outW: out.width,
    outH: out.height,
    hasCallerRoi: roi !== undefined && roi !== null && roi !== false,
  };
}

function rgbaToYunetLetterboxBgr(rgba, srcW, srcH, out = null, dstSize = YUNET_INPUT_SIZE) {
  const plane = dstSize * dstSize;
  const dst = out && out.length === plane * 3 ? out : new Float32Array(plane * 3);
  dst.fill(0);

  const scale = Math.min(dstSize / srcW, dstSize / srcH);
  const drawW = Math.max(1, Math.min(dstSize, Math.round(srcW * scale)));
  const drawH = Math.max(1, Math.min(dstSize, Math.round(srcH * scale)));
  const padX = Math.floor((dstSize - drawW) * 0.5);
  const padY = Math.floor((dstSize - drawH) * 0.5);
  const gOff = plane;
  const rOff = plane * 2;

  if (srcW === dstSize && srcH === dstSize) {
    for (let i = 0, p = 0; i < plane; i++, p += 4) {
      dst[i] = rgba[p + 2];
      dst[gOff + i] = rgba[p + 1];
      dst[rOff + i] = rgba[p];
    }
    return { input: dst, dstSize, drawW, drawH, padX, padY, scale };
  }

  const invScaleX = srcW / drawW;
  const invScaleY = srcH / drawH;

  for (let dy = 0; dy < drawH; dy++) {
    const sy = Math.max(0, Math.min(srcH - 1, (dy + 0.5) * invScaleY - 0.5));
    const y0 = sy | 0;
    const y1 = y0 + 1 < srcH ? y0 + 1 : y0;
    const wy = sy - y0;
    const wy0 = 1 - wy;
    const row0 = y0 * srcW * 4;
    const row1 = y1 * srcW * 4;
    const dstRow = (padY + dy) * dstSize + padX;

    for (let dx = 0; dx < drawW; dx++) {
      const sx = Math.max(0, Math.min(srcW - 1, (dx + 0.5) * invScaleX - 0.5));
      const x0 = sx | 0;
      const x1 = x0 + 1 < srcW ? x0 + 1 : x0;
      const wx = sx - x0;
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

      const i = dstRow + dx;
      dst[i] = rgba[p00 + 2] * w00 + rgba[p01 + 2] * w01 + rgba[p10 + 2] * w10 + rgba[p11 + 2] * w11;
      dst[gOff + i] = rgba[p00 + 1] * w00 + rgba[p01 + 1] * w01 + rgba[p10 + 1] * w10 + rgba[p11 + 1] * w11;
      dst[rOff + i] = rgba[p00] * w00 + rgba[p01] * w01 + rgba[p10] * w10 + rgba[p11] * w11;
    }
  }

  return { input: dst, dstSize, drawW, drawH, padX, padY, scale };
}

function computeBoxIou(a, b) {
  const ax1 = a[0] + a[2];
  const ay1 = a[1] + a[3];
  const bx1 = b[0] + b[2];
  const by1 = b[1] + b[3];
  const ix0 = Math.max(a[0], b[0]);
  const iy0 = Math.max(a[1], b[1]);
  const ix1 = Math.min(ax1, bx1);
  const iy1 = Math.min(ay1, by1);
  const iw = Math.max(0, ix1 - ix0);
  const ih = Math.max(0, iy1 - iy0);
  const inter = iw * ih;
  if (!(inter > 0)) return 0;
  const union = a[2] * a[3] + b[2] * b[3] - inter;
  return union > 0 ? inter / union : 0;
}

function decodeYunetOutputs(outputs, meta, {
  scoreThreshold = YUNET_SCORE_THRESHOLD,
  nmsIou = YUNET_NMS_IOU,
  maxFaces = YUNET_MAX_FACES,
} = {}) {
  if (!outputs || !meta) return [];
  const { dstSize = YUNET_INPUT_SIZE, drawW, drawH, padX, padY } = meta;
  if (!(drawW > 0) || !(drawH > 0)) return [];

  const candidates = [];
  for (const stride of YUNET_STRIDES) {
    const clsData = outputs[`cls_${stride}`]?.data;
    const objData = outputs[`obj_${stride}`]?.data;
    const bboxData = outputs[`bbox_${stride}`]?.data;
    const kpsData = outputs[`kps_${stride}`]?.data;
    if (!clsData || !objData || !bboxData) continue;

    const cols = Math.floor(dstSize / stride);
    const rows = Math.floor(dstSize / stride);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const idx = r * cols + c;
        const score = Math.sqrt(clamp01(clsData[idx]) * clamp01(objData[idx]));
        if (!(score >= scoreThreshold)) continue;

        const bOff = idx * 4;
        const cx = (c + bboxData[bOff]) * stride;
        const cy = (r + bboxData[bOff + 1]) * stride;
        const bw = Math.exp(bboxData[bOff + 2]) * stride;
        const bh = Math.exp(bboxData[bOff + 3]) * stride;

        const x0 = clamp01((cx - bw * 0.5 - padX) / drawW);
        const y0 = clamp01((cy - bh * 0.5 - padY) / drawH);
        const x1 = clamp01((cx + bw * 0.5 - padX) / drawW);
        const y1 = clamp01((cy + bh * 0.5 - padY) / drawH);
        const w = x1 - x0;
        const h = y1 - y0;
        if (!(w > 0 && h > 0)) continue;

        const kps = [];
        if (kpsData && kpsData.length >= (idx + 1) * 10) {
          const kOff = idx * 10;
          for (let k = 0; k < 5; k++) {
            const kx = (c + kpsData[kOff + k * 2]) * stride;
            const ky = (r + kpsData[kOff + k * 2 + 1]) * stride;
            kps.push([
              clamp01((kx - padX) / drawW),
              clamp01((ky - padY) / drawH),
            ]);
          }
          // Reject upside-down reflections (eye center below mouth center).
          const eyeY = (kps[0][1] + kps[1][1]) * 0.5;
          const mouthY = (kps[3][1] + kps[4][1]) * 0.5;
          if (eyeY > mouthY) continue;
        }

        candidates.push({ box: [x0, y0, w, h], score, kps });
      }
    }
  }

  // Greedy NMS by score descending.
  candidates.sort((a, b) => b.score - a.score);
  const kept = [];
  for (const cand of candidates) {
    let suppressed = false;
    for (const prev of kept) {
      if (computeBoxIou(cand.box, prev.box) > nmsIou) {
        suppressed = true;
        break;
      }
    }
    if (!suppressed) kept.push(cand);
  }

  // Prefer the dominant face: sort by area * score descending and cap at maxFaces.
  kept.sort((a, b) => (b.box[2] * b.box[3] * b.score) - (a.box[2] * a.box[3] * a.score));
  return kept.slice(0, maxFaces);
}

function computeSquareFaceRoi(box, srcW, srcH, scale = AUTO_ROI_SCALE, minSide = AUTO_ROI_MIN_SIDE) {
  const [bx, by, bw, bh] = box;
  const maxDim = Math.min(srcW, srcH);
  const rawSide = Math.round(Math.max(bw * srcW, bh * srcH) * scale);
  const side = Math.max(Math.min(minSide, maxDim), Math.min(maxDim, rawSide));
  const cx = (bx + bw * 0.5) * srcW;
  const cy = (by + bh * 0.48) * srcH;
  const x0 = Math.max(0, Math.min(srcW - side, Math.round(cx - side * 0.5)));
  const y0 = Math.max(0, Math.min(srcH - side, Math.round(cy - side * 0.5)));
  return { x0, y0, side };
}

function cropRgbaSquare(src, srcW, _srcH, x0, y0, side) {
  const dst = new Uint8Array(side * side * 4);
  const rowBytes = side * 4;
  const srcStride = srcW * 4;
  for (let y = 0; y < side; y++) {
    const sStart = (y0 + y) * srcStride + x0 * 4;
    dst.set(src.subarray(sStart, sStart + rowBytes), y * rowBytes);
  }
  return dst;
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
    const hat = expBuf[18] * invSum;
    const rawHair = expBuf[17] * invSum * Math.max(0, 1 - hat * HAIR_HAT_SUPPRESS);
    const hair = rawHair * smoothstep01(HAIR_PROB_LOW, HAIR_PROB_HIGH, rawHair);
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
  yunetModelPath: yunetModelPathOverride = null,
  logger = console,
  probeDml = true,
} = {}) {
  let ort = ortOverride;
  let inferenceSession = null;
  let yunetSession = null;
  let activeBackend = 'unavailable';
  let activeModelPath = null;
  let activeYunetModelPath = null;
  let initPromise = null;
  let yunetInitPromise = null;
  let yunetMutex = Promise.resolve();
  let warnedMissingYunet = false;
  let sharedNchw = null;
  let sharedYunetBgr = null;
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

  function resolveEffectiveYunetModelPath() {
    if (yunetModelPathOverride !== null) {
      return yunetModelPathOverride && fs.existsSync(yunetModelPathOverride) ? yunetModelPathOverride : null;
    }
    return resolveYunetModelPath(resolveEffectiveModelPath());
  }

  async function ensureYunetSession() {
    if (yunetSession) return yunetSession;
    if (!yunetInitPromise) {
      yunetInitPromise = (async () => {
        const yunetPath = resolveEffectiveYunetModelPath();
        activeYunetModelPath = yunetPath;
        if (!yunetPath) {
          if (!warnedMissingYunet) {
            warnedMissingYunet = true;
            logger?.warn?.('[face-parse-ipc] YuNet detector model not found; running full-frame parsing.');
          }
          return null;
        }
        if (!ort) ort = require('onnxruntime-node');
        const cpuThreads = Math.max(2, Math.min(4, os.cpus()?.length || 4));
        const sess = await ort.InferenceSession.create(yunetPath, {
          executionProviders: ['cpu'],
          graphOptimizationLevel: 'all',
          executionMode: 'sequential',
          enableCpuMemArena: true,
          enableMemPattern: true,
          logSeverityLevel: 3,
          intraOpNumThreads: cpuThreads,
          interOpNumThreads: 1,
        });
        yunetSession = sess;
        logger?.info?.(`[face-parse-ipc] YuNet detector ready on cpu (${path.basename(yunetPath)})`);
        return yunetSession;
      })().catch((err) => {
        yunetInitPromise = null;
        logger?.warn?.(`[face-parse-ipc] YuNet init failed: ${err?.message || String(err)}`);
        return null;
      });
    }
    return yunetInitPromise;
  }

  function runYunetOnRgba(bytes, width, height) {
    const task = yunetMutex.then(async () => {
      const t0 = performance.now();
      const session = await ensureYunetSession();
      if (!session) return { faces: [], elapsedMs: 0 };

      const letterbox = rgbaToYunetLetterboxBgr(bytes, width, height, sharedYunetBgr, YUNET_INPUT_SIZE);
      sharedYunetBgr = letterbox.input;
      const inputName = Array.isArray(session?.inputNames) && session.inputNames[0]
        ? session.inputNames[0]
        : 'input';
      const tensor = new ort.Tensor('float32', sharedYunetBgr, [1, 3, YUNET_INPUT_SIZE, YUNET_INPUT_SIZE]);
      let out = null;
      try {
        out = await session.run({ [inputName]: tensor });
        const faces = decodeYunetOutputs(out, letterbox);
        return { faces, elapsedMs: performance.now() - t0 };
      } finally {
        tensor.dispose?.();
        for (const x of Object.values(out || {})) x?.dispose?.();
      }
    });
    yunetMutex = task.catch(() => {});
    return task;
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

  function safeGetSenderId(sender) {
    if (!sender) return null;
    try {
      if (typeof sender.isDestroyed === 'function' && sender.isDestroyed()) return null;
      return typeof sender.id === 'number' ? sender.id : null;
    } catch {
      return null;
    }
  }

  function isSenderDestroyed(sender) {
    if (!sender) return false;
    try {
      return Boolean(sender.isDestroyed?.());
    } catch {
      return true;
    }
  }

  function pump() {
    if (pumping) return;
    pumping = true;
    (async () => {
      try {
        while (queue.length > 0) {
          const item = queue.shift();
          try {
            if (isSenderDestroyed(item.sender)) {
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
    const rawId = safeGetSenderId(sender);
    const senderId = rawId ?? 0;
    return new Promise((resolve, reject) => {
      while (queue.length >= MAX_PENDING_QUEUE) {
        const dropped = queue.shift();
        dropped.resolve({ canceled: true });
      }
      queue.push({ fn, resolve, reject, sender, senderId });
      pump();
    });
  }

  function cancelForSenderId(senderId) {
    for (let i = queue.length - 1; i >= 0; i--) {
      if (queue[i].senderId === senderId) {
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
    const senderId = safeGetSenderId(sender);
    if (senderId === null || watchedSenders.has(senderId)) return;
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
    sharedYunetBgr = null;
    sharedMasks512 = null;
    sharedFeatures512 = null;
    const sess = inferenceSession;
    const detSess = yunetSession;
    inferenceSession = null;
    yunetSession = null;
    initPromise = null;
    yunetInitPromise = null;
    activeBackend = 'unavailable';
    activeYunetModelPath = null;
    const releaseMain = sess?.release?.().catch((err) => {
      logger?.warn?.(`[face-parse-ipc] session release failed: ${err?.message || String(err)}`);
    }) || Promise.resolve();
    const releaseDet = detSess?.release?.().catch((err) => {
      logger?.warn?.(`[face-parse-ipc] YuNet release failed: ${err?.message || String(err)}`);
    }) || Promise.resolve();
    return Promise.all([releaseMain, releaseDet]).then(() => undefined);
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

  ipcMain.handle('sibcut:face-parse-detect', async (_event, payload) => {
    const { bytes, width, height } = validateDetectPayload(payload);
    return runYunetOnRgba(bytes, width, height);
  });

  ipcMain.handle('sibcut:face-parse-run', async (event, payload) => {
    const validated = validateRunPayload(payload);
    const { bytes, width, height, size, hasCallerRoi } = validated;
    let { outW, outH } = validated;
    const sender = event?.sender || null;
    watchSender(sender);

    return enqueue(async () => {
      let session = await ensureSession();
      if (!session) {
        throw new Error('Face parsing model is unavailable.');
      }

      const t0 = performance.now();
      let runBytes = bytes;
      let runW = width;
      let runH = height;
      let roiNorm = [0, 0, 1, 1];
      let cropped = false;

      if (!hasCallerRoi && resolveEffectiveYunetModelPath()) {
        try {
          const detected = await runYunetOnRgba(bytes, width, height);
          const primary = detected.faces?.[0];
          if (primary?.box) {
            const { x0, y0, side } = computeSquareFaceRoi(primary.box, width, height);
            const alreadyCloseSquare = width === height && side >= width * AUTO_ROI_SKIP_SQUARE_RATIO;
            if (!alreadyCloseSquare && side > 0) {
              runBytes = cropRgbaSquare(bytes, width, height, x0, y0, side);
              runW = side;
              runH = side;
              roiNorm = [x0 / width, y0 / height, (x0 + side) / width, (y0 + side) / height];
              outW = size;
              outH = size;
              cropped = true;
            }
          }
        } catch (err) {
          logger?.warn?.(`[face-parse-ipc] auto-ROI detection failed, using full frame: ${err?.message || String(err)}`);
        }
      }

      sharedNchw = rgbaToModelNchw(runBytes, runW, runH, sharedNchw, MODEL_INPUT_SIZE);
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

      const stats = computeStats(packed.masks, packed.features, runBytes, runW, runH, outW, outH);
      const faceBox = stats.faceBox && cropped
        ? [
            roiNorm[0] + stats.faceBox[0] * (roiNorm[2] - roiNorm[0]),
            roiNorm[1] + stats.faceBox[1] * (roiNorm[3] - roiNorm[1]),
            roiNorm[0] + stats.faceBox[2] * (roiNorm[2] - roiNorm[0]),
            roiNorm[1] + stats.faceBox[3] * (roiNorm[3] - roiNorm[1]),
          ]
        : stats.faceBox;
      return {
        width: outW,
        height: outH,
        masks: packed.masks,
        features: packed.features,
        hasFace: stats.hasFace,
        faceCoverage: stats.faceCoverage,
        hairCoverage: stats.hairCoverage,
        hairLuma: stats.hairLuma,
        faceBox,
        roi: roiNorm,
        backend: activeBackend,
        elapsedMs: performance.now() - t0,
      };
    }, sender);
  });

  return {
    dispose: disposeAll,
    cancelAll,
    cancelForWindow: (winOrId) => {
      if (typeof winOrId === 'number' && Number.isFinite(winOrId)) {
        cancelForSenderId(winOrId);
        return;
      }
      if (!winOrId) {
        cancelAll();
        return;
      }
      let id;
      try {
        if (typeof winOrId.isDestroyed !== 'function' || !winOrId.isDestroyed()) {
          id = safeGetSenderId(winOrId.webContents);
        }
      } catch {
        id = undefined;
      }
      if (typeof id === 'number') cancelForSenderId(id);
      else cancelAll();
    },
    getStats: () => ({
      activeBackend,
      activeModelPath,
      activeYunetModelPath,
      queueLength: queue.length,
    }),
  };
}

module.exports = {
  registerFaceParseIpc,
  resolveModelPath,
  resolveYunetModelPath,
  validateDetectPayload,
  validateRunPayload,
  clampOutputSize,
  computeOutputDims,
  rgbaToModelNchw,
  rgbaToYunetLetterboxBgr,
  computeBoxIou,
  decodeYunetOutputs,
  computeSquareFaceRoi,
  cropRgbaSquare,
  packSoftMasks,
  bilinearResampleRgba,
  computeStats,
  comparePackedOutputs,
  buildProbeInput,
  MODEL_FILENAME,
  YUNET_MODEL_FILENAME,
  MODEL_INPUT_SIZE,
  YUNET_INPUT_SIZE,
  YUNET_STRIDES,
  YUNET_SCORE_THRESHOLD,
  YUNET_NMS_IOU,
  YUNET_MAX_FACES,
  AUTO_ROI_SCALE,
  AUTO_ROI_MIN_SIDE,
  HAIR_HAT_SUPPRESS,
  HAIR_PROB_LOW,
  HAIR_PROB_HIGH,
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
