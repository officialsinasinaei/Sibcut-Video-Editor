/**
 * Download the offline Apache-2.0 DPDFNet 48 kHz FP32 speech enhancement model
 * (`dpdfnet2_48khz_hr.onnx`) into `build/dpdfnet/` (gitignored) for bundling
 * via electron-builder `extraResources`.
 *
 * Source: https://huggingface.co/Ceva-IP/DPDFNet (Apache-2.0)
 * Optimized/benchmarked context: https://github.com/suyash-singh101/fast-dpdfnet
 *
 * Usage:
 *   node tools/fetch-dpdfnet.mjs [--force] [--verify-only]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT_DIR, 'build', 'dpdfnet');
const MANIFEST_PATH = path.join(OUT_DIR, 'manifest.json');

export const DPDFNET_MODEL = Object.freeze({
  name: 'dpdfnet2_48khz_hr.onnx',
  url: 'https://huggingface.co/Ceva-IP/DPDFNet/resolve/main/onnx/dpdfnet2_48khz_hr.onnx',
  license: 'Apache-2.0',
  sampleRate: 48000,
  minBytes: 8 * 1024 * 1024,
  sha256: '7f0575a5cec0ba4ffd8f8bd657e06d007e4ccdd955d76faab922b9d3291dc14b',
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
    models: { [DPDFNET_MODEL.name]: entry },
  }, null, 2) + '\n');
}

async function downloadBuffer(url) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`Failed to download ${url} (${res.status} ${res.statusText})`);
  return Buffer.from(await res.arrayBuffer());
}

export async function fetchDpdfnetModel({ force = false, verifyOnly = false } = {}) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const existing = readManifest()?.models || {};
  const dest = path.join(OUT_DIR, DPDFNET_MODEL.name);
  const hasFile = fs.existsSync(dest);

  if (!force && hasFile) {
    const actualSha = sha256File(dest);
    const stat = fs.statSync(dest);
    if (stat.size >= DPDFNET_MODEL.minBytes && actualSha === DPDFNET_MODEL.sha256) {
      console.log(`${DPDFNET_MODEL.name} already present (${(stat.size / 1048576).toFixed(2)} MiB, sha256 ${actualSha.slice(0, 12)}...).`);
      writeManifest(existing[DPDFNET_MODEL.name] || {
        url: DPDFNET_MODEL.url,
        license: DPDFNET_MODEL.license,
        sampleRate: DPDFNET_MODEL.sampleRate,
        bytes: stat.size,
        sha256: actualSha,
      });
      return OUT_DIR;
    }
    if (verifyOnly) {
      throw new Error(`${DPDFNET_MODEL.name} verification failed (size=${stat.size}, sha256=${actualSha}, expected=${DPDFNET_MODEL.sha256})`);
    }
  } else if (verifyOnly) {
    throw new Error(`${DPDFNET_MODEL.name} not found at ${dest}`);
  }

  console.log(`Downloading ${DPDFNET_MODEL.name} from ${DPDFNET_MODEL.url}...`);
  const data = await downloadBuffer(DPDFNET_MODEL.url);
  if (data.length < DPDFNET_MODEL.minBytes) {
    throw new Error(`${DPDFNET_MODEL.name} is unexpectedly small (${data.length} bytes < ${DPDFNET_MODEL.minBytes})`);
  }
  const sha256 = sha256Buffer(data);
  if (sha256 !== DPDFNET_MODEL.sha256) {
    throw new Error(`${DPDFNET_MODEL.name} SHA256 mismatch: expected ${DPDFNET_MODEL.sha256}, got ${sha256}`);
  }

  const tmpDest = `${dest}.tmp`;
  fs.writeFileSync(tmpDest, data);
  fs.renameSync(tmpDest, dest);

  writeManifest({
    url: DPDFNET_MODEL.url,
    license: DPDFNET_MODEL.license,
    sampleRate: DPDFNET_MODEL.sampleRate,
    bytes: data.length,
    sha256,
  });
  console.log(`Saved ${dest} (${(data.length / 1048576).toFixed(2)} MiB, sha256 ${sha256.slice(0, 12)}...).`);
  return OUT_DIR;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = new Set(process.argv.slice(2));
  fetchDpdfnetModel({
    force: args.has('--force'),
    verifyOnly: args.has('--verify-only'),
  }).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
