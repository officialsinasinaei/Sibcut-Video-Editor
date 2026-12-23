/**
 * Download the offline MIT BiSeNet ResNet18 v2 19-class semantic face parsing
 * model (`resnet18_v2.onnx`) into `build/face-parse/` (gitignored) for bundling
 * via electron-builder `extraResources`.
 *
 * Source: https://github.com/yakhyo/face-parsing (MIT)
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

function writeManifest(manifestPath, entry) {
  fs.writeFileSync(manifestPath, JSON.stringify({
    updatedAt: new Date().toISOString(),
    models: { [FACE_PARSE_MODEL.name]: entry },
  }, null, 2) + '\n');
}

async function downloadBuffer(url) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`Failed to download ${url} (${res.status} ${res.statusText})`);
  return Buffer.from(await res.arrayBuffer());
}

export async function fetchFaceParseModel({
  force = false,
  verifyOnly = false,
  outDir = DEFAULT_OUT_DIR,
} = {}) {
  fs.mkdirSync(outDir, { recursive: true });
  const manifestPath = path.join(outDir, 'manifest.json');
  const existing = readManifest(manifestPath)?.models || {};
  const dest = path.join(outDir, FACE_PARSE_MODEL.name);
  const hasFile = fs.existsSync(dest);

  if (!force && hasFile) {
    const actualSha = sha256File(dest);
    const stat = fs.statSync(dest);
    if (stat.size >= FACE_PARSE_MODEL.minBytes && actualSha === FACE_PARSE_MODEL.sha256) {
      console.log(`${FACE_PARSE_MODEL.name} already present (${(stat.size / 1048576).toFixed(2)} MiB, sha256 ${actualSha.slice(0, 12)}...).`);
      writeManifest(manifestPath, existing[FACE_PARSE_MODEL.name] || {
        url: FACE_PARSE_MODEL.url,
        license: FACE_PARSE_MODEL.license,
        inputSize: FACE_PARSE_MODEL.inputSize,
        classes: FACE_PARSE_MODEL.classes,
        bytes: stat.size,
        sha256: actualSha,
      });
      return outDir;
    }
    if (verifyOnly) {
      throw new Error(`${FACE_PARSE_MODEL.name} verification failed (size=${stat.size}, sha256=${actualSha}, expected=${FACE_PARSE_MODEL.sha256})`);
    }
  } else if (verifyOnly) {
    throw new Error(`${FACE_PARSE_MODEL.name} not found at ${dest}`);
  }

  console.log(`Downloading ${FACE_PARSE_MODEL.name} from ${FACE_PARSE_MODEL.url}...`);
  const data = await downloadBuffer(FACE_PARSE_MODEL.url);
  if (data.length < FACE_PARSE_MODEL.minBytes) {
    throw new Error(`${FACE_PARSE_MODEL.name} is unexpectedly small (${data.length} bytes < ${FACE_PARSE_MODEL.minBytes})`);
  }
  const sha256 = sha256Buffer(data);
  if (sha256 !== FACE_PARSE_MODEL.sha256) {
    throw new Error(`${FACE_PARSE_MODEL.name} SHA256 mismatch: expected ${FACE_PARSE_MODEL.sha256}, got ${sha256}`);
  }

  const tmpDest = `${dest}.tmp`;
  fs.writeFileSync(tmpDest, data);
  fs.renameSync(tmpDest, dest);

  writeManifest(manifestPath, {
    url: FACE_PARSE_MODEL.url,
    license: FACE_PARSE_MODEL.license,
    inputSize: FACE_PARSE_MODEL.inputSize,
    classes: FACE_PARSE_MODEL.classes,
    bytes: data.length,
    sha256,
  });
  console.log(`Saved ${dest} (${(data.length / 1048576).toFixed(2)} MiB, sha256 ${sha256.slice(0, 12)}...).`);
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
