/**
 * Offline speech-to-text runtime seam backed by `tinyasr` + `tinylid` WASM SIMD128:
 * - `fa.tzf`: ZWNJ-preserving Persian + inline English code-switching
 * - `en-ru-uk.tzf`: English speech recognition
 * - `tinylid.bin`: spoken language ID (`en` vs `fa`) for `auto` mode
 * - `silero_vad.onnx`: Silero VAD shared by `tinyasr` and `tinylid`
 */
import { getDesktopModels } from '../desktop/bridge.js';
import { CHUNK_SECONDS, STT_RATE, splitForTranscription } from './transcribe.js';

export const TINYASR_MODEL_FILE = 'fa.tzf';
export const TINYASR_EN_MODEL_FILE = 'en-ru-uk.tzf';
export const TINYASR_LID_FILE = 'tinylid.bin';
export const TINYASR_VAD_FILE = 'silero_vad.onnx';
export const TINYASR_DEFAULT_LANGS = 'auto';
export const TINYASR_DEFAULT_BEAM = 1;

export const TINYASR_MODEL_ROUTES = Object.freeze({
  fa: Object.freeze({ modelFile: TINYASR_MODEL_FILE, langs: 'fa' }),
  en: Object.freeze({ modelFile: TINYASR_EN_MODEL_FILE, langs: 'en' }),
});

/** Map `'en' | 'fa'` to its dedicated model & decoder lang; `'auto'` returns null. */
export function resolveTinyasrRoute(langs = TINYASR_DEFAULT_LANGS) {
  const mode = String(langs || TINYASR_DEFAULT_LANGS).trim().toLowerCase();
  if (mode === 'en') return TINYASR_MODEL_ROUTES.en;
  if (mode === 'fa') return TINYASR_MODEL_ROUTES.fa;
  return null;
}

/** Pick `'en'` or `'fa'` from a `tinylid_restrict(..., "en,fa")` result. */
export function pickDetectedLang(result, fallback = 'fa') {
  const lang = result?.lang;
  if (lang === 'en' || lang === 'fa') return lang;
  const en = Number(result?.probs?.en) || 0;
  const fa = Number(result?.probs?.fa) || 0;
  if (en > 0 || fa > 0) return en >= fa ? 'en' : 'fa';
  return fallback;
}

function hasModelFile(status, name) {
  if (!status) return false;
  if (status.files && Object.prototype.hasOwnProperty.call(status.files, name)) {
    return Boolean(status.files[name]?.exists);
  }
  if (Array.isArray(status.missing)) {
    return !status.missing.includes(name);
  }
  return Boolean(status.available);
}

function missingModelError(name) {
  return new Error(`Offline caption model "${name}" is missing. Run "npm run fetch:tinyasr" to download it.`);
}

function resolveWasmUrl(filename) {
  if (typeof document !== 'undefined' && document.baseURI) {
    return new URL(`./wasm/tinyasr/${filename}`, document.baseURI).href;
  }
  return `./wasm/tinyasr/${filename}`;
}

/**
 * Prefer the relaxed-SIMD WASM build when supported and valid; fall back to
 * the standard SIMD128 build.
 */
export async function pickTinyasrWasm({
  fetchFn = globalThis.fetch,
  validateFn = (buf) => WebAssembly.validate(buf),
  urlFor = resolveWasmUrl,
} = {}) {
  if (typeof fetchFn !== 'function') {
    throw new Error('fetch is unavailable to load tinyasr WebAssembly.');
  }
  try {
    const relaxedRes = await fetchFn(urlFor('tinyasr-relaxed.wasm'));
    if (relaxedRes?.ok) {
      const relaxedBuf = await relaxedRes.arrayBuffer();
      if (validateFn(relaxedBuf)) return relaxedBuf;
    }
  } catch {
    // Fall through to non-relaxed WASM build.
  }
  const stdRes = await fetchFn(urlFor('tinyasr.wasm'));
  if (!stdRes?.ok) {
    throw new Error(`Failed to load tinyasr.wasm (${stdRes?.status || 'network error'}).`);
  }
  return stdRes.arrayBuffer();
}

/**
 * Normalize raw word objects emitted by `tinyasr_file_next` into `{ start, end, text }`.
 * Drops paragraph markers (`\n`, `\n\n`), merges `join: true` tokens onto the
 * preceding word, and clamps invalid timestamps.
 */
