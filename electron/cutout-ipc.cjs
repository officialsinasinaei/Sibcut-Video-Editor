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

function buildProbeInput(width = 512, height = 512) {
  const plane = width * height;
  const out = new Float32Array(plane * 3);
  const gOff = plane;
  const bOff = plane * 2;
  const cx = width * 0.5;
  const cyHead = height * 0.28;
  const cyTorso = height * 0.68;
  for (let y = 0; y < height; y++) {
    const ny = y / Math.max(1, height - 1);
    const dyHead = (y - cyHead) / (height * 0.14);
    const dyTorso = (y - cyTorso) / (height * 0.34);
    for (let x = 0; x < width; x++) {
      const nx = x / Math.max(1, width - 1);
      const dxHead = (x - cx) / (width * 0.11);
      const dxTorso = (x - cx) / (width * 0.22);
      const inHead = dxHead * dxHead + dyHead * dyHead <= 1;
      const inTorso = dxTorso * dxTorso + dyTorso * dyTorso <= 1;
      const i = y * width + x;
      if (inHead) {
        out[i] = 0.62 - nx * 0.12;
        out[gOff + i] = 0.32 - ny * 0.10;
        out[bOff + i] = 0.12 + nx * 0.08;
      } else if (inTorso) {
        out[i] = -0.35 + ny * 0.18;
        out[gOff + i] = -0.25 + nx * 0.15;
        out[bOff + i] = 0.10 + ny * 0.12;
      } else {
        out[i] = -0.75 + ny * 0.35;
        out[gOff + i] = -0.70 + nx * 0.30;
        out[bOff + i] = -0.60 + (nx + ny) * 0.15;
      }
    }
  }
  return out;
}

function compareMatteOutputs(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) {
    return { maxAbs: Infinity, badRatio: 1, meanAbs: Infinity };
  }
  let maxAbs = 0;
  let sumAbs = 0;
  let bad = 0;
  for (let i = 0; i < a.length; i++) {
    const d = Math.abs(a[i] - b[i]);
    if (d > maxAbs) maxAbs = d;
    sumAbs += d;
    if (d > 0.01) bad++;
  }
  return { maxAbs, meanAbs: sumAbs / a.length, badRatio: bad / a.length };
}

const DML_CORRECTNESS_MAX_ABS = 0.01;
const DML_FAST_ACCEPT_MS = 25;
const MAX_URGENT_QUEUE = 4;
const MAX_BG_QUEUE = 8;

