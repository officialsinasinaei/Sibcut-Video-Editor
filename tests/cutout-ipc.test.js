import { EventEmitter } from 'node:events';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { registerCutoutIpc, rgbaToNchw } from '../electron/cutout-ipc.cjs';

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

    registerCutoutIpc({ ipcMain: ipc, app, ort, modelPath: 'fake.onnx', logger });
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

    const ctrl = registerCutoutIpc({ ipcMain: ipc, app, ort, modelPath: 'fake.onnx', logger });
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

  it('reuses the destination buffer in rgbaToNchw when dimensions match', () => {
    const rgba = new Uint8Array([255, 0, 128, 255, 0, 255, 0, 255]);
    const buf = new Float32Array(6);
    const out = rgbaToNchw(rgba, 2, 1, buf);
    expect(out).toBe(buf);
    expect(out[0]).toBeCloseTo(1, 5);
    expect(out[1]).toBeCloseTo(-1, 5);
    expect(out[2]).toBeCloseTo(-1, 5);
    expect(out[3]).toBeCloseTo(1, 5);
  });
});
