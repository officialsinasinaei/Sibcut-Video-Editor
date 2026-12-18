/**
 * Web Worker hosting single-threaded `tinyasr` + `tinylid` WASM SIMD128
 * (relaxed or plain).
 * ABI verified directly against dkaraush/tinyasr WASM exports & live Node tests.
 */
const decoder = new TextDecoder();
const encoder = new TextEncoder();

const LID_SAMPLE_RATE = 16000;
const LID_MAX_INPUT_SAMPLES = 60 * LID_SAMPLE_RATE; // feed up to 60s to VAD
const LID_MAX_SPEECH_SAMPLES = 30 * LID_SAMPLE_RATE; // Whisper-tiny encoder window

let ex = null;
let cachedVad = null;
let modelHandle = 0;
let currentModelFile = null;
let lidHandle = 0;
let lidLanguages = [];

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
    currentModelFile = null;
  }
}

function freeLid() {
  if (ex && lidHandle) {
    ex.tinylid_free(lidHandle);
    lidHandle = 0;
    lidLanguages = [];
  }
}

function loadAsrModel(modelFile, modelBytesRaw) {
  if (!ex || !cachedVad) {
    throw new Error('tinyasr engine is not initialized.');
  }
  if (modelHandle && currentModelFile === modelFile) {
    return { modelFile, cached: true };
  }
  freeModel();
  const modelBytes = modelBytesRaw instanceof Uint8Array ? modelBytesRaw : new Uint8Array(modelBytesRaw);
  const mPair = putBytes(modelBytes);
  const vPair = putBytes(cachedVad);
  const errBufLen = 256;
  const errPtr = ex.tinyasr_alloc(errBufLen);
  try {
    const handle = ex.tinyasr_load(mPair[0], mPair[1], vPair[0], vPair[1], errPtr, errBufLen);
    const errMsg = readCString(errPtr);
    if (!handle) {
      throw new Error(errMsg || `tinyasr_load failed for ${modelFile}.`);
    }
    modelHandle = handle;
    currentModelFile = modelFile;
  } finally {
    freePair(mPair);
    freePair(vPair);
    ex.tinyasr_dealloc(errPtr, errBufLen);
  }
  return { modelFile, cached: false };
}

function ensureLid(lidModelRaw) {
  if (lidHandle) return lidHandle;
  if (!ex) throw new Error('tinyasr engine is not initialized.');
  if (!lidModelRaw) throw new Error('tinylid model bytes are required for auto language detection.');

  const lidBytes = lidModelRaw instanceof Uint8Array ? lidModelRaw : new Uint8Array(lidModelRaw);
  const mPair = putBytes(lidBytes);
  let handle = 0;
  try {
    handle = ex.tinylid_load(mPair[0], mPair[1]);
  } finally {
    freePair(mPair);
  }
  if (!handle) {
    throw new Error('tinylid_load returned null handle.');
  }
  if (cachedVad) {
    const vPair = putBytes(cachedVad);
    try {
      const rc = ex.tinylid_set_vad(handle, vPair[0], vPair[1]);
      if (rc !== 0) {
        ex.tinylid_free(handle);
        throw new Error(`tinylid_set_vad failed (${rc}).`);
      }
    } finally {
      freePair(vPair);
    }
  }
  const nLangs = Number(ex.tinylid_num_languages(handle)) || 0;
  lidLanguages = Array.from({ length: nLangs }, (_, i) => readCString(ex.tinylid_language(handle, i)));
  lidHandle = handle;
  return handle;
}