export function normalizeTinyasrWords(rawWords, offset = 0) {
  const out = [];
  const off = Number(offset) || 0;
  for (const raw of rawWords || []) {
    if (!raw || typeof raw !== 'object') continue;
    const text = String(raw.text ?? '');
    if (!text || text === '\n' || text === '\n\n') continue;
    const trimmed = text.trim();
    if (!trimmed) continue;
    const start = Number(raw.start);
    const end = Number(raw.end);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    const adjStart = Math.max(0, start + off);
    const adjEnd = Math.max(adjStart, end + off);
    if (raw.join && out.length) {
      const prev = out[out.length - 1];
      out[out.length - 1] = {
        start: prev.start,
        end: Math.max(prev.end, adjEnd),
        text: `${prev.text}${trimmed}`,
      };
    } else {
      out.push({ start: adjStart, end: adjEnd, text: trimmed });
    }
  }
  return out;
}

/** Check whether the offline tinyasr models are present locally. */
export async function getTinyasrStatus(modelsBridge = getDesktopModels()) {
  if (!modelsBridge?.status) {
    return {
      available: false,
      reason: 'Offline captions require the Sibcut desktop app.',
      missing: [TINYASR_MODEL_FILE, TINYASR_EN_MODEL_FILE, TINYASR_LID_FILE, TINYASR_VAD_FILE],
    };
  }
  return modelsBridge.status();
}

export async function isTinyasrAvailable(modelsBridge = getDesktopModels()) {
  const st = await getTinyasrStatus(modelsBridge);
  return Boolean(st?.available);
}

let workerSingleton = null;
let workerInitPromise = null;
let loadedModelFile = null;
let lidLoaded = false;
let reqSeq = 0;

function abortError(message = 'Captions cancelled.') {
  return new DOMException(message, 'AbortError');
}

export function disposeTinyasrWorker() {
  if (workerSingleton) {
    try {
      workerSingleton.terminate();
    } catch {
      // ignore
    }
    workerSingleton = null;
  }
  workerInitPromise = null;
  loadedModelFile = null;
  lidLoaded = false;
}

function toArrayBuffer(bytes) {
  if (bytes instanceof ArrayBuffer) return bytes;
  const view = bytes instanceof Uint8Array
    ? bytes
    : ArrayBuffer.isView(bytes)
      ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      : new Uint8Array(bytes);
  return view.byteOffset === 0 && view.byteLength === view.buffer.byteLength
    ? view.buffer
    : view.slice().buffer;
}

async function ensureWorker(modelsBridge, status, { signal, fetchFn, createWorker } = {}) {
  if (workerSingleton && workerInitPromise) {
    await workerInitPromise;
    return workerSingleton;
  }
  if (!modelsBridge?.read) {
    throw new Error('Offline captions require the Sibcut desktop app with bundled tinyasr models.');
  }
  if (signal?.aborted) throw abortError();
  if (!hasModelFile(status, TINYASR_VAD_FILE)) {
    throw missingModelError(TINYASR_VAD_FILE);
  }

  const [wasm, vadRaw] = await Promise.all([
    pickTinyasrWasm({ fetchFn }),
    modelsBridge.read(TINYASR_VAD_FILE),
  ]);
  if (signal?.aborted) throw abortError();

  const vad = toArrayBuffer(vadRaw);
  const worker = createWorker
    ? createWorker()
    : new Worker(new URL('./tinyasr-worker.js', import.meta.url), { type: 'module' });

  workerSingleton = worker;
  loadedModelFile = null;
  lidLoaded = false;
  workerInitPromise = new Promise((resolve, reject) => {
    const cleanup = () => {
      worker.removeEventListener('message', onMsg);
      worker.removeEventListener('error', onErr);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      disposeTinyasrWorker();
      reject(abortError());
    };
    const onErr = (ev) => {
      cleanup();
      disposeTinyasrWorker();
      reject(new Error(ev?.message || 'tinyasr worker failed to start.'));
    };
    const onMsg = (ev) => {
      const m = ev.data || {};
      if (m.type === 'ready') {
        cleanup();
        resolve(m);
      } else if (m.type === 'error') {
        cleanup();
        disposeTinyasrWorker();
        reject(new Error(m.message || 'tinyasr failed to load models.'));
      }
    };
    worker.addEventListener('message', onMsg);
    worker.addEventListener('error', onErr);
    signal?.addEventListener('abort', onAbort, { once: true });
    worker.postMessage({ type: 'init', wasm, vad }, [wasm, vad]);
  });

  await workerInitPromise;
  return worker;
}

