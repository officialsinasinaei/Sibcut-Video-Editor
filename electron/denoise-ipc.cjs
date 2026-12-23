'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MODEL_FILENAME = 'dpdfnet2_48khz_hr.onnx';
const DEFAULT_SAMPLE_RATE = 48000;
const CACHE_MAGIC = Buffer.from('DFDN', 'ascii');
const CACHE_VERSION = 1;
const CACHE_HEADER_BYTES = 20;

function resolveModelDir() {
  if (process.env.SIBCUT_DPDFNET_MODEL_PATH) {
    return path.dirname(path.resolve(process.env.SIBCUT_DPDFNET_MODEL_PATH));
  }
  const candidates = [
    path.join(__dirname, '..', 'build', 'dpdfnet'),
    path.join(process.resourcesPath || '', 'models', 'dpdfnet'),
  ];
  return candidates.find((d) => d && fs.existsSync(path.join(d, MODEL_FILENAME))) || candidates[0];
}

function resolveModelPath() {
  if (process.env.SIBCUT_DPDFNET_MODEL_PATH && fs.existsSync(process.env.SIBCUT_DPDFNET_MODEL_PATH)) {
    return path.resolve(process.env.SIBCUT_DPDFNET_MODEL_PATH);
  }
  const candidates = [
    path.join(__dirname, '..', 'build', 'dpdfnet', MODEL_FILENAME),
    path.join(process.resourcesPath || '', 'models', 'dpdfnet', MODEL_FILENAME),
  ];
  return candidates.find((p) => p && fs.existsSync(p)) || null;
}

// --- Minimal protobuf reader for ONNX top-level metadata_props (field 14) ---

function readVarint(buf, offset) {
  let val = 0n;
  let shift = 0n;
  let i = offset;
  while (i < buf.length) {
    const byte = BigInt(buf[i++]);
    val |= (byte & 0x7fn) << shift;
    if ((byte & 0x80n) === 0n) return [Number(val), i];
    shift += 7n;
  }
  throw new Error('Truncated protobuf varint in ONNX model');
}

function parseStringStringEntry(buf, start, end) {
  let i = start;
  let key = '';
  let value = '';
  while (i < end) {
    const [tag, next] = readVarint(buf, i);
    i = next;
    const fieldNumber = tag >> 3;
    const wireType = tag & 7;
    if (wireType === 2) {
      const [len, strStart] = readVarint(buf, i);
      const str = buf.toString('utf8', strStart, strStart + len);
      if (fieldNumber === 1) key = str;
      else if (fieldNumber === 2) value = str;
      i = strStart + len;
    } else if (wireType === 0) {
      const [, n] = readVarint(buf, i);
      i = n;
    } else if (wireType === 1) {
      i += 8;
    } else if (wireType === 5) {
      i += 4;
    } else {
      break;
    }
  }
  return [key, value];
}

function parseOnnxMetadata(filePath) {
  const buf = fs.readFileSync(filePath);
  const meta = {};
  let i = 0;
  while (i < buf.length) {
    const [tag, next] = readVarint(buf, i);
    i = next;
    const fieldNumber = tag >> 3;
    const wireType = tag & 7;
    if (wireType === 0) {
      const [, n] = readVarint(buf, i);
      i = n;
    } else if (wireType === 1) {
      i += 8;
    } else if (wireType === 5) {
      i += 4;
    } else if (wireType === 2) {
      const [len, dataStart] = readVarint(buf, i);
      if (fieldNumber === 14) {
        const [k, v] = parseStringStringEntry(buf, dataStart, dataStart + len);
        if (k) meta[k] = v;
      }
      i = dataStart + len;
    } else {
      break;
    }
  }
  return meta;
}

