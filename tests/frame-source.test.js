// Exact WebCodecs frames for the preview (Mediabunny stood in by fakes).
import { describe, it, expect, afterEach, vi } from 'vitest';

const inputs = [];
let decodable = true;
vi.mock('mediabunny', () => ({
  ALL_FORMATS: [],
  BlobSource: class {},
  Input: class {
    constructor() {
      this.dispose = vi.fn();
      inputs.push(this);
    }
    async getPrimaryVideoTrack() {
      return { canDecode: async () => decodable };
    }
  },
  CanvasSink: class {
    async getCanvas(sec) {
      return { canvas: { width: 4, height: 4 }, timestamp: sec };
    }
  },
}));

const { FrameSource } = await import('../src/engine/frame-source.js');

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

afterEach(() => {
  vi.useRealTimers();
  inputs.length = 0;
  decodable = true;
});

describe('preview frames from a file that could not be read', () => {
  it('are decoded once the file can be read again, after a pause', async () => {
    vi.useFakeTimers();
    let reads = 0;
    const onFrame = vi.fn();
    const fs = new FrameSource({ onFrame, blobFor: () => (++reads === 1 ? Promise.reject(new Error('network')) : Promise.resolve(new Blob(['x']))) });
    const asset = { id: 'a', height: 720 };
    fs.request(asset, 1);
    await flush();
    expect(fs.get(asset, 1, 0.01)).toBe(null);
    // Not read again at once (scrubbing asks every frame).
    fs.request(asset, 1);
    await flush();
    expect(reads).toBe(1);
    vi.advanceTimersByTime(2000);
    expect(onFrame).toHaveBeenCalled();
    fs.request(asset, 1);
    await flush();
    expect(reads).toBe(2);
    expect(fs.get(asset, 1, 0.01)).not.toBe(null);
    fs.dispose();
  });

  it('gives up on a file that cannot be decoded', async () => {
    vi.useFakeTimers();
    decodable = false;
    let reads = 0;
    const fs = new FrameSource({ blobFor: () => (reads++, Promise.resolve(new Blob(['x']))) });
    const asset = { id: 'a' };
    fs.request(asset, 1);
    await flush();
    vi.advanceTimersByTime(120_000);
    fs.request(asset, 1);
    await flush();
    expect(reads).toBe(1);
    expect(inputs[0].dispose).toHaveBeenCalled();
  });
});

describe('closing the frame source', () => {
  it.each(['forget', 'dispose'])('ignores an in-flight frame after %s', async action => {
    const onFrame = vi.fn();
    const fs = new FrameSource({ onFrame, blobFor: async () => new Blob(['x']) });
    const asset = { id: 'a' };
    fs.request(asset, 0);
    await flush();
    onFrame.mockClear();
    let release;
    fs.entries.get(asset.id).sink.getCanvas = () => new Promise(resolve => { release = resolve; });
    fs.request(asset, 1);
    await flush();
    fs[action](asset.id);
    release({ canvas: {}, timestamp: 1 });
    await flush();
    expect(onFrame).not.toHaveBeenCalled();
    expect(fs.any(asset)).toBeNull();
    fs.dispose();
  });

  it.each(['forget', 'dispose'])('closes an in-flight frame pair after %s', async action => {
    const onFrame = vi.fn();
    const fs = new FrameSource({ onFrame, blobFor: async () => new Blob(['x']) });
    const asset = { id: 'a' };
    fs.request(asset, 0);
    await flush();
    onFrame.mockClear();
    let release;
    const iterator = {
      next: vi.fn(() => new Promise(resolve => { release = resolve; })),
      return: vi.fn(async () => ({ done: true })),
    };
    fs.entries.get(asset.id).pairSink.canvases = () => iterator;
    fs.pair(asset, 1);
    await flush();
    fs[action](asset.id);
    release({ done: false, value: { canvas: {}, timestamp: 1 } });
    await flush();
    expect(iterator.next).toHaveBeenCalledTimes(1);
    expect(iterator.return).toHaveBeenCalledTimes(1);
    expect(onFrame).not.toHaveBeenCalled();
    fs.dispose();
  });

  it('ignores frame requests after disposal', async () => {
    const blobFor = vi.fn(async () => new Blob(['x']));
    const fs = new FrameSource({ blobFor });
    fs.dispose();
    fs.request({ id: 'a' }, 0);
    expect(fs.pair({ id: 'b' }, 0)).toBeNull();
    await flush();
    expect(blobFor).not.toHaveBeenCalled();
    expect(fs.entries.size).toBe(0);
  });

  it('does not retry a forgotten file whose pending read failed', async () => {
    vi.useFakeTimers();
    let rejectRead;
    const onFrame = vi.fn();
    const fs = new FrameSource({ onFrame, blobFor: () => new Promise((_, reject) => { rejectRead = reject; }) });
    fs.request({ id: 'a' }, 0);
    fs.forget('a');
    rejectRead(new Error('network'));
    await flush();
    vi.advanceTimersByTime(2000);
    expect(onFrame).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    fs.dispose();
  });

  it('closes a decoder that was still opening', async () => {
    let release;
    const fs = new FrameSource({ blobFor: () => new Promise((r) => (release = r)) });
    fs.request({ id: 'a' }, 1);
    await flush();
    fs.dispose();
    release(new Blob(['x']));
    await flush();
    expect(inputs).toHaveLength(1);
    expect(inputs[0].dispose).toHaveBeenCalled();
  });

  it('closes a forgotten decoder that was still opening', async () => {
    let release;
    const fs = new FrameSource({ blobFor: () => new Promise((r) => (release = r)) });
    fs.request({ id: 'a' }, 1);
    await flush();
    fs.forget('a');
    release(new Blob(['x']));
    await flush();
    expect(inputs[0].dispose).toHaveBeenCalled();
    fs.dispose();
  });
});