function sendWorkerRequest(worker, payload, transfer, { expectedType, signal, errorFallback }) {
  return new Promise((resolve, reject) => {
    const id = ++reqSeq;
    const cleanup = () => {
      worker.removeEventListener('message', onMsg);
      worker.removeEventListener('error', onErr);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      disposeTinyasrWorker();
      reject(abortError());
    };
    const onErr = (ev) => {
      cleanup();
      disposeTinyasrWorker();
      reject(new Error(ev?.message || errorFallback));
    };
    const onMsg = (ev) => {
      const m = ev.data || {};
      if (m.id !== id) return;
      if (m.type === expectedType) {
        cleanup();
        resolve(m);
      } else if (m.type === 'error') {
        cleanup();
        reject(new Error(m.message || errorFallback));
      }
    };
    worker.addEventListener('message', onMsg);
    worker.addEventListener('error', onErr);
    signal?.addEventListener('abort', onAbort, { once: true });
    worker.postMessage({ ...payload, id }, transfer);
  });
}

async function ensureModelLoaded(worker, modelsBridge, status, modelFile, { signal } = {}) {
  if (loadedModelFile === modelFile) return;
  if (!hasModelFile(status, modelFile)) {
    throw missingModelError(modelFile);
  }
  const modelRaw = await modelsBridge.read(modelFile);
  if (signal?.aborted) throw abortError();
  const model = toArrayBuffer(modelRaw);
  await sendWorkerRequest(
    worker,
    { type: 'loadModel', modelFile, model },
    [model],
    {
      expectedType: 'modelReady',
      signal,
      errorFallback: `tinyasr failed to load model ${modelFile}.`,
    },
  );
  loadedModelFile = modelFile;
}

async function detectAutoLanguage(worker, modelsBridge, status, pcm, { signal } = {}) {
  const hasFa = hasModelFile(status, TINYASR_MODEL_FILE);
  const hasEn = hasModelFile(status, TINYASR_EN_MODEL_FILE);
  const fallback = hasFa ? 'fa' : hasEn ? 'en' : 'fa';
  if (!hasModelFile(status, TINYASR_LID_FILE)) {
    console.warn(`[tinyasr] ${TINYASR_LID_FILE} is missing; falling back to "${fallback}".`);
    return { lang: fallback, probs: {}, fallback: true };
  }
  let lidModel = null;
  const transfer = [];
  if (!lidLoaded) {
    const lidRaw = await modelsBridge.read(TINYASR_LID_FILE);
    if (signal?.aborted) throw abortError();
    lidModel = toArrayBuffer(lidRaw);
    transfer.push(lidModel);
  }
  const pcmCopy = pcm.slice();
  transfer.push(pcmCopy.buffer);
  const res = await sendWorkerRequest(
    worker,
    { type: 'detect', pcm: pcmCopy, lidModel, allowed: 'en,fa' },
    transfer,
    {
      expectedType: 'detected',
      signal,
      errorFallback: 'tinylid failed to detect spoken language.',
    },
  );
  lidLoaded = true;
  let lang = pickDetectedLang(res, fallback);
  if (lang === 'en' && !hasEn && hasFa) lang = 'fa';
  if (lang === 'fa' && !hasFa && hasEn) lang = 'en';
  console.info('[tinyasr] auto LID detected:', lang, res.probs || {});
  return { lang, probs: res.probs || {}, usedSpeechSamples: res.usedSpeechSamples || 0 };
}