function buildInitialStateFromMetadata(meta) {
  const stateSize = Number(meta.state_size);
  const erbSize = Number(meta.erb_norm_state_size);
  const specSize = Number(meta.spec_norm_state_size);
  if (!Number.isInteger(stateSize) || stateSize <= 0) {
    throw new Error('DPDFNet ONNX metadata missing valid state_size.');
  }
  const initState = new Float32Array(stateSize);
  if (meta.erb_norm_init && Number.isInteger(erbSize) && erbSize > 0) {
    const erb = meta.erb_norm_init.split(',');
    const count = Math.min(erbSize, erb.length, initState.length);
    for (let i = 0; i < count; i++) initState[i] = Number(erb[i]);
  }
  if (meta.spec_norm_init && Number.isInteger(specSize) && specSize > 0) {
    const spec = meta.spec_norm_init.split(',');
    const offset = Number.isInteger(erbSize) ? erbSize : 0;
    const count = Math.min(specSize, spec.length, Math.max(0, initState.length - offset));
    for (let i = 0; i < count; i++) initState[offset + i] = Number(spec[i]);
  }
  return initState;
}

// --- Pure JS FFT (radix-2 Cooley-Tukey + Bluestein for arbitrary N like 960/320) ---

function nextPow2(x) {
  let p = 1;
  while (p < x) p <<= 1;
  return p;
}

function createRadix2Fft(size) {
  const levels = Math.round(Math.log2(size));
  const cosTable = new Float64Array(size / 2);
  const sinTable = new Float64Array(size / 2);
  for (let i = 0; i < size / 2; i++) {
    const angle = (-2 * Math.PI * i) / size;
    cosTable[i] = Math.cos(angle);
    sinTable[i] = Math.sin(angle);
  }
  const bitRev = new Uint32Array(size);
  for (let i = 0; i < size; i++) {
    let x = i;
    let r = 0;
    for (let b = 0; b < levels; b++) {
      r = (r << 1) | (x & 1);
      x >>= 1;
    }
    bitRev[i] = r;
  }

  return function transform(real, imag, inverse = false) {
    for (let i = 0; i < size; i++) {
      const j = bitRev[i];
      if (j > i) {
        const tr = real[i]; real[i] = real[j]; real[j] = tr;
        const ti = imag[i]; imag[i] = imag[j]; imag[j] = ti;
      }
    }
    const sign = inverse ? -1 : 1;
    for (let half = 1; half < size; half <<= 1) {
      const step = half << 1;
      const tableStep = size / step;
      for (let i = 0; i < size; i += step) {
        for (let k = 0; k < half; k++) {
          const ti = k * tableStep;
          const wr = cosTable[ti];
          const wi = sign * sinTable[ti];
          const a = i + k;
          const b = a + half;
          const xr = real[b] * wr - imag[b] * wi;
          const xi = real[b] * wi + imag[b] * wr;
          real[b] = real[a] - xr;
          imag[b] = imag[a] - xi;
          real[a] += xr;
          imag[a] += xi;
        }
      }
    }
    if (inverse) {
      const inv = 1 / size;
      for (let i = 0; i < size; i++) {
        real[i] *= inv;
        imag[i] *= inv;
      }
    }
  };
}

