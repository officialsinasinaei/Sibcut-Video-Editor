const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function resolveModelPath() {
  if (process.env.SIBCUT_CUTOUT_MODEL_PATH && fs.existsSync(process.env.SIBCUT_CUTOUT_MODEL_PATH)) {
    return process.env.SIBCUT_CUTOUT_MODEL_PATH;
  }
  const candidates = [
    path.join(__dirname, '..', 'src', 'media', 'models', 'ppmattingv2-human.onnx'),
    path.join(process.resourcesPath || '', 'models', 'ppmattingv2-human.onnx'),
  ];
  return candidates.find((p) => p && fs.existsSync(p)) || null;
}

function formatEp(ep) {
  return typeof ep === 'string' ? ep : `${ep.name}(deviceId=${ep.deviceId})`;
}

const NORM_LUT = new Float32Array(256);
for (let i = 0; i < 256; i++) NORM_LUT[i] = (i / 255 - 0.5) * 2;

function rgbaToNchw(rgba, width, height, out = null) {
  const plane = width * height;
  const dst = out && out.length === plane * 3 ? out : new Float32Array(plane * 3);
  const gOff = plane;
  const bOff = plane * 2;
  for (let i = 0, p = 0; i < plane; i++, p += 4) {
    dst[i] = NORM_LUT[rgba[p]];
    dst[gOff + i] = NORM_LUT[rgba[p + 1]];
    dst[bOff + i] = NORM_LUT[rgba[p + 2]];
  }
  return dst;
}

