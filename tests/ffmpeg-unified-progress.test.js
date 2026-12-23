import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { US } from '../src/lib/time.js';
import { createProject, makeClip } from '../src/model/project.js';

const mocks = vi.hoisted(() => ({
  pumpAudioMix: vi.fn(),
  runExportSession: vi.fn(),
  pcm16: vi.fn(() => new Int16Array([1, 2, 3, 4])),
}));

vi.mock('../src/engine/export-runner.js', () => ({
  checkAbort: (signal) => {
    if (signal?.aborted) throw new DOMException('Export canceled', 'AbortError');
  },
  emitFinalizing: vi.fn(),
  rejectSkippedAudio: vi.fn(),
  pumpAudioMix: (...args) => mocks.pumpAudioMix(...args),
  runExportSession: (...args) => mocks.runExportSession(...args),
}));

vi.mock('../src/engine/audio-mix.js', () => ({
  pcm16: (...args) => mocks.pcm16(...args),
}));

const { exportWithFfmpeg } = await import('../src/engine/ffmpeg-exporter.js');

describe('exportWithFfmpeg unified monotonic progress', () => {
  beforeEach(() => {
    mocks.pumpAudioMix.mockReset();
    mocks.runExportSession.mockReset();
    window.sibcutDesktop = {
      isDesktop: true,
      ffmpegExport: {
        start: vi.fn(async () => ({ sessionId: 's1', encoder: 'libx264', hardware: false })),
        writeAudio: vi.fn(async () => {}),
        writeVideo: vi.fn(async () => {}),
        finish: vi.fn(async () => ({ outputPath: 'C:/exports/out.mp4', size: 2048 })),
        cancel: vi.fn(async () => {}),
      },
    };
  });

  afterEach(() => {
    delete window.sibcutDesktop;
  });

  it('weights audio mixdown (0->0.15) then video frames (0.15->1.0) monotonically without resetting', async () => {
    mocks.pumpAudioMix.mockImplementation(async (_proj, _lib, { onProgress, onChunk }) => {
      onProgress({ phase: 'audio', done: 0, total: 96000, fraction: 0, elapsed: 0.1, remaining: 0 });
      onProgress({ phase: 'audio', done: 48000, total: 96000, fraction: 0.5, elapsed: 0.5, remaining: 0.5 });
      await onChunk({ channels: [new Float32Array(2), new Float32Array(2)] });
      onProgress({ phase: 'audio', done: 96000, total: 96000, fraction: 1, elapsed: 1.0, remaining: 0 });
    });

    mocks.runExportSession.mockImplementation(async ({ beforeFrames, onProgress }) => {
      await beforeFrames({ sessionId: 's1', started: 0 });
      onProgress({ phase: 'video', done: 1, total: 10, fraction: 0.1, elapsed: 1.5, remaining: 13.5, fps: 0.7 });
      onProgress({ phase: 'video', done: 5, total: 10, fraction: 0.5, elapsed: 3.0, remaining: 3.0, fps: 1.7 });
      onProgress({ phase: 'video', done: 10, total: 10, fraction: 1.0, elapsed: 5.0, remaining: 0, fps: 2.0 });
      onProgress({ phase: 'finalizing', done: 10, total: 10, fraction: 1.0, elapsed: 5.1, remaining: 0 });
      return { result: { outputPath: 'C:/exports/out.mp4', size: 2048 }, elapsed: 5.1 };
    });

    const p = createProject({ name: 'AV' });
    p.assets.v = { id: 'v', kind: 'video', width: 1920, height: 1080, duration: 2 * US, hasAudio: true };
    p.tracks[0].clips.push(makeClip('video', { assetId: 'v', duration: 2 * US }));

    const events = [];
    await exportWithFfmpeg(p, {}, { format: 'mp4', codec: 'avc', fps: 30, includeAudio: true }, {
      kind: 'video',
      outputPath: 'C:/exports/out.mp4',
      onProgress: (e) => events.push(e),
    });

    expect(events.map((e) => e.phase)).toEqual(['audio', 'audio', 'audio', 'video', 'video', 'video', 'finalizing']);
    const fractions = events.map((e) => e.fraction);
    for (let i = 1; i < fractions.length; i++) {
      expect(fractions[i]).toBeGreaterThanOrEqual(fractions[i - 1]);
    }
    expect(fractions[0]).toBe(0);
    expect(fractions[1]).toBeCloseTo(0.075, 5);
    expect(fractions[2]).toBeCloseTo(0.15, 5);
    expect(fractions[3]).toBeCloseTo(0.15 + 0.1 * 0.85, 5);
    expect(fractions[4]).toBeCloseTo(0.15 + 0.5 * 0.85, 5);
    expect(fractions[5]).toBeCloseTo(1, 5);
    expect(fractions[6]).toBe(1);
    expect(events[6].remaining).toBe(0);
    // Video frame counts remain intact for the Frames stat display.
    expect(events[3].done).toBe(1);
    expect(events[3].total).toBe(10);
  });
});