function runWorkerChunk(worker, samples, { langs, beam, onProgress, signal }) {
  return new Promise((resolve, reject) => {
    const id = ++reqSeq;
    const cleanup = () => {
      worker.removeEventListener('message', onMsg);
      worker.removeEventListener('error', onErr);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      // Terminate immediately so synchronous WASM decoding stops right away.
      disposeTinyasrWorker();
      reject(abortError());
    };
    const onErr = (ev) => {
      cleanup();
      disposeTinyasrWorker();
      reject(new Error(ev?.message || 'tinyasr worker crashed during transcription.'));
    };
    const onMsg = (ev) => {
      const m = ev.data || {};
      if (m.id !== id) return;
      if (m.type === 'progress') {
        onProgress?.(Math.max(0, Math.min(1, Number(m.fraction) || 0)));
      } else if (m.type === 'done') {
        cleanup();
        resolve({ words: m.words || [], lang: m.lang || langs, rtf: Number(m.rtf) || 0 });
      } else if (m.type === 'error') {
        cleanup();
        reject(new Error(m.message || 'tinyasr failed to transcribe audio.'));
      }
    };
    worker.addEventListener('message', onMsg);
    worker.addEventListener('error', onErr);
    signal?.addEventListener('abort', onAbort, { once: true });

    const copy = samples.slice();
    worker.postMessage({ type: 'transcribe', id, pcm: copy, langs, beam }, [copy.buffer]);
  });
}

/**
 * Transcribe a 16 kHz mono Float32Array PCM signal offline via `tinyasr`.
 * `langs` accepts `'auto'`, `'en'`, or `'fa'`.
 * Returns `{ words: [{ start, end, text }], lang, rtf, modelFile, detected? }`.
 */
export async function transcribeWithTinyasr(pcm, {
  langs = TINYASR_DEFAULT_LANGS,
  beam = TINYASR_DEFAULT_BEAM,
  chunkSeconds = CHUNK_SECONDS,
  onProgress,
  signal,
  modelsBridge = getDesktopModels(),
  fetchFn,
  createWorker,
} = {}) {
  if (signal?.aborted) throw abortError();
  if (!(pcm instanceof Float32Array) || pcm.length === 0) {
    return { words: [], lang: langs, rtf: 0 };
  }
  if (!modelsBridge?.read) {
    throw new Error('Offline captions require the Sibcut desktop app with bundled tinyasr models.');
  }

  const status = modelsBridge.status ? await modelsBridge.status() : { available: true };
  if (!hasModelFile(status, TINYASR_VAD_FILE)) {
    throw missingModelError(TINYASR_VAD_FILE);
  }
  let route = resolveTinyasrRoute(langs);
  if (route && !hasModelFile(status, route.modelFile)) {
    throw missingModelError(route.modelFile);
  }
  if (!route && !hasModelFile(status, TINYASR_MODEL_FILE) && !hasModelFile(status, TINYASR_EN_MODEL_FILE)) {
    throw missingModelError(`${TINYASR_MODEL_FILE}, ${TINYASR_EN_MODEL_FILE}`);
  }

  const worker = await ensureWorker(modelsBridge, status, { signal, fetchFn, createWorker });

  let detected = null;
  if (!route) {
    detected = await detectAutoLanguage(worker, modelsBridge, status, pcm, { signal });
    route = resolveTinyasrRoute(detected.lang) || TINYASR_MODEL_ROUTES.fa;
  }

  await ensureModelLoaded(worker, modelsBridge, status, route.modelFile, { signal });

  const pieces = splitForTranscription(pcm, STT_RATE, chunkSeconds);
  const totalSamples = Math.max(1, pcm.length);
  let consumedSamples = 0;
  let lastLang = route.langs;
  let weightedRtf = 0;
  const allWords = [];

  for (const piece of pieces) {
    if (signal?.aborted) {
      disposeTinyasrWorker();
      throw abortError();
    }
    const pieceBase = consumedSamples / totalSamples;
    const pieceWeight = piece.samples.length / totalSamples;
    const res = await runWorkerChunk(worker, piece.samples, {
      langs: route.langs,
      beam,
      signal,
      onProgress: (frac) => onProgress?.(Math.min(1, pieceBase + frac * pieceWeight)),
    });
    allWords.push(...normalizeTinyasrWords(res.words, piece.offset));
    lastLang = res.lang || lastLang;
    weightedRtf += (res.rtf || 0) * pieceWeight;
    consumedSamples += piece.samples.length;
    onProgress?.(Math.min(1, consumedSamples / totalSamples));
  }

  return {
    words: allWords,
    lang: lastLang,
    rtf: weightedRtf,
    modelFile: route.modelFile,
    ...(detected ? { detected } : {}),
  };
}
