import { EventEmitter } from 'node:events';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { registerCutoutIpc, rgbaToNchw, MAX_URGENT_QUEUE, MAX_BG_QUEUE } from '../electron/cutout-ipc.cjs';

function createFakeIpc() {
  const handlers = new Map();
  return {
    handlers,
    handle(channel, fn) {
      handlers.set(channel, fn);
    },
    invoke(channel, event, ...args) {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`Missing handler for ${channel}`);
      return fn(event, ...args);
    },
  };
}

function createFakeSender(id) {
  const emitter = new EventEmitter();
  let destroyed = false;
  return Object.assign(emitter, {
    id,
    isDestroyed: () => destroyed,
    destroy() {
      destroyed = true;
      emitter.emit('destroyed');
    },
  });
}

function createFakeApp() {
  return new EventEmitter();
}

function makeFakeOrt({ createImpl, runImpl } = {}) {
  class FakeTensor {
    constructor(type, data, dims) {
      this.type = type;
      this.data = data;
      this.dims = dims;
      this.disposed = false;
    }
    dispose() {
      this.disposed = true;
    }
  }
  const defaultRun = async (inputs) => {
    const src = inputs.src;
    const plane = src.dims[2] * src.dims[3];
    const data = new Float32Array(plane).fill(0.5);
    return { pha: { data, dispose: vi.fn() } };
  };
  return {
    Tensor: FakeTensor,
    InferenceSession: {
      create: vi.fn(createImpl || (async () => ({
        inputNames: ['src'],
        outputNames: ['pha'],
        run: vi.fn(runImpl || defaultRun),
        release: vi.fn(async () => {}),
      }))),
    },
  };
}

function makeFrame(w = 2, h = 2, fill = 128) {
  return new Uint8Array(w * h * 4).fill(fill);
}