function createBluesteinFft(n) {
  const m = nextPow2(2 * n - 1);
  const fftM = createRadix2Fft(m);

  const cosChirp = new Float64Array(n);
  const sinChirp = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const j = (i * i) % (2 * n);
    const angle = (Math.PI * j) / n;
    cosChirp[i] = Math.cos(angle);
    sinChirp[i] = Math.sin(angle);
  }

  const bRe = new Float64Array(m);
  const bIm = new Float64Array(m);
  bRe[0] = cosChirp[0];
  bIm[0] = sinChirp[0];
  for (let i = 1; i < n; i++) {
    bRe[i] = bRe[m - i] = cosChirp[i];
    bIm[i] = bIm[m - i] = sinChirp[i];
  }
  fftM(bRe, bIm, false);

  const aRe = new Float64Array(m);
  const aIm = new Float64Array(m);
  const cRe = new Float64Array(m);
  const cIm = new Float64Array(m);
  const freqBins = (n >> 1) + 1;

  function forwardComplex(inRe, inIm) {
    aRe.fill(0);
    aIm.fill(0);
    for (let i = 0; i < n; i++) {
      const xr = inRe[i];
      const xi = inIm ? inIm[i] : 0;
      const cr = cosChirp[i];
      const ci = -sinChirp[i];
      aRe[i] = xr * cr - xi * ci;
      aIm[i] = xr * ci + xi * cr;
    }
    fftM(aRe, aIm, false);
    for (let i = 0; i < m; i++) {
      cRe[i] = aRe[i] * bRe[i] - aIm[i] * bIm[i];
      cIm[i] = aRe[i] * bIm[i] + aIm[i] * bRe[i];
    }
    fftM(cRe, cIm, true);
  }

  const fullRe = new Float64Array(n);
  const fullIm = new Float64Array(n);

  return {
    n,
    freqBins,
    rfft(timeFrame, outRe, outIm) {
      forwardComplex(timeFrame, null);
      for (let i = 0; i < freqBins; i++) {
        const cr = cosChirp[i];
        const ci = -sinChirp[i];
        outRe[i] = cRe[i] * cr - cIm[i] * ci;
        outIm[i] = cRe[i] * ci + cIm[i] * cr;
      }
    },
    irfft(inRe, inIm, outTime) {
      // Conjugate input spectrum into full Hermitian array, run forward FFT, conjugate & divide by N.
      fullRe[0] = inRe[0];
      fullIm[0] = 0;
      for (let k = 1; k < freqBins; k++) {
        fullRe[k] = inRe[k];
        fullIm[k] = -inIm[k];
      }
      for (let k = freqBins; k < n; k++) {
        const src = n - k;
        fullRe[k] = inRe[src];
        fullIm[k] = inIm[src];
      }
      forwardComplex(fullRe, fullIm);
      const invN = 1 / n;
      for (let i = 0; i < n; i++) {
        const cr = cosChirp[i];
        const ci = -sinChirp[i];
        outTime[i] = (cRe[i] * cr - cIm[i] * ci) * invN;
      }
    },
  };
}

function makeVorbisWindow(winLen) {
  const half = winLen / 2;
  const win = new Float32Array(winLen);
  for (let i = 0; i < winLen; i++) {
    const s = Math.sin((0.5 * Math.PI * (i + 0.5)) / half);
    win[i] = Math.sin(0.5 * Math.PI * s * s);
  }
  return win;
}

function reflectIndex(idx, len) {
  if (len <= 1) return 0;
  let i = idx;
  while (i < 0 || i >= len) {
    if (i < 0) i = -i;
    if (i >= len) i = 2 * len - 2 - i;
  }
  return i;
}

function buildCenterPadded(input, winLen, hopSize) {
  // Matches infer_dpdfnet_onnx.py: pad(x, (0, win_len), constant) then center reflect pad (hop, hop).
  const paddedLen = input.length + winLen;
  const centerPad = hopSize;
  const totalLen = paddedLen + centerPad * 2;
  const out = new Float32Array(totalLen);
  for (let i = 0; i < totalLen; i++) {
    const srcIdx = reflectIndex(i - centerPad, paddedLen);
    out[i] = srcIdx < input.length ? input[srcIdx] : 0;
  }
  return out;
}

// --- Windowed-sinc resampler (pure JS, anti-aliased) ---