function registerCutoutIpc({
  ipcMain,
  app: appArg,
  ort: ortOverride = null,
  modelPath: modelPathOverride = null,
  logger = console,
} = {}) {
  let activeProvider = 'ort-node-cpu';
  let ort = ortOverride;
  let inferenceSession = null;
  let initPromise = null;
  const clipStates = new Map();
  const watchedSenders = new Set();

  // Two-lane priority-preemptive scheduler: 'urgent' (playhead/toggle/scrub) always preempts 'background'.
  const urgentQueue = [];
  const bgQueue = [];
  const latestUrgentSeq = new Map(); // senderId|clipKey -> latest request seq (supersedes stale scrub frames)
  let pumping = false;
  let warmDone = false;

  async function ensureSession() {
    if (inferenceSession) return inferenceSession;
    if (!initPromise) {
      initPromise = (async () => {
        if (!ort) ort = require('onnxruntime-node');
        const modelPath = modelPathOverride || resolveModelPath();
        if (!modelPath) throw new Error('PP-MattingV2 model file not found.');
        const pref = String(process.env.SIBCUT_ORT_EP || '').toLowerCase();
        const eps = pref === 'cpu'
          ? ['cpu']
          : [
              { name: 'dml', deviceId: 1 },
              { name: 'dml', deviceId: 0 },
              'cpu',
            ];
        const cpuThreads = Math.max(2, Math.min(8, os.cpus()?.length || 4));
        const failures = [];
        for (const ep of eps) {
          try {
            inferenceSession = await ort.InferenceSession.create(modelPath, {
              executionProviders: [ep],
              graphOptimizationLevel: 'all',
              enableCpuMemArena: true,
              enableMemPattern: true,
              logSeverityLevel: 3,
              ...(ep === 'cpu' ? { intraOpNumThreads: cpuThreads, interOpNumThreads: 1 } : {}),
            });
            activeProvider = typeof ep === 'string' ? `ort-node-${ep}` : `ort-node-dml-${ep.deviceId}`;
            const fallbackNote = failures.length ? ` after fallback from ${failures.join('; ')}` : '';
            logger?.info?.(`[cutout-ipc] initialized ${activeProvider} (${formatEp(ep)})${fallbackNote}`);
            return inferenceSession;
          } catch (err) {
            const reason = err?.message || String(err);
            failures.push(`${formatEp(ep)}: ${reason}`);
            logger?.warn?.(`[cutout-ipc] execution provider ${formatEp(ep)} failed: ${reason}`);
          }
        }
        throw new Error(`No ONNX Runtime execution provider available (${failures.join('; ')}).`);
      })().catch((err) => {
        initPromise = null;
        throw err;
      });
    }
    return initPromise;
  }

  /** Pre-compile DirectML session & warm first kernel pass without blocking urgent UI frames. */
  async function warmUpSession() {
    if (warmDone) return;
    try {
      const session = await ensureSession();
      if (warmDone) return;
      warmDone = true;
      if (urgentQueue.length > 0) return;
      const t0 = new Float32Array(3 * 512 * 512);
      const src = new ort.Tensor('float32', t0, [1, 3, 512, 512]);
      let out = null;
      try {
        out = await session.run({ [session.inputNames[0]]: src });
      } finally {
        src.dispose?.();
        for (const x of Object.values(out || {})) x?.dispose?.();
      }
    } catch (err) {
      logger?.warn?.(`[cutout-ipc] warmup skipped: ${err?.message || String(err)}`);
    }
  }

  function pump() {
    if (pumping) return;
    pumping = true;
    (async () => {
      try {
        while (urgentQueue.length || bgQueue.length) {
          const item = urgentQueue.length ? urgentQueue.shift() : bgQueue.shift();
          try {
            if (item.shouldSkip?.()) {
              item.resolve({ canceled: true });
              continue;
            }
            const res = await item.fn();
            item.resolve(res);
          } catch (err) {
            item.reject(err);
          }
        }
      } finally {
        pumping = false;
        if (urgentQueue.length || bgQueue.length) pump();
      }
    })();
  }

  function enqueue(fn, { priority = 'normal', shouldSkip = null, senderPrefix = null } = {}) {
    return new Promise((resolve, reject) => {
      const item = { fn, resolve, reject, shouldSkip, senderPrefix };
      if (priority === 'background') bgQueue.push(item);
      else urgentQueue.push(item);
      pump();
    });
  }

  function dropQueuedBackground(senderId) {
    const prefix = `${senderId}:`;
    for (let i = bgQueue.length - 1; i >= 0; i--) {
      if (!bgQueue[i].senderPrefix || bgQueue[i].senderPrefix === prefix) {
        const [dropped] = bgQueue.splice(i, 1);
        dropped.resolve({ canceled: true });
      }
    }
  }

  function clearSenderStates(senderId) {
    const prefix = `${senderId}:`;
    dropQueuedBackground(senderId);
    for (const k of Array.from(latestUrgentSeq.keys())) {
      if (k.startsWith(prefix)) latestUrgentSeq.delete(k);
    }
    return enqueue(() => {
      for (const key of Array.from(clipStates.keys())) {
        if (key.startsWith(prefix)) clipStates.delete(key);
      }
    }, { priority: 'urgent' });
  }

  function watchSender(sender) {
    if (!sender || typeof sender.id !== 'number' || watchedSenders.has(sender.id)) return;
    const senderId = sender.id;
    watchedSenders.add(senderId);
    sender.once?.('destroyed', () => {
      watchedSenders.delete(senderId);
      void clearSenderStates(senderId);
    });
    sender.on?.('did-start-navigation', (_e, _url, _isInPlace, isMainFrame) => {
      if (isMainFrame) void clearSenderStates(senderId);
    });
  }

  const electronApp = appArg || (() => { try { return require('electron').app; } catch { return null; } })();
  electronApp?.once?.('will-quit', () => {
    urgentQueue.length = 0;
    bgQueue.length = 0;
    clipStates.clear();
    void inferenceSession?.release?.().catch((err) => {
      logger?.warn?.(`[cutout-ipc] session release failed: ${err?.message || String(err)}`);
    });
    inferenceSession = null;
  });

  ipcMain.handle('sibcut:cutout-ready', async () => {
    await ensureSession();
    return {
      provider: activeProvider,
      totalMemMB: Math.round(os.totalmem() / 1048576),
      freeMemMB: Math.round(os.freemem() / 1048576),
    };
  });

  ipcMain.handle('sibcut:cutout-warm', () => {
    void enqueue(() => warmUpSession(), { priority: 'background' });
    return true;
  });

  ipcMain.handle('sibcut:cutout-reset', (event, sessionId) => {
    if (!sessionId) return true;
    const senderId = event?.sender?.id ?? 0;
    const key = `${senderId}:${String(sessionId)}`;
    latestUrgentSeq.delete(key);
    return enqueue(() => {
      clipStates.delete(key);
      return true;
    }, { priority: 'urgent' });
  });

  ipcMain.handle('sibcut:cutout-run', (event, payload = {}) => {
    const { sessionId = 'default', rgba, width, height, flipY = true, priority = 'normal', seq = 0 } = payload;
    if (!rgba || !Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) return null;
    const bytes = rgba instanceof Uint8Array
      ? rgba
      : new Uint8Array(rgba.buffer || rgba, rgba.byteOffset || 0, rgba.byteLength || rgba.length);
    const plane = width * height;
    if (bytes.byteLength < plane * 4) return null;
    const sender = event?.sender;
    watchSender(sender);
    const senderId = sender?.id ?? 0;
    const key = `${senderId}:${String(sessionId)}`;

    if (priority === 'urgent') {
      dropQueuedBackground(senderId);
      if (seq > 0) latestUrgentSeq.set(key, Math.max(latestUrgentSeq.get(key) || 0, seq));
    }

    const shouldSkip = () => {
      if (sender?.isDestroyed?.()) return true;
      if (priority === 'urgent' && seq > 0 && (latestUrgentSeq.get(key) || 0) > seq) return true;
      return false;
    };

    return enqueue(async () => {
      const session = await ensureSession();
      warmDone = true;
      const t0 = performance.now();
      let clipState = clipStates.get(key);
      if (!clipState) {
        clipState = { nchw: null, matte: null };
        clipStates.set(key, clipState);
      }
      clipState.nchw = rgbaToNchw(bytes, width, height, clipState.nchw);
      const srcTensor = new ort.Tensor('float32', clipState.nchw, [1, 3, height, width]);
      let out = null;
      try {
        out = await session.run({ [session.inputNames[0]]: srcTensor });
        const pha = out[session.outputNames[0]].data;
        const matteBytes = clipState.matte && clipState.matte.length === plane
          ? clipState.matte
          : (clipState.matte = new Uint8Array(plane));
        for (let y = 0; y < height; y++) {
          const srcRow = y * width;
          const dstRow = (flipY ? height - 1 - y : y) * width;
          for (let x = 0; x < width; x++) {
            const v = pha[srcRow + x];
            matteBytes[dstRow + x] = v <= 0 ? 0 : v >= 1 ? 255 : (v * 255 + 0.5) | 0;
          }
        }
        return {
          bytes: matteBytes,
          width,
          height,
          inferenceMs: performance.now() - t0,
        };
      } finally {
        srcTensor.dispose?.();
        for (const t of Object.values(out || {})) t?.dispose?.();
      }
    }, { priority, shouldSkip, senderPrefix: `${senderId}:` });
  });

  return {
    warmUp: () => enqueue(() => warmUpSession(), { priority: 'background' }),
    getStateStats: () => ({
      clipStateCount: clipStates.size,
      urgentQueueLength: urgentQueue.length,
      bgQueueLength: bgQueue.length,
      activeProvider,
    }),
  };
}

module.exports = { registerCutoutIpc, rgbaToNchw, resolveModelPath };