describe('electron/cutout-ipc.cjs', () => {
  const prevEp = process.env.SIBCUT_ORT_EP;

  beforeEach(() => {
    delete process.env.SIBCUT_ORT_EP;
  });

  afterEach(() => {
    if (prevEp === undefined) delete process.env.SIBCUT_ORT_EP;
    else process.env.SIBCUT_ORT_EP = prevEp;
  });

  it('logs provider fallback reasons when DirectML devices fail and falls back to CPU', async () => {
    const ipc = createFakeIpc();
    const app = createFakeApp();
    const logger = { info: vi.fn(), warn: vi.fn() };
    const ort = makeFakeOrt({
      createImpl: async (_modelPath, opts) => {
        const ep = opts.executionProviders[0];
        if (typeof ep === 'object' && ep.name === 'dml') {
          throw new Error(`DML init failed on device ${ep.deviceId}`);
        }
        return {
          inputNames: ['src'],
          outputNames: ['pha'],
          run: vi.fn(async () => ({ pha: { data: new Float32Array(4).fill(1), dispose: vi.fn() } })),
          release: vi.fn(async () => {}),
        };
      },
    });

    const ctrl = registerCutoutIpc({ ipcMain: ipc, app, ort, modelPath: 'fake.onnx', logger });
    const res = await ipc.invoke('sibcut:cutout-ready', {});

    expect(res.provider).toBe('ort-node-cpu');
    expect(ctrl.getStateStats().activeProvider).toBe('ort-node-cpu');
    expect(ort.InferenceSession.create).toHaveBeenCalledTimes(3);
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(logger.warn.mock.calls[0][0]).toContain('dml(deviceId=1)');
    expect(logger.warn.mock.calls[0][0]).toContain('DML init failed on device 1');
    expect(logger.warn.mock.calls[1][0]).toContain('dml(deviceId=0)');
    expect(logger.warn.mock.calls[1][0]).toContain('DML init failed on device 0');
    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(logger.info.mock.calls[0][0]).toContain('ort-node-cpu');
    expect(logger.info.mock.calls[0][0]).toContain('after fallback from');
  });

  it('preempts queued background jobs on urgent requests and supersedes stale urgent seq', async () => {
    const ipc = createFakeIpc();
    const app = createFakeApp();
    const logger = { info: vi.fn(), warn: vi.fn() };
    const sender = createFakeSender(7);
    const runOrder = [];
    let releaseFirst;
    const firstGate = new Promise((resolve) => {
      releaseFirst = resolve;
    });
    let callCount = 0;

    const ort = makeFakeOrt({
      runImpl: async () => {
        const idx = ++callCount;
        runOrder.push(idx);
        if (idx === 1) await firstGate;
        return { pha: { data: new Float32Array(4).fill(idx * 0.1), dispose: vi.fn() } };
      },
    });

    registerCutoutIpc({ ipcMain: ipc, app, ort, modelPath: 'fake.onnx', logger, probeDml: false });
    await ipc.invoke('sibcut:cutout-ready', { sender });

    const bg1 = ipc.invoke('sibcut:cutout-run', { sender }, { sessionId: 'c1', rgba: makeFrame(), width: 2, height: 2, priority: 'background' });
    const bg2 = ipc.invoke('sibcut:cutout-run', { sender }, { sessionId: 'c1', rgba: makeFrame(), width: 2, height: 2, priority: 'background' });
    // Yield once so bg1 starts running and occupies the single worker slot.
    await Promise.resolve();
    const urgentStale = ipc.invoke('sibcut:cutout-run', { sender }, { sessionId: 'c1', rgba: makeFrame(), width: 2, height: 2, priority: 'urgent', seq: 1 });
    const urgentLatest = ipc.invoke('sibcut:cutout-run', { sender }, { sessionId: 'c1', rgba: makeFrame(), width: 2, height: 2, priority: 'urgent', seq: 2 });

    releaseFirst();
    const [r1, r2, rStale, rLatest] = await Promise.all([bg1, bg2, urgentStale, urgentLatest]);

    expect(r1.bytes).toBeInstanceOf(Uint8Array);
    expect(r2).toEqual({ canceled: true });
    expect(rStale).toEqual({ canceled: true });
    expect(rLatest.bytes).toBeInstanceOf(Uint8Array);
    expect(runOrder).toEqual([1, 2]);
  });

  it('clears clip state on reset and drops sender queues/states on main-frame navigation and destroy', async () => {
    const ipc = createFakeIpc();
    const app = createFakeApp();
    const logger = { info: vi.fn(), warn: vi.fn() };
    const sender = createFakeSender(11);
    let releaseFirst;
    const firstGate = new Promise((resolve) => {
      releaseFirst = resolve;
    });
    let callCount = 0;

    const ort = makeFakeOrt({
      runImpl: async () => {
        if (++callCount === 1) await firstGate;
        return { pha: { data: new Float32Array(4).fill(0.5), dispose: vi.fn() } };
      },
    });

    const ctrl = registerCutoutIpc({ ipcMain: ipc, app, ort, modelPath: 'fake.onnx', logger, probeDml: false });
    await ipc.invoke('sibcut:cutout-ready', { sender });

    const rFirst = ipc.invoke('sibcut:cutout-run', { sender }, { sessionId: 's1', rgba: makeFrame(), width: 2, height: 2 });
    const bgQueued = ipc.invoke('sibcut:cutout-run', { sender }, { sessionId: 's1', rgba: makeFrame(), width: 2, height: 2, priority: 'background' });

    // Subframe navigation must NOT drop queued work or state.
    sender.emit('did-start-navigation', {}, 'https://example.com/sub', false, false);
    expect(ctrl.getStateStats().bgQueueLength).toBe(1);

    releaseFirst();
    await rFirst;
    await bgQueued;
    expect(ctrl.getStateStats().clipStateCount).toBe(1);

    // Record a high urgent seq, then reset: a fresh urgent seq=1 after reset must NOT be superseded.
    await ipc.invoke('sibcut:cutout-run', { sender }, { sessionId: 's1', rgba: makeFrame(), width: 2, height: 2, priority: 'urgent', seq: 5 });
    expect(ctrl.getStateStats().clipStateCount).toBe(1);

    // Explicit reset clears both clip state and latestUrgentSeq.
    await ipc.invoke('sibcut:cutout-reset', { sender }, 's1');
    expect(ctrl.getStateStats().clipStateCount).toBe(0);
    const postReset = await ipc.invoke('sibcut:cutout-run', { sender }, { sessionId: 's1', rgba: makeFrame(), width: 2, height: 2, priority: 'urgent', seq: 1 });
    expect(postReset.bytes).toBeInstanceOf(Uint8Array);
    expect(ctrl.getStateStats().clipStateCount).toBe(1);

    // Re-populate state with a second session, then simulate main-frame navigation.
    await ipc.invoke('sibcut:cutout-run', { sender }, { sessionId: 's2', rgba: makeFrame(), width: 2, height: 2 });
    expect(ctrl.getStateStats().clipStateCount).toBe(2);
    sender.emit('did-start-navigation', {}, 'sibcut://app/index.html', false, true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ctrl.getStateStats().clipStateCount).toBe(0);

    // Re-populate state, then simulate sender destroyed.
    await ipc.invoke('sibcut:cutout-run', { sender }, { sessionId: 's3', rgba: makeFrame(), width: 2, height: 2 });
    expect(ctrl.getStateStats().clipStateCount).toBe(1);
    sender.destroy();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ctrl.getStateStats().clipStateCount).toBe(0);
  });

  it('converts RGBA to normalized NCHW Float32Array [0, 1] and reuses destination buffer', () => {
    const rgba = new Uint8Array([255, 0, 128, 255, 0, 255, 0, 255]);
    const buf = new Float32Array(6);
    const out = rgbaToNchw(rgba, 2, 1, buf);
    expect(out).toBe(buf);
    expect(out[0]).toBeCloseTo(1, 5);
    expect(out[1]).toBeCloseTo(0, 5);
    expect(out[2]).toBeCloseTo(0, 5);
    expect(out[3]).toBeCloseTo(1, 5);
    expect(out[4]).toBeCloseTo(128 / 255, 5);
    expect(out[5]).toBeCloseTo(0, 5);
  });

  it('maintains recurrent r1..r4 state, resets on jump/reset, and disposes previous tensors every frame', async () => {
    const ipc = createFakeIpc();
    const app = createFakeApp();
    const logger = { info: vi.fn(), warn: vi.fn() };
    const sender = createFakeSender(42);
    const calls = [];
    const createdOutputs = [];

    class TrackedTensor {
      constructor(type, data, dims) {
        this.type = type;
        this.data = data;
        this.dims = dims;
        this.disposed = false;
      }
      dispose() {
        this.disposed = true;
      }
    }

    const ort = {
      Tensor: TrackedTensor,
      InferenceSession: {
        create: vi.fn(async () => ({
          inputNames: ['src', 'r1i', 'r2i', 'r3i', 'r4i', 'downsample_ratio'],
          outputNames: ['fgr', 'pha', 'r1o', 'r2o', 'r3o', 'r4o'],
          run: vi.fn(async (feeds) => {
            calls.push({
              r1i: feeds.r1i,
              r2i: feeds.r2i,
              r3i: feeds.r3i,
              r4i: feeds.r4i,
              ds: feeds.downsample_ratio.data[0],
              dims: feeds.src.dims,
            });
            const step = calls.length;
            const plane = feeds.src.dims[2] * feeds.src.dims[3];
            const out = {
              fgr: new TrackedTensor('float32', new Float32Array(plane * 3), [1, 3, feeds.src.dims[2], feeds.src.dims[3]]),
              pha: new TrackedTensor('float32', new Float32Array(plane).fill(0.5), [1, 1, feeds.src.dims[2], feeds.src.dims[3]]),
              r1o: new TrackedTensor('float32', new Float32Array([step]), [1, 16, 1, 1]),
              r2o: new TrackedTensor('float32', new Float32Array([step]), [1, 32, 1, 1]),
              r3o: new TrackedTensor('float32', new Float32Array([step]), [1, 64, 1, 1]),
              r4o: new TrackedTensor('float32', new Float32Array([step]), [1, 128, 1, 1]),
            };
            createdOutputs.push(out);
            return out;
          }),
          release: vi.fn(async () => {}),
        })),
      },
    };

    const ctrl = registerCutoutIpc({ ipcMain: ipc, app, ort, modelPath: 'fake.onnx', logger, probeDml: false });
    await ipc.invoke('sibcut:cutout-ready', { sender });

    // Frame 0: fresh zero [1, 1, 1, 1] recurrent state.
    await ipc.invoke('sibcut:cutout-run', { sender }, { sessionId: 'rvm1', rgba: makeFrame(4, 2), width: 4, height: 2, downsampleRatio: 0.4, frameIdx: 0 });
    expect(calls[0].r1i.dims).toEqual([1, 1, 1, 1]);
    expect(calls[0].r1i.data[0]).toBe(0);
    expect(calls[0].ds).toBeCloseTo(0.4, 5);
    expect(createdOutputs[0].fgr.disposed).toBe(true);
    expect(createdOutputs[0].pha.disposed).toBe(true);
    expect(createdOutputs[0].r1o.disposed).toBe(false);
    expect(calls[0].r1i.disposed).toBe(true);

    // Frame 1 (sequential): reuses frame 0's r1o..r4o and disposes them after frame 1 finishes!
    await ipc.invoke('sibcut:cutout-run', { sender }, { sessionId: 'rvm1', rgba: makeFrame(4, 2), width: 4, height: 2, downsampleRatio: 0.4, frameIdx: 1 });
    expect(calls[1].r1i).toBe(createdOutputs[0].r1o);
    expect(createdOutputs[0].r1o.disposed).toBe(true);
    expect(createdOutputs[0].r2o.disposed).toBe(true);
    expect(createdOutputs[0].r3o.disposed).toBe(true);
    expect(createdOutputs[0].r4o.disposed).toBe(true);
    expect(createdOutputs[1].r1o.disposed).toBe(false);

    // Frame 10 (non-sequential jump): disposes frame 1's r1o..r4o and resets to zeros!
    await ipc.invoke('sibcut:cutout-run', { sender }, { sessionId: 'rvm1', rgba: makeFrame(4, 2), width: 4, height: 2, downsampleRatio: 0.4, frameIdx: 10 });
    expect(createdOutputs[1].r1o.disposed).toBe(true);
    expect(calls[2].r1i.dims).toEqual([1, 1, 1, 1]);
    expect(calls[2].r1i.data[0]).toBe(0);

    // Reset disposes active r1..r4 tensors cleanly.
    await ipc.invoke('sibcut:cutout-reset', { sender }, 'rvm1');
    expect(createdOutputs[2].r1o.disposed).toBe(true);
    expect(createdOutputs[2].r2o.disposed).toBe(true);
    expect(createdOutputs[2].r3o.disposed).toBe(true);
    expect(createdOutputs[2].r4o.disposed).toBe(true);
    expect(ctrl.getStateStats().clipStateCount).toBe(0);
  });

  it('sets DirectML anti-hoarding flags and auto-selects the fastest DML deviceId while releasing the slower session', async () => {
    const ipc = createFakeIpc();
    const app = createFakeApp();
    const logger = { info: vi.fn(), warn: vi.fn() };
    const createOptsByDevice = new Map();
    const sessionsByDevice = new Map();

    // Simulate deviceId=0 being FASTER than deviceId=1 (e.g. desktop with dGPU at 0).
    let nowMs = 0;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
    try {
      const ort = makeFakeOrt({
        createImpl: async (_modelPath, opts) => {
          const ep = opts.executionProviders[0];
          const id = typeof ep === 'object' ? ep.deviceId : 'cpu';
          createOptsByDevice.set(id, opts);
          let runs = 0;
          const sess = {
            inputNames: ['src'],
            outputNames: ['pha'],
            run: vi.fn(async () => {
              runs++;
              // 1st call = warmup (0ms), 2nd call = timed probe.
              if (runs === 2) nowMs += (id === 0 ? 11.2 : 53.8);
              return { pha: { data: new Float32Array(4).fill(0.5), dispose: vi.fn() } };
            }),
            release: vi.fn(async () => {}),
          };
          sessionsByDevice.set(id, sess);
          return sess;
        },
      });

      const ctrl = registerCutoutIpc({ ipcMain: ipc, app, ort, modelPath: 'fake.onnx', logger });
      const res = await ipc.invoke('sibcut:cutout-ready', {});

      for (const id of [0, 1]) {
        const opts = createOptsByDevice.get(id);
        expect(opts.executionMode).toBe('sequential');
        expect(opts.graphOptimizationLevel).toBe('basic');
        expect(opts.enableMemPattern).toBe(false);
        expect(opts.enableCpuMemArena).toBe(false);
      }
      expect(createOptsByDevice.get('cpu').graphOptimizationLevel).toBe('all');
      expect(res.provider).toBe('ort-node-dml-0');
      expect(ctrl.getStateStats().activeProvider).toBe('ort-node-dml-0');
      expect(sessionsByDevice.get(1).release).toHaveBeenCalledTimes(1);
      expect(sessionsByDevice.get(0).release).not.toHaveBeenCalled();
      expect(logger.info.mock.calls[0][0]).toContain('ort-node-dml-0');
      expect(logger.info.mock.calls[0][0]).toContain('probe=11.2ms');
      expect(logger.info.mock.calls[0][0]).toContain('dml(deviceId=1)=53.8ms');
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('caps urgentQueue and bgQueue cleanly so IPC requests can never grow unbounded', async () => {
    const ipc = createFakeIpc();
    const app = createFakeApp();
    const logger = { info: vi.fn(), warn: vi.fn() };
    const sender = createFakeSender(21);
    let releaseFirst;
    const gate = new Promise((r) => { releaseFirst = r; });
    let count = 0;

    const ort = makeFakeOrt({
      runImpl: async () => {
        if (++count === 1) await gate;
        return { pha: { data: new Float32Array(4).fill(0.5), dispose: vi.fn() } };
      },
    });

    const ctrl = registerCutoutIpc({ ipcMain: ipc, app, ort, modelPath: 'fake.onnx', logger, probeDml: false });
    await ipc.invoke('sibcut:cutout-ready', { sender });

    // Occupy the active slot.
    const first = ipc.invoke('sibcut:cutout-run', { sender }, { sessionId: 'c1', rgba: makeFrame(), width: 2, height: 2, priority: 'normal' });
    await Promise.resolve();

    // Flood bgQueue past MAX_BG_QUEUE (8).
    const bgPromises = [];
    for (let i = 0; i < MAX_BG_QUEUE + 4; i++) {
      bgPromises.push(ipc.invoke('sibcut:cutout-run', { sender }, { sessionId: 'c1', rgba: makeFrame(), width: 2, height: 2, priority: 'background' }));
    }
    expect(ctrl.getStateStats().bgQueueLength).toBe(MAX_BG_QUEUE);

    // Flood urgentQueue past MAX_URGENT_QUEUE (4).
    const urgentPromises = [];
    for (let i = 0; i < MAX_URGENT_QUEUE + 3; i++) {
      urgentPromises.push(ipc.invoke('sibcut:cutout-run', { sender }, { sessionId: 'c1', rgba: makeFrame(), width: 2, height: 2, priority: 'urgent', seq: i + 1 }));
    }
    expect(ctrl.getStateStats().urgentQueueLength).toBeLessThanOrEqual(MAX_URGENT_QUEUE);

    releaseFirst();
    const [rFirst, bgRes, urgentRes] = await Promise.all([first, Promise.all(bgPromises), Promise.all(urgentPromises)]);
    expect(rFirst.bytes).toBeInstanceOf(Uint8Array);
    expect(bgRes.filter((r) => r?.canceled).length).toBeGreaterThanOrEqual(4);
    expect(urgentRes.filter((r) => r?.canceled).length).toBeGreaterThanOrEqual(3);
  });

  it('reuses singleton scratch buffers across multiple clips instead of allocating per-clip buffers', async () => {
    const ipc = createFakeIpc();
    const app = createFakeApp();
    const logger = { info: vi.fn(), warn: vi.fn() };
    const sender = createFakeSender(33);
    const seenInputBuffers = new Set();

    const ort = makeFakeOrt({
      runImpl: async (inputs) => {
        seenInputBuffers.add(inputs.src.data.buffer);
        return { pha: { data: new Float32Array(4).fill(0.5), dispose: vi.fn() } };
      },
    });

    registerCutoutIpc({ ipcMain: ipc, app, ort, modelPath: 'fake.onnx', logger, probeDml: false });
    await ipc.invoke('sibcut:cutout-ready', { sender });

    const r1 = await ipc.invoke('sibcut:cutout-run', { sender }, { sessionId: 'clip-a', rgba: makeFrame(), width: 2, height: 2 });
    const r2 = await ipc.invoke('sibcut:cutout-run', { sender }, { sessionId: 'clip-b', rgba: makeFrame(), width: 2, height: 2 });
    const r3 = await ipc.invoke('sibcut:cutout-run', { sender }, { sessionId: 'clip-c', rgba: makeFrame(), width: 2, height: 2 });

    expect(seenInputBuffers.size).toBe(1);
    expect(r1.bytes).toBe(r2.bytes);
    expect(r2.bytes).toBe(r3.bytes);
  });

  it('rejects a corrupt DML adapter via CPU correctness guard and picks the accurate DML device or CPU', async () => {
    const ipc = createFakeIpc();
    const app = createFakeApp();
    const logger = { info: vi.fn(), warn: vi.fn() };
    const sessions = new Map();

    const ort = makeFakeOrt({
      createImpl: async (_modelPath, opts) => {
        const ep = opts.executionProviders[0];
        const id = typeof ep === 'object' ? ep.deviceId : 'cpu';
        const sess = {
          inputNames: ['src'],
          outputNames: ['pha'],
          run: vi.fn(async () => {
            // deviceId=1 simulates corrupt Intel UHD output (maxAbs=0.95 vs CPU 0.85? wait: 0.9 vs 0.1 = 0.8)
            const val = id === 1 ? 0.05 : 0.85;
            return { pha: { data: new Float32Array(16).fill(val), dispose: vi.fn() } };
          }),
          release: vi.fn(async () => {}),
        };
        sessions.set(id, sess);
        return sess;
      },
    });

    const ctrl = registerCutoutIpc({ ipcMain: ipc, app, ort, modelPath: 'fake.onnx', logger });
    const res = await ipc.invoke('sibcut:cutout-ready', {});

    expect(res.provider).toBe('ort-node-dml-0');
    expect(ctrl.getStateStats().activeProvider).toBe('ort-node-dml-0');
    expect(sessions.get(1).release).toHaveBeenCalledTimes(1);
    expect(sessions.get(0).release).not.toHaveBeenCalled();
    expect(sessions.get('cpu').release).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls.some((c) => c[0].includes('rejecting dml(deviceId=1)') && c[0].includes('correctness guard'))).toBe(true);
    expect(logger.info.mock.calls[0][0]).toContain('maxAbs=0.000000');
  });

  it('falls back to CPU and reuses the probe CPU session when every DML device fails correctness', async () => {
    const ipc = createFakeIpc();
    const app = createFakeApp();
    const logger = { info: vi.fn(), warn: vi.fn() };
    let cpuCreateCount = 0;

    const ort = makeFakeOrt({
      createImpl: async (_modelPath, opts) => {
        const ep = opts.executionProviders[0];
        const id = typeof ep === 'object' ? ep.deviceId : 'cpu';
        if (id === 'cpu') cpuCreateCount++;
        return {
          inputNames: ['src'],
          outputNames: ['pha'],
          run: vi.fn(async () => ({
            pha: { data: new Float32Array(16).fill(id === 'cpu' ? 0.9 : 0.1), dispose: vi.fn() },
          })),
          release: vi.fn(async () => {}),
        };
      },
    });

    const ctrl = registerCutoutIpc({ ipcMain: ipc, app, ort, modelPath: 'fake.onnx', logger });
    const res = await ipc.invoke('sibcut:cutout-ready', {});

    expect(res.provider).toBe('ort-node-cpu');
    expect(ctrl.getStateStats().activeProvider).toBe('ort-node-cpu');
    expect(cpuCreateCount).toBe(1);
    expect(logger.info.mock.calls[0][0]).toContain('ort-node-cpu');
    expect(logger.info.mock.calls[0][0]).toContain('correctness guard');
  });
});
