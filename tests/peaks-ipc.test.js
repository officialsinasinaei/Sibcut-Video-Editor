import { EventEmitter } from 'node:events';
import path from 'node:path';
import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const {
  normalizePeaksRequest,
  buildFfmpegPeaksArgs,
  isNoAudioStreamError,
  createStreamingPeaksAccumulator,
  createPeaksHandlers,
} = require('../electron/peaks-ipc.cjs');

function encodeS16LE(samples) {
  const buf = Buffer.allocUnsafe(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    buf.writeInt16LE(samples[i], i * 2);
  }
  return buf;
}

function makeFakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = vi.fn(() => {
    queueMicrotask(() => child.emit('close', null));
  });
  return child;
}

describe('peaks-ipc helpers', () => {
  it('validates absolute safe source paths and clamps rate', () => {
    const abs = path.resolve('sample.mp4');
    expect(normalizePeaksRequest({ sourcePath: abs })).toEqual({ sourcePath: abs, rate: 100 });
    expect(normalizePeaksRequest({ sourcePath: abs, rate: 0 })).toEqual({ sourcePath: abs, rate: 100 });
    expect(normalizePeaksRequest({ sourcePath: abs, rate: 99999 })).toEqual({ sourcePath: abs, rate: 1000 });
    expect(normalizePeaksRequest({ sourcePath: 'relative.mp4' })).toBeNull();
    expect(normalizePeaksRequest({ sourcePath: '\\\\.\\PhysicalDrive0' })).toBeNull();
    expect(normalizePeaksRequest({ sourcePath: `${abs}\0bad` })).toBeNull();
    expect(normalizePeaksRequest({})).toBeNull();
  });

  it('builds streaming s16le mono ffmpeg args', () => {
    const args = buildFfmpegPeaksArgs('C:\\media\\clip.mp4', 8000);
    expect(args).toContain('-vn');
    expect(args).toContain('-ac');
    expect(args[args.indexOf('-ac') + 1]).toBe('1');
    expect(args).toContain('-ar');
    expect(args[args.indexOf('-ar') + 1]).toBe('8000');
    expect(args).toContain('-f');
    expect(args[args.indexOf('-f') + 1]).toBe('s16le');
    expect(args.at(-1)).toBe('pipe:1');
  });

  it('recognizes no-audio-stream ffmpeg messages', () => {
    expect(isNoAudioStreamError('Output file #0 does not contain any stream')).toBe(true);
    expect(isNoAudioStreamError("Stream map '0:a:0' matches no streams.")).toBe(true);
    expect(isNoAudioStreamError('Permission denied')).toBe(false);
  });

  it('accumulates streaming PCM accurately even across odd chunk splits', () => {
    // 100 buckets/s at 8000 Hz => 80 samples/bucket. Build 2 full buckets + 1 partial bucket (20 samples).
    const samples = new Array(180).fill(0);
    for (let i = 0; i < 80; i++) samples[i] = i % 2 === 0 ? 16384 : -16384; // +/-0.5, rms 0.5
    for (let i = 80; i < 160; i++) samples[i] = 0; // silence
    for (let i = 160; i < 180; i++) samples[i] = 32767; // ~+1.0
    const raw = encodeS16LE(samples);

    const acc = createStreamingPeaksAccumulator({ rate: 100, sampleRate: 8000 });
    // Feed in odd-sized chunks to test 1-byte carry handling.
    for (let off = 0; off < raw.length; off += 3) {
      acc.push(raw.subarray(off, Math.min(raw.length, off + 3)));
    }
    const res = acc.finish();
    expect(res.rate).toBe(100);
    expect(res.data).toHaveLength(6);
    expect(res.rms).toHaveLength(3);
    expect(res.duration).toBeCloseTo(180 / 8000, 6);
    expect(res.data[0]).toBeCloseTo(-0.5, 4);
    expect(res.data[1]).toBeCloseTo(0.5, 4);
    expect(res.rms[0]).toBeCloseTo(0.5, 4);
    expect(res.data[2]).toBe(0);
    expect(res.data[3]).toBe(0);
    expect(res.rms[1]).toBe(0);
    expect(res.data[4]).toBeCloseTo(32767 / 32768, 4);
    expect(res.data[5]).toBeCloseTo(32767 / 32768, 4);
    expect(res.rms[2]).toBeCloseTo(32767 / 32768, 4);
  });
});

