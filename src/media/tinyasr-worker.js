/**
 * Web Worker hosting single-threaded `tinyasr` WASM SIMD128 (relaxed or plain).
 * ABI verified directly against dkaraush/tinyasr web/index.html & WASM exports.
 */
const decoder = new TextDecoder();
const encoder = new TextEncoder();

let ex = null;
let modelHandle = 0;

function memU8() {
  return new Uint8Array(ex.memory.buffer);
}

function readCString(ptr) {
  if (!ptr) return '';
  const m = memU8();
  let end = ptr;
  while (end < m.length && m[end] !== 0) end++;
  return decoder.decode(m.subarray(ptr, end));
}

function putBytes(bytes) {
  const ptr = ex.tinyasr_alloc(bytes.length);
  memU8().set(bytes, ptr);
  return [ptr, bytes.length];
}

function putCString(str) {
  return putBytes(encoder.encode(`${str}\0`));
}

function freePair([ptr, len]) {
  if (ptr) ex.tinyasr_dealloc(ptr, len);
}

function withPcm(samples, fn) {
  const byteLen = samples.length * 4;
  const ptr = ex.tinyasr_alloc(byteLen);
  new Float32Array(ex.memory.buffer, ptr, samples.length).set(samples);
  try {
    return fn(ptr);
  } finally {
    ex.tinyasr_dealloc(ptr, byteLen);
  }
}

function freeModel() {
  if (ex && modelHandle) {
    ex.tinyasr_free(modelHandle);
    modelHandle = 0;
  }
}

function initEngine({ wasm, model, vad }) {
  freeModel();
  const now = () => performance.now() / 1000;
  const mod = new WebAssembly.Module(wasm);
  ex = new WebAssembly.Instance(mod, { env: { now } }).exports;

  const modelBytes = model instanceof Uint8Array ? model : new Uint8Array(model);
  const vadBytes = vad instanceof Uint8Array ? vad : new Uint8Array(vad);
  const mPair = putBytes(modelBytes);
  const vPair = putBytes(vadBytes);
  const errBufLen = 256;
  const errPtr = ex.tinyasr_alloc(errBufLen);
  try {
    const handle = ex.tinyasr_load(mPair[0], mPair[1], vPair[0], vPair[1], errPtr, errBufLen);
    const errMsg = readCString(errPtr);
    if (!handle) {
      throw new Error(errMsg || 'tinyasr_load returned null handle.');
    }
    modelHandle = handle;
  } finally {
    freePair(mPair);
    freePair(vPair);
    ex.tinyasr_dealloc(errPtr, errBufLen);
  }

  const version = typeof ex.tinyasr_version === 'function' ? Number(ex.tinyasr_version()) : 0;
  return { version };
}

function transcribePcm({ id, pcm, langs = 'fa', beam = 1 }) {
  if (!ex || !modelHandle) {
    throw new Error('tinyasr engine is not initialized.');
  }
  const samples = pcm instanceof Float32Array ? pcm : new Float32Array(pcm);
  const t0 = performance.now();
  const langPair = putCString(langs);
  let fileHandle = 0;
  try {
    fileHandle = withPcm(samples, (pcmPtr) => ex.tinyasr_file_new(modelHandle, pcmPtr, samples.length, langPair[0], beam));
  } finally {
    freePair(langPair);
  }
  if (!fileHandle) {
    throw new Error('tinyasr_file_new failed to create decoding handle.');
  }

  const allWords = [];
  let detectedLang = langs;
  try {
    while (true) {
      const jsonPtr = ex.tinyasr_file_next(fileHandle);
      if (!jsonPtr) break;
      const rawJson = readCString(jsonPtr);
      const parsed = rawJson ? JSON.parse(rawJson) : [];
      if (Array.isArray(parsed) && parsed.length) {
        allWords.push(...parsed);
        self.postMessage({ type: 'chunk', id, words: parsed });
      }
      const progress = Math.max(0, Math.min(1, Number(ex.tinyasr_file_progress(fileHandle)) || 0));
      const langPtr = ex.tinyasr_file_lang(fileHandle);
      if (langPtr) detectedLang = readCString(langPtr) || detectedLang;
      self.postMessage({ type: 'progress', id, fraction: progress, lang: detectedLang });
    }
    const finalLangPtr = ex.tinyasr_file_lang(fileHandle);
    if (finalLangPtr) detectedLang = readCString(finalLangPtr) || detectedLang;
  } finally {
    ex.tinyasr_file_free(fileHandle);
  }

  const durSec = Math.max(0.001, samples.length / 16000);
  const rtf = ((performance.now() - t0) / 1000) / durSec;
  return { words: allWords, lang: detectedLang, rtf };
}

self.onmessage = (ev) => {
  const msg = ev.data || {};
  try {
    if (msg.type === 'init') {
      const { version } = initEngine(msg);
      self.postMessage({ type: 'ready', version });
    } else if (msg.type === 'transcribe') {
      const res = transcribePcm(msg);
      self.postMessage({ type: 'done', id: msg.id, ...res });
    } else if (msg.type === 'dispose') {
      freeModel();
      ex = null;
      self.postMessage({ type: 'disposed' });
    }
  } catch (err) {
    self.postMessage({
      type: 'error',
      id: msg.id ?? null,
      message: err?.message || String(err),
    });
  }
};