function resampleChannel(input, srcSr, dstSr) {
  if (!input || input.length === 0) return new Float32Array(0);
  if (srcSr === dstSr) return input instanceof Float32Array ? input : Float32Array.from(input);
  const ratio = dstSr / srcSr;
  const outLen = Math.max(1, Math.round(input.length * ratio));
  const out = new Float32Array(outLen);
  const zeroCrossings = 12;
  const cutoff = Math.min(1, ratio);
  const halfWidth = Math.ceil(zeroCrossings / cutoff);
  const invWindow = Math.PI / halfWidth;

  for (let i = 0; i < outLen; i++) {
    const center = i / ratio;
    const start = Math.max(0, Math.floor(center - halfWidth));
    const end = Math.min(input.length - 1, Math.ceil(center + halfWidth));
    let acc = 0;
    let norm = 0;
    for (let j = start; j <= end; j++) {
      const dx = j - center;
      const x = dx * cutoff;
      const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
      const t = dx * invWindow;
      const win = Math.abs(t) <= Math.PI ? 0.42 + 0.5 * Math.cos(t) + 0.08 * Math.cos(2 * t) : 0;
      const w = sinc * win;
      acc += input[j] * w;
      norm += w;
    }
    out[i] = norm > 1e-8 ? acc / norm : 0;
  }
  return out;
}

function fitLength(input, targetLen) {
  if (input.length === targetLen) return input;
  const out = new Float32Array(targetLen);
  const copyLen = Math.min(input.length, targetLen);
  out.set(input.subarray(0, copyLen), 0);
  return out;
}

// --- Disk cache helpers ---

function cacheFilePath(cacheDir, cacheKey) {
  const hash = crypto.createHash('sha256').update(String(cacheKey)).digest('hex');
  return path.join(cacheDir, `${hash}.dfdn`);
}

function writeCacheEntry(cacheDir, cacheKey, pcm, sampleRate, channels) {
  fs.mkdirSync(cacheDir, { recursive: true });
  const filePath = cacheFilePath(cacheDir, cacheKey);
  const frames = Math.floor(pcm.length / channels);
  const header = Buffer.allocUnsafe(CACHE_HEADER_BYTES);
  CACHE_MAGIC.copy(header, 0);
  header.writeUInt32LE(CACHE_VERSION, 4);
  header.writeUInt32LE(sampleRate >>> 0, 8);
  header.writeUInt32LE(channels >>> 0, 12);
  header.writeUInt32LE(frames >>> 0, 16);
  const payload = Buffer.from(pcm.buffer, pcm.byteOffset, frames * channels * 4);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, Buffer.concat([header, payload]));
  fs.renameSync(tmpPath, filePath);
}

function readCacheEntry(cacheDir, cacheKey) {
  if (!cacheKey || typeof cacheKey !== 'string') return { found: false };
  const filePath = cacheFilePath(cacheDir, cacheKey);
  if (!fs.existsSync(filePath)) return { found: false };
  try {
    const raw = fs.readFileSync(filePath);
    if (raw.length < CACHE_HEADER_BYTES) return { found: false };
    if (!raw.subarray(0, 4).equals(CACHE_MAGIC)) return { found: false };
    const version = raw.readUInt32LE(4);
    if (version !== CACHE_VERSION) return { found: false };
    const sampleRate = raw.readUInt32LE(8);
    const channels = raw.readUInt32LE(12);
    const frames = raw.readUInt32LE(16);
    const expectedBytes = CACHE_HEADER_BYTES + frames * channels * 4;
    if (!sampleRate || !channels || raw.length !== expectedBytes) return { found: false };
    const copy = Buffer.allocUnsafe(frames * channels * 4);
    raw.copy(copy, 0, CACHE_HEADER_BYTES, expectedBytes);
    const pcm = new Float32Array(copy.buffer, copy.byteOffset, frames * channels);
    return { found: true, pcm, sampleRate, channels };
  } catch {
    return { found: false };
  }
}

function toFloat32Array(raw) {
  if (raw instanceof Float32Array) return raw;
  if (ArrayBuffer.isView(raw)) {
    const aligned = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    return new Float32Array(aligned.buffer, aligned.byteOffset, Math.floor(aligned.byteLength / 4));
  }
  if (raw instanceof ArrayBuffer) {
    return new Float32Array(raw);
  }
  return null;
}

// --- Main IPC registration ---