describe('createPeaksHandlers', () => {
  const allowedPath = path.resolve('allowed-video.mp4');
  const blockedPath = path.resolve('blocked-video.mp4');

  it('rejects disallowed paths without spawning ffmpeg', async () => {
    const spawn = vi.fn();
    const handlers = createPeaksHandlers({
      isPathAllowed: (p) => p === allowedPath,
      stat: async () => ({ isFile: () => true, size: 100, mtimeMs: 1000 }),
      spawn,
    });
    const res = await handlers.extractPeaks({}, { sourcePath: blockedPath, rate: 100 });
    expect(res.data).toHaveLength(0);
    expect(res.rms).toHaveLength(0);
    expect(res.duration).toBe(0);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('returns empty peaks silently when video has no audio stream', async () => {
    const warn = vi.fn();
    const spawn = vi.fn(() => {
      const child = makeFakeChild();
      queueMicrotask(() => {
        child.stderr.emit('data', Buffer.from("Stream map '0:a:0' matches no streams.\n"));
        child.emit('close', 234);
      });
      return child;
    });
    const handlers = createPeaksHandlers({
      isPathAllowed: () => true,
      stat: async () => ({ isFile: () => true, size: 100, mtimeMs: 1000 }),
      resolveFfmpegPath: () => 'ffmpeg',
      spawn,
      logger: { warn },
    });
    const res = await handlers.extractPeaks({}, { sourcePath: allowedPath, rate: 100 });
    expect(res).toEqual({ rate: 100, data: new Float32Array(0), rms: new Float32Array(0), duration: 0 });
    expect(warn).not.toHaveBeenCalled();
  });

  it('deduplicates concurrent requests and returns independent typed array copies', async () => {
    let child;
    const spawn = vi.fn(() => {
      child = makeFakeChild();
      return child;
    });
    const handlers = createPeaksHandlers({
      isPathAllowed: () => true,
      stat: async () => ({ isFile: () => true, size: 4096, mtimeMs: 1234 }),
      resolveFfmpegPath: () => 'ffmpeg',
      spawn,
      sampleRate: 8000,
    });

    const p1 = handlers.extractPeaks({}, { sourcePath: allowedPath, rate: 100 });
    const p2 = handlers.extractPeaks({}, { sourcePath: allowedPath, rate: 100 });
    await Promise.resolve();
    await Promise.resolve();
    expect(spawn).toHaveBeenCalledTimes(1);

    const pcm = encodeS16LE(new Array(80).fill(16384));
    child.stdout.emit('data', pcm);
    child.emit('close', 0);

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.data).toHaveLength(2);
    expect(r1.rms).toHaveLength(1);
    expect(r1.rms[0]).toBeCloseTo(0.5, 4);
    expect(r2.data).toEqual(r1.data);
    expect(r2.data).not.toBe(r1.data);
    expect(r2.rms).not.toBe(r1.rms);
    expect(handlers.getStats().inFlight).toBe(0);
  });

  it('handles ffmpeg spawn errors gracefully', async () => {
    const warn = vi.fn();
    const spawn = vi.fn(() => {
      throw new Error('ENOENT');
    });
    const handlers = createPeaksHandlers({
      isPathAllowed: () => true,
      stat: async () => ({ isFile: () => true, size: 100, mtimeMs: 1000 }),
      resolveFfmpegPath: () => 'missing-ffmpeg',
      spawn,
      logger: { warn },
    });
    const res = await handlers.extractPeaks({}, { sourcePath: allowedPath, rate: 100 });
    expect(res.data).toHaveLength(0);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
