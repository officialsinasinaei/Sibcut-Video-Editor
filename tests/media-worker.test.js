import { describe, it, expect, vi, beforeAll } from 'vitest';

// Fake decoded audio: 1 s blocks of a constant level per block, at the given timestamps.
let blocks = [];
let hasAudioTrack = true;
let canDecodeAudio = true;
vi.mock('mediabunny', () => {
  class Input {
    async getPrimaryAudioTrack() {
      if (!hasAudioTrack) return null;
      return { canDecode: async () => canDecodeAudio };
    }
    dispose() {}
  }
  class AudioSampleSink {
    async *samples() {
      for (const { t, v } of blocks) {
        const n = 100;
        yield {
          numberOfFrames: n, numberOfChannels: 1, sampleRate: 100, timestamp: t, duration: n / 100,
          copyTo: (plane) => plane.fill(v, 0, n),
          close() {},
        };
      }
    }
  }
  return { Input, BlobSource: class {}, ALL_FORMATS: [], CanvasSink: class {}, AudioSampleSink };
});
vi.mock('../src/media/dsp.js', async (orig) => ({ ...(await orig()), loadDsp: async () => {} }));

async function peaksFor(list, { hasTrack = true, canDecode = true } = {}) {
  blocks = list;
  hasAudioTrack = hasTrack;
  canDecodeAudio = canDecode;
  const post = vi.spyOn(self, 'postMessage').mockImplementation(() => {});
  await self.onmessage({ data: { id: 1, op: 'peaks', blob: new Blob([]), rate: 10 } });
  const [msg, transfer] = post.mock.calls[0];
  post.mockRestore();
  return { ...msg, transfer };
}

describe('waveform peaks worker', () => {
  beforeAll(async () => {
    await import('../src/workers/media-worker.js');
  });

  it('places peak and rms blocks at their timestamps and transfers both buffers', async () => {
    const { ok, result, transfer } = await peaksFor([{ t: 0, v: 0.5 }, { t: 1, v: 0.25 }]);
    expect(ok).toBe(true);
    expect(result.data.length).toBe(40);
    expect(result.rms.length).toBe(20);
    expect(result.data[1]).toBeCloseTo(0.5);
    expect(result.rms[0]).toBeCloseTo(0.5);
    expect(result.data[21]).toBeCloseTo(0.25);
    expect(result.rms[10]).toBeCloseTo(0.25);
    expect(transfer).toHaveLength(2);
    expect(transfer).toContain(result.data.buffer);
    expect(transfer).toContain(result.rms.buffer);
  });

  it('drops audio before zero (AAC priming) for both peaks and rms', async () => {
    // AAC files start with a priming packet stamped slightly before zero.
    const { ok, result } = await peaksFor([{ t: -0.2, v: 0.5 }, { t: 0.8, v: 0.25 }]);
    expect(ok).toBe(true);
    expect(result.duration).toBeCloseTo(1.8);
    expect(result.data.length).toBe(36);
    expect(result.rms.length).toBe(18);
    expect(result.data[1]).toBeCloseTo(0.5);
    expect(result.rms[0]).toBeCloseTo(0.5);
    expect(result.data[2 * 7 + 1]).toBeCloseTo(0.5);
    expect(result.rms[7]).toBeCloseTo(0.5);
    expect(result.data[2 * 8 + 1]).toBeCloseTo(0.25);
    expect(result.rms[8]).toBeCloseTo(0.25);
  });

  it('returns empty peaks and rms when audio track is missing or undecodable', async () => {
    const noTrack = await peaksFor([], { hasTrack: false });
    expect(noTrack.ok).toBe(true);
    expect(noTrack.result.data).toHaveLength(0);
    expect(noTrack.result.rms).toHaveLength(0);
    expect(noTrack.result.duration).toBe(0);

    const cantDecode = await peaksFor([{ t: 0, v: 0.5 }], { canDecode: false });
    expect(cantDecode.ok).toBe(true);
    expect(cantDecode.result.data).toHaveLength(0);
    expect(cantDecode.result.rms).toHaveLength(0);
    expect(cantDecode.result.duration).toBe(0);
  });
});