function registerCutoutIpc({
  ipcMain,
  app: appArg,
  ort: ortOverride = null,
  modelPath: modelPathOverride = null,
  logger = console,
  probeDml = true,
} = {}) {
  let activeProvider = 'ort-node-cpu';
  let ort = ortOverride;
  let inferenceSession = null;
  let initPromise = null;
  let sharedNchw = null;
  let sharedMatte = null;
  const clipStates = new Map();
  const watchedSenders = new Set();

  // Two-lane priority-preemptive scheduler: 'urgent' (playhead/toggle/scrub) always preempts 'background'.
  const urgentQueue = [];
  const bgQueue = [];
  const latestUrgentSeq = new Map(); // senderId|clipKey -> latest request seq (supersedes stale scrub frames)
  let pumping = false;
  let warmDone = false;

  async function runProbePass(session, inputBuf, dims = [1, 3, 512, 512], capture = false) {
    const src = new ort.Tensor('float32', inputBuf, dims);
    let out = null;
    try {
      out = await session.run({ [session.inputNames[0]]: src });
      if (!capture) return null;
      const data = out[session.outputNames[0]]?.data;
      return data ? new Float32Array(data) : null;
    } finally {
      src.dispose?.();
      for (const x of Object.values(out || {})) x?.dispose?.();
    }
  }

  async function runDummyPass(session, dims = [1, 3, 512, 512]) {
    const len = dims[1] * dims[2] * dims[3];
    if (!sharedNchw || sharedNchw.length !== len) sharedNchw = new Float32Array(len);
    await runProbePass(session, sharedNchw, dims, false);
  }

  async function createSessionForEp(modelPath, ep) {
    const isDml = typeof ep === 'object' && ep?.name === 'dml';
    const cpuThreads = Math.max(2, Math.min(8, os.cpus()?.length || 4));
    return ort.InferenceSession.create(modelPath, {
      executionProviders: [ep],
      // Measured on DirectML RTX 3050: 'basic' runs ~11.8-12.6ms vs ~23.5ms for 'all'.
      graphOptimizationLevel: isDml ? 'basic' : 'all',
      // Per Microsoft ONNX Runtime DirectML docs: sequential + disabled mem pattern/CPU arena prevent memory hoarding.
      executionMode: 'sequential',
      enableCpuMemArena: !isDml,
      enableMemPattern: !isDml,
      logSeverityLevel: 3,
      ...(ep === 'cpu' ? { intraOpNumThreads: cpuThreads, interOpNumThreads: 1 } : {}),
    });
  }

  async function ensureSession() {
    if (inferenceSession) return inferenceSession;
    if (!initPromise) {
      initPromise = (async () => {
        if (!ort) ort = require('onnxruntime-node');
        const modelPath = modelPathOverride || resolveModelPath();
        if (!modelPath) throw new Error('PP-MattingV2 model file not found.');
        const pref = String(process.env.SIBCUT_ORT_EP || '').toLowerCase();
        const failures = [];
        let cpuSession = null;
        let cpuProbeOut = null;

        const ensureCpuRef = async (probeInput, dims) => {
          if (!cpuSession) cpuSession = await createSessionForEp(modelPath, 'cpu');
          if (!cpuProbeOut) cpuProbeOut = await runProbePass(cpuSession, probeInput, dims, true);
          return cpuProbeOut;
        };

        if (pref !== 'cpu') {
          const dmlCandidates = [
            { name: 'dml', deviceId: 1 },
            { name: 'dml', deviceId: 0 },
          ];
          const probeDims = [1, 3, 512, 512];
          const probeInput = probeDml ? buildProbeInput(512, 512) : null;
          const probed = [];
          let best = null;
          for (const ep of dmlCandidates) {
            let sess = null;
            try {
              sess = await createSessionForEp(modelPath, ep);
              if (!probeDml) {
                inferenceSession = sess;
                activeProvider = `ort-node-dml-${ep.deviceId}`;
                const fallbackNote = failures.length ? ` after fallback from ${failures.join('; ')}` : '';
                logger?.info?.(`[cutout-ipc] initialized ${activeProvider} (${formatEp(ep)})${fallbackNote}`);
                return inferenceSession;
              }
              // 1 warmup + 1 timed correctness probe frame so only fast, numerically accurate GPUs win.
              await runProbePass(sess, probeInput, probeDims, false);
              const t0 = performance.now();
              const dmlOut = await runProbePass(sess, probeInput, probeDims, true);
              const ms = performance.now() - t0;

              let diff = null;
              try {
                const refOut = await ensureCpuRef(probeInput, probeDims);
                diff = compareMatteOutputs(dmlOut, refOut);
              } catch (cpuErr) {
                logger?.warn?.(`[cutout-ipc] CPU correctness reference failed: ${cpuErr?.message || String(cpuErr)}`);
              }
              if (diff && !(diff.maxAbs < DML_CORRECTNESS_MAX_ABS)) {
                const detail = `maxAbs=${diff.maxAbs.toFixed(6)}, badPx=${(diff.badRatio * 100).toFixed(1)}%`;
                await sess.release?.().catch(() => {});
                failures.push(`${formatEp(ep)}: failed correctness guard (${detail})`);
                logger?.warn?.(`[cutout-ipc] rejecting ${formatEp(ep)} (${ms.toFixed(1)}ms) — failed correctness guard vs CPU (${detail})`);
                continue;
              }

              const accNote = diff ? ` maxAbs=${diff.maxAbs.toFixed(6)}` : '';
              probed.push(`${formatEp(ep)}=${ms.toFixed(1)}ms${accNote}`);
              if (!best || ms < best.ms) {
                if (best) await best.session.release?.().catch(() => {});
                best = { ep, session: sess, ms, maxAbs: diff ? diff.maxAbs : null };
                // Short-circuit when a verified discrete GPU is already well under real-time budget,
                // avoiding slow/unstable integrated-GPU DirectML compilation on Optimus laptops.
                if (diff && ms < DML_FAST_ACCEPT_MS) break;
              } else {
                await sess.release?.().catch(() => {});
              }
            } catch (err) {
              if (sess) await sess.release?.().catch(() => {});
              const reason = err?.message || String(err);
              failures.push(`${formatEp(ep)}: ${reason}`);
              logger?.warn?.(`[cutout-ipc] execution provider ${formatEp(ep)} failed: ${reason}`);
            }
          }
          if (best) {
            if (cpuSession) {
              await cpuSession.release?.().catch(() => {});
              cpuSession = null;
            }
            inferenceSession = best.session;
            warmDone = true;
            activeProvider = `ort-node-dml-${best.ep.deviceId}`;
            const others = probed.filter((p) => !p.startsWith(`${formatEp(best.ep)}=`));
            const cmp = others.length ? `; compared ${others.join(', ')}` : '';
            const acc = best.maxAbs !== null ? `, maxAbs=${best.maxAbs.toFixed(6)}` : '';
            const fallbackNote = failures.length ? ` after fallback from ${failures.join('; ')}` : '';
            logger?.info?.(`[cutout-ipc] initialized ${activeProvider} (${formatEp(best.ep)}, probe=${best.ms.toFixed(1)}ms${acc}${cmp})${fallbackNote}`);
            return inferenceSession;
          }
        }

        try {
          inferenceSession = cpuSession || (await createSessionForEp(modelPath, 'cpu'));
          cpuSession = null;
          activeProvider = 'ort-node-cpu';
          const fallbackNote = failures.length ? ` after fallback from ${failures.join('; ')}` : '';
          logger?.info?.(`[cutout-ipc] initialized ${activeProvider} (cpu)${fallbackNote}`);
          return inferenceSession;
        } catch (err) {
          const reason = err?.message || String(err);
          failures.push(`cpu: ${reason}`);
          logger?.warn?.(`[cutout-ipc] execution provider cpu failed: ${reason}`);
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
      await runDummyPass(session);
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

  function enqueue(fn, { priority = 'normal', shouldSkip = null, senderPrefix = null, essential = false } = {}) {
    return new Promise((resolve, reject) => {
      const item = { fn, resolve, reject, shouldSkip, senderPrefix, essential };
      if (priority === 'background') {
        if (!essential && bgQueue.length >= MAX_BG_QUEUE) {
          resolve({ canceled: true });
          return;
        }
        bgQueue.push(item);
      } else {
        if (!essential && urgentQueue.length >= MAX_URGENT_QUEUE) {
          const dropIdx = urgentQueue.findIndex((q) => !q.essential);
          if (dropIdx >= 0) {
            const [dropped] = urgentQueue.splice(dropIdx, 1);
            dropped.resolve({ canceled: true });
          } else {
            resolve({ canceled: true });
            return;
          }
        }
        urgentQueue.push(item);
      }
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
    }, { priority: 'urgent', essential: true });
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
    sharedNchw = null;
    sharedMatte = null;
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
    }, { priority: 'urgent', essential: true });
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
        clipState = { lastUsed: Date.now() };
        clipStates.set(key, clipState);
      } else {
        clipState.lastUsed = Date.now();
      }
      // Reuse singleton scratch buffers inside the serialized session so native/JS heap stays flat across clips.
      sharedNchw = rgbaToNchw(bytes, width, height, sharedNchw);
      const srcTensor = new ort.Tensor('float32', sharedNchw, [1, 3, height, width]);
      let out = null;
      try {
        out = await session.run({ [session.inputNames[0]]: srcTensor });
        const pha = out[session.outputNames[0]].data;
        const matteBytes = sharedMatte && sharedMatte.length === plane
          ? sharedMatte
          : (sharedMatte = new Uint8Array(plane));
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

module.exports = {
  registerCutoutIpc,
  rgbaToNchw,
  resolveModelPath,
  buildProbeInput,
  compareMatteOutputs,
  DML_CORRECTNESS_MAX_ABS,
  MAX_URGENT_QUEUE,
  MAX_BG_QUEUE,
};
