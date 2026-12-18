/**
 * Download and decompress the offline tinyasr models (`fa.tzf`, `en-ru-uk.tzf`,
 * `tinylid.bin`) and Silero VAD (`silero_vad.onnx`) into `build/tinyasr/`
 * (gitignored) for bundling via electron-builder `extraResources`.
 *
 * Usage:
 *   node tools/fetch-tinyasr.mjs [--force] [--verify-only]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT_DIR, 'build', 'tinyasr');
const MANIFEST_PATH = path.join(OUT_DIR, 'manifest.json');

export const TINYASR_MODELS = Object.freeze([
  {
    name: 'fa.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models/fa.tzf.gz',
    expectedMagic: 'TZF',
    minBytes: 10 * 1024 * 1024,
    sha256: 'a80a02ad9ebf8d07b44ab748f7117a76406dab060b4db24d919095e4aab18d8e',
  },
  {
    name: 'en-ru-uk.tzf',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models/en-ru-uk.tzf.gz',
    expectedMagic: 'TZF',
    minBytes: 10 * 1024 * 1024,
    sha256: '78ab8bfdf294829dcc804ec9403283bb9ce4e69483ea59812c49ea5934b7ee69',
  },
  {
    name: 'tinylid.bin',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models/tinylid.bin.gz',
    expectedMagic: 'TLID',
    minBytes: 1024 * 1024,
    sha256: 'fd4535843d26625a3267b5ca269e145007c62188da718672930bb409653e64bc',
  },
  {
    name: 'silero_vad.onnx',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models/silero_vad.onnx.gz',
    expectedMagic: null,
    minBytes: 500 * 1024,
    sha256: 'f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31',
  },
]);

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

function writeManifest(entries) {
  fs.writeFileSync(MANIFEST_PATH, JSON.stringify({
    updatedAt: new Date().toISOString(),
    models: entries,
  }, null, 2) + '\n');
}

function isGzipBuffer(buf) {
  return buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
}

async function downloadBuffer(url) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`Failed to download ${url} (${res.status} ${res.statusText})`);
  return Buffer.from(await res.arrayBuffer());
}

function validateModel(spec, data) {
  if (data.length < spec.minBytes) {
    throw new Error(`${spec.name} is unexpectedly small (${data.length} bytes < ${spec.minBytes})`);
  }
  if (spec.expectedMagic) {
    const head = data.subarray(0, spec.expectedMagic.length).toString('ascii');
    if (head !== spec.expectedMagic) {
      throw new Error(`${spec.name} magic mismatch: expected "${spec.expectedMagic}", got "${head}"`);
    }
  }
}

export async function fetchTinyasr({ force = false, verifyOnly = false } = {}) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const existing = readManifest()?.models || {};
  const nextManifest = {};

  for (const spec of TINYASR_MODELS) {
    const dest = path.join(OUT_DIR, spec.name);
    const hasFile = fs.existsSync(dest);
    if (!force && hasFile) {
      const actualSha = sha256File(dest);
      const stat = fs.statSync(dest);
      const expectedSha = spec.sha256 || existing[spec.name]?.sha256;
      if (stat.size >= spec.minBytes && (!expectedSha || expectedSha === actualSha)) {
        console.log(`${spec.name} already present (${(stat.size / 1048576).toFixed(2)} MiB, sha256 ${actualSha.slice(0, 12)}...).`);
        nextManifest[spec.name] = existing[spec.name] || {
          url: spec.url,
          bytes: stat.size,
          sha256: actualSha,
        };
        continue;
      }
      if (verifyOnly) {
        throw new Error(`${spec.name} verification failed (size=${stat.size}, sha256=${actualSha}, expected=${expectedSha || 'none'})`);
      }
    } else if (verifyOnly) {
      throw new Error(`${spec.name} not found at ${dest}`);
    }

    console.log(`Downloading ${spec.name} from ${spec.url}...`);
    const raw = await downloadBuffer(spec.url);
    const gzSha256 = sha256Buffer(raw);
    const data = isGzipBuffer(raw) ? zlib.gunzipSync(raw) : raw;
    validateModel(spec, data);

    const tmpDest = `${dest}.tmp`;
    fs.writeFileSync(tmpDest, data);
    fs.renameSync(tmpDest, dest);

    const sha256 = sha256Buffer(data);
    if (spec.sha256 && sha256 !== spec.sha256) {
      throw new Error(`${spec.name} SHA256 mismatch: expected ${spec.sha256}, got ${sha256}`);
    }
    nextManifest[spec.name] = {
      url: spec.url,
      gzBytes: raw.length,
      gzSha256,
      bytes: data.length,
      sha256,
    };
    console.log(`Saved ${dest} (${(data.length / 1048576).toFixed(2)} MiB, sha256 ${sha256.slice(0, 12)}...).`);
  }

  writeManifest(nextManifest);
  return OUT_DIR;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = new Set(process.argv.slice(2));
  fetchTinyasr({
    force: args.has('--force'),
    verifyOnly: args.has('--verify-only'),
  }).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