function detectLanguage({ pcm, lidModel, allowed = 'en,fa' }) {
  const handle = ensureLid(lidModel);
  const all = pcm instanceof Float32Array ? pcm : new Float32Array(pcm);
  const samples = all.length > LID_MAX_INPUT_SAMPLES ? all.subarray(0, LID_MAX_INPUT_SAMPLES) : all;
  const nLangs = lidLanguages.length;
  if (!samples.length || !nLangs) {
    return { lang: null, probs: {}, usedSpeechSamples: 0 };
  }

  const byteLen = samples.length * 4;
  const pcmPtr = ex.tinylid_alloc(byteLen);
  const speechOutPtr = ex.tinylid_alloc(byteLen);
  const probsPtr = ex.tinylid_alloc(nLangs * 4);
  const outProbsPtr = ex.tinylid_alloc(nLangs * 4);
  const allowBytes = encoder.encode(`${allowed}\0`);
  const allowPtr = ex.tinylid_alloc(allowBytes.length);

  try {
    new Float32Array(ex.memory.buffer, pcmPtr, samples.length).set(samples);
    memU8().set(allowBytes, allowPtr);

    let predPtr = pcmPtr;
    let predLen = samples.length;
    let usedSpeechSamples = 0;
    if (cachedVad && typeof ex.tinylid_speech === 'function') {
      const spLen = Number(ex.tinylid_speech(handle, pcmPtr, samples.length, speechOutPtr));
      if (spLen > 0) {
        predPtr = speechOutPtr;
        predLen = Math.min(spLen, LID_MAX_SPEECH_SAMPLES);
        usedSpeechSamples = predLen;
      }
    }
    if (predLen > LID_MAX_SPEECH_SAMPLES) {
      predLen = LID_MAX_SPEECH_SAMPLES;
    }

    const predRc = ex.tinylid_predict(handle, predPtr, predLen, LID_SAMPLE_RATE, 0, probsPtr);
    if (predRc !== 0) {
      throw new Error(`tinylid_predict failed (${predRc}).`);
    }

    const resRc = ex.tinylid_restrict(handle, probsPtr, allowPtr, outProbsPtr);
    if (resRc !== 0) {
      throw new Error(`tinylid_restrict failed (${resRc}).`);
    }

    const restricted = new Float32Array(ex.memory.buffer, outProbsPtr, nLangs);
    const allowedSet = new Set(allowed.split(',').map((s) => s.trim()).filter(Boolean));
    const probs = {};
    let bestLang = null;
    let bestProb = 0;
    for (let i = 0; i < nLangs; i++) {
      const code = lidLanguages[i];
      const p = restricted[i];
      if (!code || p <= 0) continue;
      if (code === 'other' || allowedSet.has(code)) {
        probs[code] = p;
      }
      if (allowedSet.has(code) && p > bestProb) {
        bestProb = p;
        bestLang = code;
      }
    }

    return { lang: bestLang, probs, usedSpeechSamples };
  } finally {
    ex.tinylid_dealloc(allowPtr, allowBytes.length);
    ex.tinylid_dealloc(outProbsPtr, nLangs * 4);
    ex.tinylid_dealloc(probsPtr, nLangs * 4);
    ex.tinylid_dealloc(speechOutPtr, byteLen);
    ex.tinylid_dealloc(pcmPtr, byteLen);
  }
}

function initEngine({ wasm, vad, model, modelFile }) {
  freeModel();
  freeLid();
  const now = () => performance.now() / 1000;
  const mod = new WebAssembly.Module(wasm);
  ex = new WebAssembly.Instance(mod, { env: { now } }).exports;

  const vadBytes = vad instanceof Uint8Array ? vad : new Uint8Array(vad);
  cachedVad = new Uint8Array(vadBytes);

  if (model && modelFile) {
    loadAsrModel(modelFile, model);
  }

  const version = typeof ex.tinyasr_version === 'function' ? Number(ex.tinyasr_version()) : 0;
  return { version, modelFile: currentModelFile };
}

function transcribePcm({ id, pcm, langs, beam = 1 }) {
  if (!ex || !modelHandle) {
    throw new Error('tinyasr engine is not initialized.');
  }
  const targetLangs = String(langs || '').trim();
  if (!targetLangs) {
    throw new Error('tinyasr language must be specified.');
  }
  const samples = pcm instanceof Float32Array ? pcm : new Float32Array(pcm);
  const t0 = performance.now();
  const langPair = putCString(targetLangs);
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
  let detectedLang = targetLangs;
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
      const res = initEngine(msg);
      self.postMessage({ type: 'ready', ...res });
    } else if (msg.type === 'loadModel') {
      const res = loadAsrModel(msg.modelFile, msg.model);
      self.postMessage({ type: 'modelReady', id: msg.id, ...res });
    } else if (msg.type === 'detect') {
      const res = detectLanguage(msg);
      self.postMessage({ type: 'detected', id: msg.id, ...res });
    } else if (msg.type === 'transcribe') {
      const res = transcribePcm(msg);
      self.postMessage({ type: 'done', id: msg.id, ...res });
    } else if (msg.type === 'dispose') {
      freeModel();
      freeLid();
      cachedVad = null;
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
