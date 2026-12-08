/**
 * Download and SHA256-verify a pinned Windows x64 `ffmpeg.exe` binary into
 * `build/ffmpeg/ffmpeg.exe` (gitignored) for packaging via electron-builder
 * `extraResources`.
 *
 * Usage:
 *   node tools/fetch-ffmpeg.mjs [--force] [--verify-only]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT_DIR, 'build', 'ffmpeg');
const OUT_EXE = path.join(OUT_DIR, 'ffmpeg.exe');

export const FFMPEG_RELEASE = Object.freeze({
  version: '8.1.4-6-gb017be31ff',
  tag: 'autobuild-2026-12-08-12-40',
  url: 'https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/autobuild-2026-12-08-12-40/ffmpeg-n8.1.4-6-gb017be31ff-win64-gpl-8.1.zip',
  archiveSha256: '7907f0936d686c234912765f8f539d921894dd43200c69a57fb57e82cbfa12a4',
  exeSha256: 'e4f622354ab20661dbdd402c8a84ae9c021f13ab5d3060bb9594b191b7a33381',
});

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

function readCachedManifest() {
  const manifestPath = path.join(OUT_DIR, 'manifest.json');
  if (!fs.existsSync(manifestPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    return null;
  }
}

function writeManifest(exeSha256) {
  const manifestPath = path.join(OUT_DIR, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify({
    version: FFMPEG_RELEASE.version,
    tag: FFMPEG_RELEASE.tag,
    url: FFMPEG_RELEASE.url,
    archiveSha256: FFMPEG_RELEASE.archiveSha256,
    exeSha256,
  }, null, 2) + '\n');
}

function extractFfmpegFromZip(zipPath, destExe) {
  if (process.platform === 'win32') {
    const psScript = [
      'Add-Type -AssemblyName System.IO.Compression.FileSystem;',
      `$zip = [System.IO.Compression.ZipFile]::OpenRead('${zipPath.replace(/'/g, "''")}');`,
      'try {',
      "  $entry = $zip.Entries | Where-Object { $_.FullName -like '*/bin/ffmpeg.exe' } | Select-Object -First 1;",
      "  if (-not $entry) { throw 'bin/ffmpeg.exe not found in archive'; }",
      `  [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, '${destExe.replace(/'/g, "''")}', $true);`,
      '} finally { $zip.Dispose(); }',
    ].join(' ');
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], { stdio: 'inherit' });
    return;
  }
  const tmpExtract = fs.mkdtempSync(path.join(os.tmpdir(), 'sibcut-ffmpeg-extract-'));
  try {
    execFileSync('unzip', ['-q', '-j', zipPath, '*/bin/ffmpeg.exe', '-d', tmpExtract], { stdio: 'inherit' });
    const extracted = path.join(tmpExtract, 'ffmpeg.exe');
    if (!fs.existsSync(extracted)) throw new Error('bin/ffmpeg.exe not found in archive');
    fs.copyFileSync(extracted, destExe);
  } finally {
    fs.rmSync(tmpExtract, { recursive: true, force: true });
  }
}

async function downloadFile(url, destPath) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`Failed to download FFmpeg (${res.status} ${res.statusText})`);
  if (!res.body) throw new Error('Response body missing');
  const fileStream = fs.createWriteStream(destPath);
  const hash = crypto.createHash('sha256');
  const reader = res.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      hash.update(value);
      if (!fileStream.write(value)) {
        await new Promise((resolve) => fileStream.once('drain', resolve));
      }
    }
    await new Promise((resolve, reject) => {
      fileStream.end((err) => (err ? reject(err) : resolve()));
    });
  } catch (err) {
    fileStream.destroy();
    throw err;
  }
  return hash.digest('hex').toLowerCase();
}

export async function fetchFfmpeg({ force = false, verifyOnly = false } = {}) {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  if (!force && fs.existsSync(OUT_EXE)) {
    const actualExeSha = sha256File(OUT_EXE);
    const expectedExeSha = FFMPEG_RELEASE.exeSha256 || readCachedManifest()?.exeSha256;
    if (expectedExeSha && actualExeSha === expectedExeSha) {
      console.log(`ffmpeg.exe already present and SHA256 verified (${actualExeSha.slice(0, 12)}...).`);
      return OUT_EXE;
    }
    if (verifyOnly) {
      throw new Error(`ffmpeg.exe SHA256 mismatch or unverified (actual: ${actualExeSha})`);
    }
  } else if (verifyOnly) {
    throw new Error(`ffmpeg.exe not found at ${OUT_EXE}`);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sibcut-ffmpeg-'));
  const zipPath = path.join(tmpDir, 'ffmpeg.zip');
  try {
    console.log(`Downloading FFmpeg ${FFMPEG_RELEASE.version} from ${FFMPEG_RELEASE.url}...`);
    const actualZipSha = await downloadFile(FFMPEG_RELEASE.url, zipPath);
    if (actualZipSha !== FFMPEG_RELEASE.archiveSha256) {
      throw new Error(`FFmpeg archive SHA256 mismatch: expected ${FFMPEG_RELEASE.archiveSha256}, got ${actualZipSha}`);
    }
    console.log(`Archive SHA256 verified: ${actualZipSha}`);
    extractFfmpegFromZip(zipPath, OUT_EXE);
    const exeSha = sha256File(OUT_EXE);
    if (FFMPEG_RELEASE.exeSha256 && exeSha !== FFMPEG_RELEASE.exeSha256) {
      fs.rmSync(OUT_EXE, { force: true });
      throw new Error(`Extracted ffmpeg.exe SHA256 mismatch: expected ${FFMPEG_RELEASE.exeSha256}, got ${exeSha}`);
    }
    writeManifest(exeSha);
    console.log(`Extracted ${OUT_EXE} (SHA256: ${exeSha})`);
    return OUT_EXE;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = new Set(process.argv.slice(2));
  fetchFfmpeg({
    force: args.has('--force'),
    verifyOnly: args.has('--verify-only'),
  }).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
