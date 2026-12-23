import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const {
  MODEL_FILENAME,
  DEFAULT_SAMPLE_RATE,
  resolveModelPath,
  parseOnnxMetadata,
  buildInitialStateFromMetadata,
  createBluesteinFft,
  makeVorbisWindow,
  resampleChannel,
  fitLength,
  readCacheEntry,
  writeCacheEntry,
  registerDenoiseIpc,
} = require('../electron/denoise-ipc.cjs');

const tempDirs = [];
function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sibcut-denoise-test-'));
  tempDirs.push(dir);
  return dir;
}

function createFakeIpcMain() {
  const handlers = new Map();
  return {
    handle(channel, fn) {
      handlers.set(channel, fn);
    },
    invoke(channel, event, ...args) {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`No handler for ${channel}`);
      return fn(event, ...args);
    },
  };
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('denoise-ipc DSP helpers', () => {
  it('computes a Princen-Bradley Vorbis window', () => {
    const winLen = 960;
    const hop = winLen / 2;
    const win = makeVorbisWindow(winLen);
    expect(win.length).toBe(winLen);
    for (let i = 0; i < hop; i++) {
      expect(win[i] * win[i] + win[i + hop] * win[i + hop]).toBeCloseTo(1, 5);
    }
  });

  it('round-trips Bluestein rfft/irfft accurately for n_fft=960', () => {
    const n = 960;
    const fft = createBluesteinFft(n);
    const input = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      input[i] = 0.6 * Math.sin((2 * Math.PI * 17 * i) / n) + 0.3 * Math.cos((2 * Math.PI * 43 * i) / n);
    }
    const re = new Float64Array(fft.freqBins);
    const im = new Float64Array(fft.freqBins);
    const out = new Float64Array(n);
    fft.rfft(input, re, im);
    fft.irfft(re, im, out);

    let maxErr = 0;
    for (let i = 0; i < n; i++) {
      const err = Math.abs(input[i] - out[i]);
      if (err > maxErr) maxErr = err;
    }
    expect(maxErr).toBeLessThan(1e-6);
  });

  it('resamples 44.1 kHz to 48 kHz and back preserving length and signal energy', () => {
    const srIn = 44100;
    const frames = 4410; // 100 ms
    const src = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      src[i] = Math.sin((2 * Math.PI * 440 * i) / srIn);
    }
    const up = resampleChannel(src, srIn, 48000);
    expect(up.length).toBe(4800);
    const back = fitLength(resampleChannel(up, 48000, srIn), frames);
    expect(back.length).toBe(frames);

    // Check interior samples (away from boundary transient) match closely.
    let maxErr = 0;
    for (let i = 400; i < frames - 400; i++) {
      const err = Math.abs(src[i] - back[i]);
      if (err > maxErr) maxErr = err;
    }
    expect(maxErr).toBeLessThan(0.05);
  });

  it('writes, reads, and safely rejects corrupt disk cache entries', () => {
    const dir = makeTempDir();
    const pcm = new Float32Array([0.1, -0.2, 0.3, -0.4, 0.5, -0.6]);
    writeCacheEntry(dir, 'clip-a:v1', pcm, 48000, 2);

    const hit = readCacheEntry(dir, 'clip-a:v1');
    expect(hit.found).toBe(true);
    expect(hit.sampleRate).toBe(48000);
    expect(hit.channels).toBe(2);
    expect(hit.pcm.length).toBe(pcm.length);
    for (let i = 0; i < pcm.length; i++) {
      expect(hit.pcm[i]).toBeCloseTo(pcm[i], 6);
    }

    expect(readCacheEntry(dir, 'missing-key')).toEqual({ found: false });

    const corrupt = fs.readdirSync(dir).find((f) => f.endsWith('.dfdn'));
    fs.writeFileSync(path.join(dir, corrupt), Buffer.from('BAD!'));
    expect(readCacheEntry(dir, 'clip-a:v1')).toEqual({ found: false });
  });
});

