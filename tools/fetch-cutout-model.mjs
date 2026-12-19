/**
 * Download the offline RVM ResNet50 FP32 cutout model (`rvm_resnet50_fp32.onnx`)
 * into `build/rvm/` (gitignored) for bundling via electron-builder `extraResources`.
 *
 * Usage:
 *   node tools/fetch-cutout-model.mjs [--force] [--verify-only]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT_DIR, 'build', 'rvm');
const MANIFEST_PATH = path.join(OUT_DIR, 'manifest.json');

export const CUTOUT_MODEL = Object.freeze({
  name: 'rvm_resnet50_fp32.onnx',
  url: 'https://github.com/PeterL1n/RobustVideoMatting/releases/download/v1.0.0/rvm_resnet50_fp32.onnx',
  license: 'GPL-3.0',
  minBytes: 100 * 1024 * 1024,
  sha256: '25db300fcb6ee27f941a1b52c97856e8d1f13c7f35817f81a612f89af0e8a85c',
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

function readManifest() {
  if (!fs.existsSync(MANIFEST_PATH)) return {};
  try {
    return JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  } catch {
    return {};
  }
}

function writeManifest(entry) {
  fs.writeFileSync(MANIFEST_PATH, JSON.stringify({
    updatedAt: new Date().toISOString(),
    models: { [CUTOUT_MODEL.name]: entry },
  }, null, 2) + '\n');
}

async function downloadBuffer(url) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`Failed to download ${url} (${res.status} ${res.statusText})`);
  return Buffer.from(await res.arrayBuffer());
}

export async function fetchCutoutModel({ force = false, verifyOnly = false } = {}) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const existing = readManifest()?.models || {};
  const dest = path.join(OUT_DIR, CUTOUT_MODEL.name);
  const hasFile = fs.existsSync(dest);

  if (!force && hasFile) {
    const actualSha = sha256File(dest);
    const stat = fs.statSync(dest);
    if (stat.size >= CUTOUT_MODEL.minBytes && actualSha === CUTOUT_MODEL.sha256) {
      console.log(`${CUTOUT_MODEL.name} already present (${(stat.size / 1048576).toFixed(2)} MiB, sha256 ${actualSha.slice(0, 12)}...).`);
      writeManifest(existing[CUTOUT_MODEL.name] || {
        url: CUTOUT_MODEL.url,
        license: CUTOUT_MODEL.license,
        bytes: stat.size,
        sha256: actualSha,
      });
      return OUT_DIR;
    }
    if (verifyOnly) {
      throw new Error(`${CUTOUT_MODEL.name} verification failed (size=${stat.size}, sha256=${actualSha}, expected=${CUTOUT_MODEL.sha256})`);
    }
  } else if (verifyOnly) {
    throw new Error(`${CUTOUT_MODEL.name} not found at ${dest}`);
  }

  console.log(`Downloading ${CUTOUT_MODEL.name} from ${CUTOUT_MODEL.url}...`);
  const data = await downloadBuffer(CUTOUT_MODEL.url);
  if (data.length < CUTOUT_MODEL.minBytes) {
    throw new Error(`${CUTOUT_MODEL.name} is unexpectedly small (${data.length} bytes < ${CUTOUT_MODEL.minBytes})`);
  }
  const sha256 = sha256Buffer(data);
  if (sha256 !== CUTOUT_MODEL.sha256) {
    throw new Error(`${CUTOUT_MODEL.name} SHA256 mismatch: expected ${CUTOUT_MODEL.sha256}, got ${sha256}`);
  }

  const tmpDest = `${dest}.tmp`;
  fs.writeFileSync(tmpDest, data);
  fs.renameSync(tmpDest, dest);

  writeManifest({
    url: CUTOUT_MODEL.url,
    license: CUTOUT_MODEL.license,
    bytes: data.length,
    sha256,
  });
  console.log(`Saved ${dest} (${(data.length / 1048576).toFixed(2)} MiB, sha256 ${sha256.slice(0, 12)}...).`);
  return OUT_DIR;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = new Set(process.argv.slice(2));
  fetchCutoutModel({
    force: args.has('--force'),
    verifyOnly: args.has('--verify-only'),
  }).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