describe('decodeExact transfer ownership', () => {
  it('re-decodes instead of returning a dead 0x0 canvas after FrameCache evicts a handed-out snapshot', async () => {
    const fs = new FrameSource({ blobFor: async () => new Blob(['x']) });
    const asset = { id: 'evict-test' };
    // Prime entry via _entry/_ready path using a fake exactSink with canvases()
    const e = fs._entry(asset, 0);
    await fs._ready(asset, e);
    let opens = 0;
    e.exactSink = {
      canvases(sec) {
        opens++;
        const canvas = { width: 4, height: 4 };
        let yielded = false;
        return {
          async next() {
            if (yielded) return { done: true };
            yielded = true;
            return { done: false, value: { canvas, timestamp: sec } };
          },
          async return() {
            return { done: true };
          },
        };
      },
      async getCanvas(sec) {
        return { canvas: { width: 4, height: 4 }, timestamp: sec };
      },
    };

    const res1 = await fs.decodeExact(asset, 1);
    expect(res1?.canvas.width).toBe(4);
    expect(res1?.canvas.height).toBe(4);
    expect(opens).toBe(1);

    // Simulate FrameCache eviction zeroing the transferred canvas backing store.
    res1.canvas.width = 0;
    res1.canvas.height = 0;

    const res2 = await fs.decodeExact(asset, 1);
    expect(res2?.canvas.width).toBe(4);
    expect(res2?.canvas.height).toBe(4);
    expect(res2.canvas).not.toBe(res1.canvas);
    expect(opens).toBe(2);
    fs.dispose();
  });
});

describe('openStream cleanup and CanvasSink _canvasPool release', () => {
  it('calls iter.return() and zeroes _canvasPool when openStream pull throws or closes mid-pull', async () => {
    const mediabunny = await import('mediabunny');
    const OrigSink = mediabunny.CanvasSink;
    const poolCanvases = [];
    const returnCalls = [];
    let mode = 'throw';
    let releasePending = null;

    class SpySink {
      constructor() {
        const c1 = { width: 64, height: 64 };
        const c2 = { width: 64, height: 64 };
        poolCanvases.push(c1, c2);
        this._canvasPool = [c1, c2];
      }
      canvases() {
        let step = 0;
        const it = {
          next: async () => {
            step++;
            if (mode === 'throw') throw new Error('decoder crashed');
            if (mode === 'mid-close' && step === 2) {
              return new Promise((resolve) => { releasePending = resolve; });
            }
            return { done: false, value: { canvas: { width: 64, height: 64 }, timestamp: step * 0.033 } };
          },
          return: vi.fn(async () => {
            returnCalls.push(mode);
            return { done: true };
          }),
        };
        return it;
      }
      async getCanvas(sec) {
        return { canvas: { width: 64, height: 64 }, timestamp: sec };
      }
    }

    // Patch CanvasSink on the mocked module via vi.spyOn on prototype doesn't swap constructor,
    // so override entry.sink behavior via a dedicated test instance using vi.doMock is unnecessary;
    // instead test directly through prototype replacement on the imported class.
    const origCanvases = OrigSink.prototype.canvases;
    const spyRef = new SpySink();
    OrigSink.prototype.canvases = function () {
      this._canvasPool = spyRef._canvasPool;
      return spyRef.canvases();
    };
    try {
      const fs = new FrameSource({ blobFor: async () => new Blob(['x']) });
      const asset = { id: 'stream-leak-test' };
      const sThrow = await fs.openStream(asset, 0);
      expect(sThrow).toBeNull();
      expect(returnCalls).toContain('throw');
      expect(poolCanvases[0].width).toBe(0);
      expect(poolCanvases[1].height).toBe(0);

      // Now test mid-pull close() on a fresh pool.
      mode = 'mid-close';
      const c3 = { width: 32, height: 32 };
      spyRef._canvasPool = [c3];
      const openPromise = fs.openStream(asset, 0);
      await flush();
      fs.dispose();
      releasePending?.({ done: false, value: { canvas: { width: 32, height: 32 }, timestamp: 0.066 } });
      const sMid = await openPromise;
      expect(sMid).toBeNull();
      expect(returnCalls).toContain('mid-close');
      expect(c3.width).toBe(0);
      expect(c3.height).toBe(0);
    } finally {
      if (origCanvases) OrigSink.prototype.canvases = origCanvases;
      else delete OrigSink.prototype.canvases;
    }
  });
});