describe('denoise-ipc metadata & IPC contract', () => {
  const modelPath = resolveModelPath();

  it.skipIf(!modelPath)('parses ONNX metadata_props and initializes state tensor', () => {
    const meta = parseOnnxMetadata(modelPath);
    expect(meta.profile).toBe('dpdfnet2_48khz_hr');
    expect(Number(meta.sample_rate)).toBe(48000);
    expect(Number(meta.n_fft)).toBe(960);
    expect(Number(meta.hop_length)).toBe(480);
    expect(Number(meta.freq_bins)).toBe(481);

    const initState = buildInitialStateFromMetadata(meta);
    expect(initState.length).toBe(Number(meta.state_size));
    expect(Number.isFinite(initState[0])).toBe(true);
    expect(initState[0]).not.toBe(0);
  });

  it.skipIf(!modelPath)('runs real ONNX inference, caches result on disk, emits progress, and supports cancel', () => {
    const cacheDir = makeTempDir();
    const script = `
      const assert = require('node:assert/strict');
      const { registerDenoiseIpc, MODEL_FILENAME, DEFAULT_SAMPLE_RATE } = require(${JSON.stringify(path.resolve('electron/denoise-ipc.cjs'))});
      const cacheDir = ${JSON.stringify(cacheDir)};
      const handlers = new Map();
      const ipcMain = {
        handle(ch, fn) { handlers.set(ch, fn); },
        invoke(ch, ev, ...args) { return handlers.get(ch)(ev, ...args); },
      };
      const progressEvents = [];
      const fakeEvent = {
        sender: {
          isDestroyed: () => false,
          send: (ch, payload) => { if (ch === 'sibcut:denoise-progress') progressEvents.push(payload); },
        },
      };
      (async () => {
        const controller = registerDenoiseIpc({
          ipcMain,
          app: { getPath: () => cacheDir, once: () => {} },
          cacheDir,
          logger: { info: () => {}, warn: () => {} },
        });
        try {
          const status = await ipcMain.invoke('sibcut:denoise-status', fakeEvent);
          assert.equal(status.available, true);
          assert.equal(status.model, MODEL_FILENAME);
          assert.equal(status.sampleRate, DEFAULT_SAMPLE_RATE);
          assert.deepEqual(status.missing, []);

          const frames = 3840;
          const channels = 2;
          const pcm = new Float32Array(frames * channels);
          for (let i = 0; i < frames; i++) {
            const s = 0.2 * Math.sin((2 * Math.PI * 300 * i) / 48000) + 0.05 * Math.sin(i * 1.7);
            pcm[i * 2] = s;
            pcm[i * 2 + 1] = s * 0.8;
          }

          const key = 'smoke-stereo-clip-v1';
          assert.deepEqual(await ipcMain.invoke('sibcut:denoise-get-cached', fakeEvent, key), { found: false });

          const res1 = await ipcMain.invoke('sibcut:denoise-process', fakeEvent, {
            jobId: 'job-1', cacheKey: key, pcm, sampleRate: 48000, channels,
          });
          assert.equal(res1.cached, false);
          assert.equal(res1.sampleRate, 48000);
          assert.equal(res1.channels, 2);
          assert.equal(res1.pcm.length, pcm.length);
          assert.equal(res1.pcm.every((v) => Number.isFinite(v)), true);
          assert.ok(progressEvents.length > 0);
          assert.equal(progressEvents[progressEvents.length - 1].progress, 1);

          const cached = await ipcMain.invoke('sibcut:denoise-get-cached', fakeEvent, key);
          assert.equal(cached.found, true);
          assert.equal(cached.pcm.length, pcm.length);

          const res2 = await ipcMain.invoke('sibcut:denoise-process', fakeEvent, {
            jobId: 'job-2', cacheKey: key, pcm, sampleRate: 48000, channels,
          });
          assert.equal(res2.cached, true);
          assert.equal(res2.pcm.length, pcm.length);

          const cancelled = await ipcMain.invoke('sibcut:denoise-cancel', fakeEvent, 'job-3');
          assert.equal(cancelled, true);
          let threwCancel = false;
          try {
            await ipcMain.invoke('sibcut:denoise-process', fakeEvent, {
              jobId: 'job-3', cacheKey: 'should-not-write', pcm, sampleRate: 48000, channels,
            });
          } catch (err) {
            threwCancel = /canceled/i.test(String(err));
          }
          assert.equal(threwCancel, true);
          assert.deepEqual(await ipcMain.invoke('sibcut:denoise-get-cached', fakeEvent, 'should-not-write'), { found: false });
        } finally {
          await controller.dispose();
        }
      })().catch((err) => { console.error(err); process.exit(1); });
    `;
    execFileSync(process.execPath, ['-e', script], { stdio: 'inherit', timeout: 30000 });
  }, 30000);
});