function registerDenoiseIpc({
  ipcMain,
  app: appArg,
  ort: ortOverride = null,
  modelPath: modelPathOverride = null,
  cacheDir: cacheDirOverride = null,
  logger = console,
} = {}) {
  const electronApp = appArg || (() => { try { return require('electron').app; } catch { return null; } })();
  const getCacheDir = () => cacheDirOverride || path.join(electronApp.getPath('userData'), 'denoise-cache');

  let ort = ortOverride;
  let session = null;
  let modelInfo = null;
  let initPromise = null;
  let jobChain = Promise.resolve();
  const canceledJobs = new Set();

  async function ensureSession() {
    if (session && modelInfo) return { session, modelInfo };
    if (!initPromise) {
      initPromise = (async () => {
        if (!ort) ort = require('onnxruntime-node');
        const resolvedPath = modelPathOverride || resolveModelPath();
        if (!resolvedPath || !fs.existsSync(resolvedPath)) {
          throw new Error(`DPDFNet model not found (${MODEL_FILENAME}). Run npm run fetch:dpdfnet.`);
        }
        const meta = parseOnnxMetadata(resolvedPath);
        const sampleRate = Number(meta.sample_rate) || DEFAULT_SAMPLE_RATE;
        const winLen = Number(meta.n_fft || meta.window_length) || Math.round(sampleRate * 0.02);
        const hopSize = Number(meta.hop_length) || (winLen >> 1);
        const freqBins = Number(meta.freq_bins) || ((winLen >> 1) + 1);
        const initState = buildInitialStateFromMetadata(meta);
        const cpuThreads = Math.max(1, Math.min(4, os.cpus()?.length || 2));

        const created = await ort.InferenceSession.create(resolvedPath, {
          executionProviders: ['cpu'],
          graphOptimizationLevel: 'all',
          executionMode: 'sequential',
          intraOpNumThreads: cpuThreads,
          interOpNumThreads: 1,
          logSeverityLevel: 3,
        });

        session = created;
        modelInfo = {
          path: resolvedPath,
          name: path.basename(resolvedPath),
          sampleRate,
          winLen,
          hopSize,
          freqBins,
          initState,
          stateSize: initState.length,
          inSpec: created.inputNames[0] || 'spec',
          inState: created.inputNames[1] || 'state_in',
          outSpec: created.outputNames[0] || 'spec_e',
          outState: created.outputNames[1] || 'state_out',
          window: makeVorbisWindow(winLen),
          fft: createBluesteinFft(winLen),
        };
        logger?.info?.(`[denoise-ipc] loaded ${modelInfo.name} (${sampleRate}Hz, n_fft=${winLen}, hop=${hopSize}, state=${initState.length})`);
        return { session, modelInfo };
      })().catch((err) => {
        initPromise = null;
        throw err;
      });
    }
    return initPromise;
  }

  async function denoiseSingleChannel(sess, info, channelPcm, inputSampleRate, {
    jobId,
    channelIndex,
    totalChannels,
    emitProgress,
  }) {
    const { sampleRate: modelSr, winLen, hopSize, freqBins, window, fft, initState } = info;
    const origLen = channelPcm.length;
    if (origLen === 0) return new Float32Array(0);

    const modelPcm = inputSampleRate === modelSr
      ? channelPcm
      : resampleChannel(channelPcm, inputSampleRate, modelSr);
    const padded = buildCenterPadded(modelPcm, winLen, hopSize);
    const numFrames = Math.max(0, 1 + Math.floor((padded.length - winLen) / hopSize));
    if (numFrames === 0) return new Float32Array(origLen);

    const timeBuf = new Float64Array(winLen);
    const reBuf = new Float64Array(freqBins);
    const imBuf = new Float64Array(freqBins);
    const specFrameData = new Float32Array(freqBins * 2);
    const stateBuf = new Float32Array(initState);

    const olaLen = (numFrames - 1) * hopSize + winLen;
    const ola = new Float32Array(olaLen);
    const env = new Float32Array(olaLen);
    const invTimeBuf = new Float64Array(winLen);

    let lastEmitTime = 0;
    let lastEmitPct = -1;

    for (let t = 0; t < numFrames; t++) {
      if (jobId && canceledJobs.has(jobId)) {
        const err = new Error('Denoise canceled');
        err.code = 'CANCELED';
        throw err;
      }

      const start = t * hopSize;
      for (let i = 0; i < winLen; i++) {
        timeBuf[i] = padded[start + i] * window[i];
      }
      fft.rfft(timeBuf, reBuf, imBuf);
      for (let k = 0; k < freqBins; k++) {
        specFrameData[k * 2] = reBuf[k];
        specFrameData[k * 2 + 1] = imBuf[k];
      }

      const specTensor = new ort.Tensor('float32', specFrameData, [1, 1, freqBins, 2]);
      const stateTensor = new ort.Tensor('float32', stateBuf, [info.stateSize]);
      let out = null;
      try {
        out = await sess.run({
          [info.inSpec]: specTensor,
          [info.inState]: stateTensor,
        });
        const outSpecData = out[info.outSpec].data;
        const outStateData = out[info.outState].data;
        stateBuf.set(outStateData);

        for (let k = 0; k < freqBins; k++) {
          reBuf[k] = outSpecData[k * 2];
          imBuf[k] = outSpecData[k * 2 + 1];
        }
      } finally {
        specTensor.dispose?.();
        stateTensor.dispose?.();
        for (const tensor of Object.values(out || {})) tensor?.dispose?.();
      }

      fft.irfft(reBuf, imBuf, invTimeBuf);
      for (let i = 0; i < winLen; i++) {
        const w = window[i];
        ola[start + i] += invTimeBuf[i] * w;
        env[start + i] += w * w;
      }

      if (emitProgress) {
        const overall = (channelIndex + (t + 1) / numFrames) / totalChannels;
        const pct = Math.round(overall * 100);
        const now = Date.now();
        if (pct !== lastEmitPct && (now - lastEmitTime >= 120 || t === numFrames - 1)) {
          lastEmitPct = pct;
          lastEmitTime = now;
          emitProgress(overall, `Removing noise… ${pct}%`);
        }
      }
    }

    // Normalize by OLA window-squared envelope and remove center pad (hopSize).
    const unpaddedLen = Math.max(0, olaLen - hopSize * 2);
    const waveModel = new Float32Array(unpaddedLen);
    for (let i = 0; i < unpaddedLen; i++) {
      const idx = i + hopSize;
      const e = env[idx];
      waveModel[i] = e > 1e-8 ? ola[idx] / e : 0;
    }

    // Lookahead delay compensation matching infer_dpdfnet_onnx.py: shift left by win_len * 2.
    const delayShift = winLen * 2;
    const aligned = new Float32Array(waveModel.length);
    if (delayShift < waveModel.length) {
      aligned.set(waveModel.subarray(delayShift), 0);
    }

    const resampledBack = inputSampleRate === modelSr
      ? aligned
      : resampleChannel(aligned, modelSr, inputSampleRate);
    return fitLength(resampledBack, origLen);
  }

  function runQueued(fn) {
    const next = jobChain.then(fn, fn);
    jobChain = next.catch(() => {});
    return next;
  }

  function dispose() {
    const sess = session;
    session = null;
    modelInfo = null;
    initPromise = null;
    canceledJobs.clear();
    return sess?.release?.().catch((err) => {
      logger?.warn?.(`[denoise-ipc] session release failed: ${err?.message || String(err)}`);
    }) || Promise.resolve();
  }

  electronApp?.once?.('will-quit', () => {
    void dispose();
  });

  ipcMain.handle('sibcut:denoise-status', () => {
    const dir = resolveModelDir();
    const resolvedPath = modelPathOverride || resolveModelPath();
    const available = Boolean(resolvedPath && fs.existsSync(resolvedPath));
    return {
      available,
      dir,
      model: available ? path.basename(resolvedPath) : null,
      sampleRate: modelInfo?.sampleRate || DEFAULT_SAMPLE_RATE,
      missing: available ? [] : [MODEL_FILENAME],
    };
  });

  ipcMain.handle('sibcut:denoise-get-cached', (_event, cacheKey) => {
    return readCacheEntry(getCacheDir(), cacheKey);
  });

  ipcMain.handle('sibcut:denoise-cancel', (_event, jobId) => {
    if (!jobId) return false;
    canceledJobs.add(String(jobId));
    return true;
  });

  ipcMain.handle('sibcut:denoise-process', (event, payload = {}) => {
    const jobId = payload?.jobId ? String(payload.jobId) : '';
    const cacheKey = payload?.cacheKey ? String(payload.cacheKey) : '';
    const sampleRate = Number(payload?.sampleRate) || DEFAULT_SAMPLE_RATE;
    const channels = Math.max(1, Math.min(8, Math.floor(Number(payload?.channels) || 1)));
    const pcm = toFloat32Array(payload?.pcm);
    if (!pcm || pcm.length === 0) {
      return { pcm: new Float32Array(0), sampleRate, channels, cached: false };
    }
    if (pcm.length % channels !== 0) {
      throw new Error(`PCM length (${pcm.length}) must be divisible by channels (${channels}).`);
    }

    const sender = event?.sender;
    const emitProgress = (progress, message) => {
      if (sender && !sender.isDestroyed?.()) {
        sender.send('sibcut:denoise-progress', { jobId, progress, message });
      }
    };

    if (cacheKey) {
      const cached = readCacheEntry(getCacheDir(), cacheKey);
      if (cached.found && cached.sampleRate === sampleRate && cached.channels === channels) {
        emitProgress(1, 'Loaded from cache');
        return {
          pcm: cached.pcm,
          sampleRate: cached.sampleRate,
          channels: cached.channels,
          cached: true,
        };
      }
    }

    const frames = Math.floor(pcm.length / channels);
    return runQueued(async () => {
      try {
        if (jobId && canceledJobs.has(jobId)) {
          const err = new Error('Denoise canceled');
          err.code = 'CANCELED';
          throw err;
        }
        emitProgress(0, 'Preparing noise reduction…');
        const { session: sess, modelInfo: info } = await ensureSession();
        const outPcm = new Float32Array(frames * channels);
        const chIn = new Float32Array(frames);

        for (let ch = 0; ch < channels; ch++) {
          for (let i = 0; i < frames; i++) {
            chIn[i] = pcm[i * channels + ch];
          }
          const chOut = await denoiseSingleChannel(sess, info, chIn, sampleRate, {
            jobId,
            channelIndex: ch,
            totalChannels: channels,
            emitProgress,
          });
          for (let i = 0; i < frames; i++) {
            outPcm[i * channels + ch] = chOut[i];
          }
        }

        if (cacheKey) {
          try {
            writeCacheEntry(getCacheDir(), cacheKey, outPcm, sampleRate, channels);
          } catch (err) {
            logger?.warn?.(`[denoise-ipc] cache write failed: ${err?.message || String(err)}`);
          }
        }
        emitProgress(1, 'Noise reduction complete');
        return {
          pcm: outPcm,
          sampleRate,
          channels,
          cached: false,
        };
      } finally {
        if (jobId) canceledJobs.delete(jobId);
      }
    });
  });

  return {
    dispose,
    resolveModelPath,
    ensureSession,
  };
}

module.exports = {
  MODEL_FILENAME,
  DEFAULT_SAMPLE_RATE,
  resolveModelPath,
  resolveModelDir,
  parseOnnxMetadata,
  buildInitialStateFromMetadata,
  createBluesteinFft,
  makeVorbisWindow,
  buildCenterPadded,
  resampleChannel,
  fitLength,
  readCacheEntry,
  writeCacheEntry,
  registerDenoiseIpc,
};
