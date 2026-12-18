/**
 * Portable architecture benchmark suite for Sibcut Video Studio.
 * Measures:
 *  1. Temporal matte stabilization (`stabilizeBytes` 512x512 scrolling vs static frames).
 *  2. PlayheadCache eviction & budget enforcement at 2,000 entries.
 *  3. Desktop streaming `fingerprintPath` + 64 KB ranged read vs full-file read.
 *  4. Timeline canvas signature skip throughput.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { stabilizeBytes } from '../src/model/cutout.js';
import { pickPlayheadEvictKey, PlayheadIndex } from '../src/engine/playhead-cache.js';

const JSON_OUT = process.argv.includes('--json');

function makeSyntheticFrames(w, h) {
  const n = w * h;
  const f1 = new Uint8Array(n);
  const f2 = new Uint8Array(n);
  for (let y = 100; y < 400; y++) {
    for (let x = 150; x < 350; x++) f1[y * w + x] = 240;
    for (let x = 158; x < 358; x++) f2[y * w + x] = 240;
  }
  return { f1, f2 };
}

function benchStabilize() {
  const w = 512;
  const h = 512;
  const { f1, f2 } = makeSyntheticFrames(w, h);
  const work = new Uint8Array(w * h);

  // Warmup
  for (let i = 0; i < 8; i++) {
    work.set(f2);
    stabilizeBytes(work, f1, 70, w, h);
  }

  const iters = 60;
  let movingMs = 0;
  for (let i = 0; i < iters; i++) {
    work.set(f2);
    const t0 = performance.now();
    stabilizeBytes(work, f1, 70, w, h);
    movingMs += performance.now() - t0;
  }

  const t2 = performance.now();
  for (let i = 0; i < iters; i++) stabilizeBytes(work, work, 70, w, h);
  const t3 = performance.now();

  return {
    movingFrameMs: Number((movingMs / iters).toFixed(4)),
    identicalFrameMs: Number(((t3 - t2) / iters).toFixed(4)),
  };
}

function benchPlayheadCacheEvict() {
  const map = new Map();
  for (let i = 0; i < 2000; i++) {
    map.set(`assetA|${i}`, { assetId: 'assetA', frameIdx: i });
  }
  const t0 = performance.now();
  for (let i = 0; i < 500; i++) {
    pickPlayheadEvictKey(map, {
      keepKey: 'assetA|500',
      playheadId: 'assetA',
      playheadFrameIdx: 500,
      protectedRadius: 48,
    });
  }
  const t1 = performance.now();
  return {
    entries: map.size,
    pickPerCallMs: Number(((t1 - t0) / 500).toFixed(4)),
  };
}

function benchPlayheadIndexEvict() {
  const index = new PlayheadIndex();
  for (let i = 0; i < 2000; i++) {
    index.add(`assetA|${i}`, 'assetA', i);
  }
  const t0 = performance.now();
  for (let i = 0; i < 500; i++) {
    index.pickEvictKey({
      keepKey: 'assetA|500',
      playheadId: 'assetA',
      playheadFrameIdx: 500,
      protectedRadius: 48,
    });
  }
  const t1 = performance.now();
  return {
    entries: index.size,
    pickPerCallMs: Number(((t1 - t0) / 500).toFixed(4)),
  };
}

function benchStructSigFnv() {
  const assets = {};
  for (let i = 0; i < 40; i++) {
    assets[`asset_${i}`] = { id: `asset_${i}`, hash: `h_${i}_abcdef123456`, sourcePath: `/media/clip_${i}.mp4`, duration: 10e6 + i };
  }
  const clips = [];
  for (let i = 0; i < 80; i++) {
    clips.push({ id: `c_${i}`, type: 'video', assetId: `asset_${i % 40}`, start: i * 1e6, duration: 1e6, in: 0, speed: 1 });
  }
  const oldSig = () => {
    let sig = '1920x1080@30;';
    for (const id of Object.keys(assets).sort()) {
      const a = assets[id];
      sig += `A:${id}:${a.hash}:${a.sourcePath}:${a.duration};`;
    }
    for (const c of clips) sig += `${c.id},${c.type},0,${c.assetId},${c.start},${c.duration},0,1,0,0,,,,;`;
    return sig;
  };
  const fnvMix = (h, v) => Math.imul((h ^ v) | 0, 0x01000193) >>> 0;
  const fnvStr = (h, s) => {
    h = fnvMix(h, s.length);
    for (let i = 0; i < s.length; i++) h = fnvMix(h, s.charCodeAt(i));
    return h;
  };
  const newSig = () => {
    let h1 = 0x811c9dc5;
    let xorA = 0;
    let sumA = 0;
    for (const id in assets) {
      const a = assets[id];
      let ah = fnvStr(0x811c9dc5, id);
      ah = fnvStr(ah, a.hash);
      ah = fnvStr(ah, a.sourcePath);
      ah = fnvMix(ah, a.duration | 0);
      xorA ^= ah;
      sumA = (sumA + ah) | 0;
    }
    h1 = fnvMix(fnvMix(h1, xorA), sumA);
    for (let i = 0; i < clips.length; i++) {
      const c = clips[i];
      h1 = fnvMix(fnvMix(fnvStr(fnvStr(h1, c.id), c.assetId), c.start | 0), c.duration | 0);
    }
    return h1 >>> 0;
  };
  const iters = 2000;
  const t0 = performance.now();
  for (let i = 0; i < iters; i++) oldSig();
  const t1 = performance.now();
  const t2 = performance.now();
  for (let i = 0; i < iters; i++) newSig();
  const t3 = performance.now();
  return {
    legacyStringSortMs: Number(((t1 - t0) / iters).toFixed(4)),
    fnvRollingMs: Number(((t3 - t2) / iters).toFixed(4)),
  };
}

function benchStreamingMedia() {
  const tmp = path.join(os.tmpdir(), `sibcut-bench-${process.pid}.bin`);
  const payload = Buffer.alloc(16 * 1024 * 1024, 0xab); // 16 MB representative video segment
  fs.writeFileSync(tmp, payload);
  try {
    // Baseline full RAM copy (old importPath / readFile behavior)
    const fullTimes = [];
    let fullAllocBytes = 0;
    for (let i = 0; i < 10; i++) {
      const t0 = performance.now();
      const buf = fs.readFileSync(tmp);
      const h = crypto.createHash('sha256').update(buf).digest('hex');
      void h;
      fullAllocBytes = buf.byteLength;
      fullTimes.push(performance.now() - t0);
    }

    // Streamed fingerprint + 64 KB range read (new desktop seam behavior)
    const streamTimes = [];
    let rangeAllocBytes = 0;
    const SLICE = 1024 * 1024;
    const offsets = [0, Math.floor((payload.byteLength - SLICE) / 2), Math.max(0, payload.byteLength - SLICE)];
    const rangeBuf = Buffer.allocUnsafe(64 * 1024);
    const sliceBuf = Buffer.allocUnsafe(SLICE);

    for (let i = 0; i < 10; i++) {
      const t0 = performance.now();
      const fd = fs.openSync(tmp, 'r');
      const st = fs.fstatSync(fd);
      const hash = crypto.createHash('sha256');
      const hdr = Buffer.allocUnsafe(8);
      hdr.writeBigUInt64LE(BigInt(st.size));
      hash.update(hdr);
      for (const off of offsets) {
        const bytesRead = fs.readSync(fd, sliceBuf, 0, Math.min(SLICE, st.size - off), off);
        hash.update(sliceBuf.subarray(0, bytesRead));
      }
      hash.digest('hex');
      rangeAllocBytes = fs.readSync(fd, rangeBuf, 0, 64 * 1024, 0);
      fs.closeSync(fd);
      streamTimes.push(performance.now() - t0);
    }

    const avg = (arr) => Number((arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(3));
    return {
      fixtureMB: Number((payload.byteLength / (1024 * 1024)).toFixed(1)),
      fullCopyMs: avg(fullTimes),
      fullCopyAllocBytes: fullAllocBytes,
      streamedFingerprintAndRangeMs: avg(streamTimes),
      rangeAllocBytes,
      memoryReductionX: Number((fullAllocBytes / Math.max(1, rangeAllocBytes)).toFixed(1)),
    };
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

const report = {
  stabilize512: benchStabilize(),
  playheadCacheEvict: benchPlayheadCacheEvict(),
  playheadIndexEvict: benchPlayheadIndexEvict(),
  structSigHash: benchStructSigFnv(),
  desktopMediaStreaming16MB: benchStreamingMedia(),
};

if (JSON_OUT) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log('=== Sibcut Architecture Benchmarks ===');
  console.log(report);
}
