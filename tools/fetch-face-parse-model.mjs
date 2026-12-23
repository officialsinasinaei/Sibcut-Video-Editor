/**
 * Download the offline MIT face-parsing models into `build/face-parse/`
 * (gitignored) for bundling via electron-builder `extraResources`:
 *   - `resnet18_v2.onnx` (BiSeNet ResNet18 v2 19-class semantic face parsing)
 *   - `face_detection_yunet_2023mar.onnx` (OpenCV YuNet face detector for ROI cropping)
 *
 * Sources:
 *   - https://github.com/yakhyo/face-parsing (MIT)
 *   - https://github.com/opencv/opencv_zoo (MIT)
 *
 * Usage:
 *   node tools/fetch-face-parse-model.mjs [--force] [--verify-only]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_OUT_DIR = path.join(ROOT_DIR, 'build', 'face-parse');

export const FACE_PARSE_MODEL = Object.freeze({
  name: 'resnet18_v2.onnx',
  url: 'https://github.com/yakhyo/face-parsing/releases/download/weights/resnet18_v2.onnx',
  license: 'MIT',
  inputSize: 512,
  classes: 19,
  bytes: 53374205,
  minBytes: 40 * 1024 * 1024,
  sha256: 'e2be78c67f667d59d2ab4a21071b00954824c4c3b329dd92593afd319dd70a16',
});

export const YUNET_MODEL = Object.freeze({
  name: 'face_detection_yunet_2023mar.onnx',
  url: 'https://github.com/opencv/opencv_zoo/raw/main/models/face_detection_yunet/face_detection_yunet_2023mar.onnx',
  license: 'MIT',
  inputSize: 640,
  bytes: 232589,
  minBytes: 150 * 1024,
  sha256: '8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4',
});

export const FACE_PARSE_MODELS = Object.freeze([FACE_PARSE_MODEL, YUNET_MODEL]);

export function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex').toLowerCase();
}

export function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.allocUnsafe(1024 * 1024);
  try {
    let bytesRead;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex').toLowerCase();
}

function readManifest(manifestPath) {
  if (!fs.existsSync(manifestPath)) return {};
  try {
    return JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    return {};
  }
}

function writeManifest(manifestPath, models) {
  fs.writeFileSync(manifestPath, JSON.stringify({
    updatedAt: new Date().toISOString(),
    models,
  }, null, 2) + '\n');
}

function buildManifestEntry(model, bytes, sha256) {
  const entry = {
    url: model.url,
    license: model.license,
    inputSize: model.inputSize,
    bytes,
    sha256,
  };
  if (typeof model.classes === 'number') entry.classes = model.classes;
  return entry;
}

async function downloadBuffer(url) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`Failed to download ${url} (${res.status} ${res.statusText})`);
  return Buffer.from(await res.arrayBuffer());
}

async function fetchSingleModel(model, { force, verifyOnly, outDir, existing }) {
  const dest = path.join(outDir, model.name);
  const hasFile = fs.existsSync(dest);

  if (!force && hasFile) {
    const actualSha = sha256File(dest);
    const stat = fs.statSync(dest);
    if (stat.size >= model.minBytes && actualSha === model.sha256) {
      const sizeLabel = stat.size >= 1048576
        ? `${(stat.size / 1048576).toFixed(2)} MiB`
        : `${(stat.size / 1024).toFixed(1)} KiB`;
      console.log(`${model.name} already present (${sizeLabel}, sha256 ${actualSha.slice(0, 12)}...).`);
      return existing[model.name] || buildManifestEntry(model, stat.size, actualSha);
    }
    if (verifyOnly) {
      throw new Error(`${model.name} verification failed (size=${stat.size}, sha256=${actualSha}, expected=${model.sha256})`);
    }
  } else if (verifyOnly) {
    throw new Error(`${model.name} not found at ${dest}`);
  }

  console.log(`Downloading ${model.name} from ${model.url}...`);
  const data = await downloadBuffer(model.url);
  if (data.length < model.minBytes) {
    throw new Error(`${model.name} is unexpectedly small (${data.length} bytes < ${model.minBytes})`);
  }
  const sha256 = sha256Buffer(data);
  if (sha256 !== model.sha256) {
    throw new Error(`${model.name} SHA256 mismatch: expected ${model.sha256}, got ${sha256}`);
  }

  const tmpDest = `${dest}.tmp`;
  fs.writeFileSync(tmpDest, data);
  fs.renameSync(tmpDest, dest);

  const sizeLabel = data.length >= 1048576
    ? `${(data.length / 1048576).toFixed(2)} MiB`
    : `${(data.length / 1024).toFixed(1)} KiB`;
  console.log(`Saved ${dest} (${sizeLabel}, sha256 ${sha256.slice(0, 12)}...).`);
  return buildManifestEntry(model, data.length, sha256);
}

export async function fetchFaceParseModel({
  force = false,
  verifyOnly = false,
  outDir = DEFAULT_OUT_DIR,
} = {}) {
  fs.mkdirSync(outDir, { recursive: true });
  const manifestPath = path.join(outDir, 'manifest.json');
  const existing = readManifest(manifestPath)?.models || {};
  const nextModels = {};

  for (const model of FACE_PARSE_MODELS) {
    nextModels[model.name] = await fetchSingleModel(model, { force, verifyOnly, outDir, existing });
  }

  writeManifest(manifestPath, nextModels);
  return outDir;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = new Set(process.argv.slice(2));
  fetchFaceParseModel({
    force: args.has('--force'),
    verifyOnly: args.has('--verify-only'),
  }).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
