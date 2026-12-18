/**
 * Offline speech-to-text runtime seam backed by `tinyasr` WASM SIMD128
 * (`fa.tzf` ZWNJ-preserving Persian + English code-switching + Silero VAD).
 */
import { getDesktopModels } from '../desktop/bridge.js';
import { CHUNK_SECONDS, STT_RATE, splitForTranscription } from './transcribe.js';

export const TINYASR_MODEL_FILE = 'fa.tzf';
export const TINYASR_VAD_FILE = 'silero_vad.onnx';
export const TINYASR_DEFAULT_LANGS = 'fa';
export const TINYASR_DEFAULT_BEAM = 1;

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
      missing: [TINYASR_MODEL_FILE, TINYASR_VAD_FILE],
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

async function ensureWorker(modelsBridge, { signal, fetchFn, createWorker } = {}) {
  if (workerSingleton && workerInitPromise) {
    await workerInitPromise;
    return workerSingleton;
  }
  if (!modelsBridge?.read) {
    throw new Error('Offline captions require the Sibcut desktop app with bundled tinyasr models.');
  }
  if (signal?.aborted) throw abortError();

  const status = modelsBridge.status ? await modelsBridge.status() : { available: true };
  if (!status?.available) {
    const missing = status?.missing?.length ? status.missing.join(', ') : `${TINYASR_MODEL_FILE}, ${TINYASR_VAD_FILE}`;
    throw new Error(`Offline caption models are missing (${missing}). Run "npm run fetch:tinyasr" to download them.`);
  }

  const [wasm, modelRaw, vadRaw] = await Promise.all([
    pickTinyasrWasm({ fetchFn }),
    modelsBridge.read(TINYASR_MODEL_FILE),
    modelsBridge.read(TINYASR_VAD_FILE),
  ]);
  if (signal?.aborted) throw abortError();

  const model = toArrayBuffer(modelRaw);
  const vad = toArrayBuffer(vadRaw);
  const worker = createWorker
    ? createWorker()
    : new Worker(new URL('./tinyasr-worker.js', import.meta.url), { type: 'module' });

  workerSingleton = worker;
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
    worker.postMessage({ type: 'init', wasm, model, vad }, [wasm, model, vad]);
  });

  await workerInitPromise;
  return worker;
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
 * Returns `{ words: [{ start, end, text }], lang, rtf }`.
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

  const worker = await ensureWorker(modelsBridge, { signal, fetchFn, createWorker });
  const pieces = splitForTranscription(pcm, STT_RATE, chunkSeconds);
  const totalSamples = Math.max(1, pcm.length);
  let consumedSamples = 0;
  let lastLang = langs;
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
      langs,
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

  return { words: allWords, lang: lastLang, rtf: weightedRtf };
}
