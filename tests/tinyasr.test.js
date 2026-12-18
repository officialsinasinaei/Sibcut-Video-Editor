import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  normalizeTinyasrWords,
  pickTinyasrWasm,
  transcribeWithTinyasr,
  disposeTinyasrWorker,
} from '../src/media/tinyasr.js';

const require = createRequire(import.meta.url);
const {
  TINYASR_FILES,
  getTinyasrStatus,
  readTinyasrModel,
} = require('../electron/models-ipc.cjs');

const REQUIRED_WASM_EXPORTS = [
  'memory',
  'tinyasr_alloc',
  'tinyasr_dealloc',
  'tinyasr_load',
  'tinyasr_free',
  'tinyasr_file_new',
  'tinyasr_file_next',
  'tinyasr_file_progress',
  'tinyasr_file_lang',
  'tinyasr_file_free',
  'tinyasr_version',
];

function makeFakeWorker(handler) {
  const listeners = { message: new Set(), error: new Set() };
  const worker = {
    terminated: false,
    addEventListener(type, fn) { listeners[type]?.add(fn); },
    removeEventListener(type, fn) { listeners[type]?.delete(fn); },
    emit(type, ev) {
      for (const fn of [...(listeners[type] || [])]) fn(ev);
    },
    postMessage(msg) {
      handler(msg, worker);
    },
    terminate() {
      worker.terminated = true;
    },
  };
  return worker;
}

describe('normalizeTinyasrWords', () => {
  it('normalizes Farsi/English code-switched words, strips paragraph markers, joins tokens, and applies offset', () => {
    const raw = [
      { text: 'سلام', start: 0.1, end: 0.45 },
      { text: '\n', start: 0.45, end: 0.45 },
      { text: 'Sib', start: 0.5, end: 0.7 },
      { text: 'cut', start: 0.7, end: 0.9, join: true },
      { text: '\n\n', start: 0.9, end: 0.9 },
      { text: 'خوب', start: 1.5, end: 1.2 }, // reversed end clamped to start
      { text: '   ', start: 2, end: 2.1 },
      { text: 'bad', start: NaN, end: 2.2 },
      null,
    ];
    expect(normalizeTinyasrWords(raw, 10)).toEqual([
      { start: 10.1, end: 10.45, text: 'سلام' },
      { start: 10.5, end: 10.9, text: 'Sibcut' },
      { start: 11.5, end: 11.5, text: 'خوب' },
    ]);
  });
});

describe('pickTinyasrWasm', () => {
  it('prefers tinyasr-relaxed.wasm when valid and falls back to tinyasr.wasm otherwise', async () => {
    const relaxedBuf = new Uint8Array([0, 97, 115, 109, 1]).buffer;
    const stdBuf = new Uint8Array([0, 97, 115, 109, 2]).buffer;

    const okFetch = vi.fn(async (url) => ({
      ok: true,
      arrayBuffer: async () => (url.includes('relaxed') ? relaxedBuf : stdBuf),
    }));
    const gotRelaxed = await pickTinyasrWasm({ fetchFn: okFetch, validateFn: () => true });
    expect(gotRelaxed).toBe(relaxedBuf);
    expect(okFetch).toHaveBeenCalledTimes(1);

    const fallbackFetch = vi.fn(async (url) => ({
      ok: true,
      arrayBuffer: async () => (url.includes('relaxed') ? relaxedBuf : stdBuf),
    }));
    const gotStd = await pickTinyasrWasm({ fetchFn: fallbackFetch, validateFn: () => false });
    expect(gotStd).toBe(stdBuf);
    expect(fallbackFetch).toHaveBeenCalledTimes(2);

    const failFetch = vi.fn(async () => ({ ok: false, status: 404 }));
    await expect(pickTinyasrWasm({ fetchFn: failFetch })).rejects.toThrow(/404/);
  });
});

describe('transcribeWithTinyasr', () => {
  afterEach(() => {
    disposeTinyasrWorker();
  });

  it('returns empty result for empty PCM without loading worker', async () => {
    const res = await transcribeWithTinyasr(new Float32Array(0), { modelsBridge: null });
    expect(res).toEqual({ words: [], lang: 'fa', rtf: 0 });
  });

  it('throws a clear error pointing to npm run fetch:tinyasr when models are missing', async () => {
    const modelsBridge = {
      status: vi.fn(async () => ({ available: false, missing: ['fa.tzf'] })),
      read: vi.fn(),
    };
    await expect(transcribeWithTinyasr(new Float32Array(1600), { modelsBridge }))
      .rejects.toThrow(/npm run fetch:tinyasr/);
  });

  it('chunks long audio with progress and terminates worker on abort', async () => {
    const progressValues = [];
    const created = [];
    const modelsBridge = {
      status: vi.fn(async () => ({ available: true, missing: [] })),
      read: vi.fn(async () => new Uint8Array([1, 2, 3])),
    };
    const fetchFn = vi.fn(async () => ({
      ok: true,
      arrayBuffer: async () => new Uint8Array([0, 97, 115, 109]).buffer,
    }));

    let callIdx = 0;
    const createWorker = () => {
      const w = makeFakeWorker((msg, self) => {
        if (msg.type === 'init') {
          queueMicrotask(() => self.emit('message', { data: { type: 'ready', version: 9 } }));
        } else if (msg.type === 'transcribe') {
          callIdx++;
          const idx = callIdx;
          queueMicrotask(() => {
            self.emit('message', { data: { type: 'progress', id: msg.id, fraction: 0.5, lang: 'fa' } });
            self.emit('message', {
              data: {
                type: 'done',
                id: msg.id,
                words: [{ text: idx === 1 ? 'سلام' : 'world', start: 0.2, end: 0.5 }],
                lang: 'fa',
                rtf: 0.2,
              },
            });
          });
        }
      });
      created.push(w);
      return w;
    };

    // 25 seconds @ 16kHz with chunkSeconds = 10 -> 3 chunks
    const pcm = new Float32Array(25 * 16000);
    const out = await transcribeWithTinyasr(pcm, {
      chunkSeconds: 10,
      modelsBridge,
      fetchFn,
      createWorker,
      onProgress: (f) => progressValues.push(f),
    });

    expect(out.words).toHaveLength(3);
    expect(out.words[0].text).toBe('سلام');
    expect(out.words[1].text).toBe('world');
    expect(out.words[1].start).toBeGreaterThan(9);
    expect(out.lang).toBe('fa');
    expect(progressValues.at(-1)).toBeCloseTo(1, 5);

    // Abort mid-flight terminates worker immediately
    disposeTinyasrWorker();
    const ac = new AbortController();
    let abortWorker = null;
    const p = transcribeWithTinyasr(new Float32Array(16000), {
      signal: ac.signal,
      modelsBridge,
      fetchFn,
      createWorker: () => {
        abortWorker = makeFakeWorker((msg, self) => {
          if (msg.type === 'init') {
            queueMicrotask(() => self.emit('message', { data: { type: 'ready', version: 9 } }));
          } else if (msg.type === 'transcribe') {
            ac.abort();
          }
        });
        return abortWorker;
      },
    });
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    expect(abortWorker?.terminated).toBe(true);
  });
});

describe('electron/models-ipc', () => {
  const prevEnv = process.env.SIBCUT_TINYASR_DIR;

  afterEach(() => {
    if (prevEnv === undefined) delete process.env.SIBCUT_TINYASR_DIR;
    else process.env.SIBCUT_TINYASR_DIR = prevEnv;
  });

  it('reports status, reads allowed files, blocks traversal, and guides missing models', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sibcut-models-test-'));
    try {
      process.env.SIBCUT_TINYASR_DIR = tmpDir;
      expect(getTinyasrStatus().available).toBe(false);
      await expect(readTinyasrModel('fa.tzf')).rejects.toThrow(/npm run fetch:tinyasr/);
      await expect(readTinyasrModel('../secret.txt')).rejects.toThrow(/Unsupported tinyasr model/);

      for (const name of TINYASR_FILES) {
        fs.writeFileSync(path.join(tmpDir, name), Buffer.from(`data:${name}`));
      }
      const status = getTinyasrStatus();
      expect(status.available).toBe(true);
      expect(status.missing).toEqual([]);
      const bytes = await readTinyasrModel('fa.tzf');
      expect(Buffer.from(bytes).toString('utf8')).toBe('data:fa.tzf');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('vendored tinyasr WASM ABI', () => {
  it.each(['tinyasr.wasm', 'tinyasr-relaxed.wasm'])('validates %s magic bytes and required exports', (name) => {
    const wasmPath = path.resolve('public', 'wasm', 'tinyasr', name);
    expect(fs.existsSync(wasmPath)).toBe(true);
    const bytes = fs.readFileSync(wasmPath);
    expect(bytes.length).toBeGreaterThan(500_000);
    expect([...bytes.subarray(0, 4)]).toEqual([0x00, 0x61, 0x73, 0x6d]);

    const mod = new WebAssembly.Module(bytes);
    const exportNames = new Set(WebAssembly.Module.exports(mod).map((e) => e.name));
    for (const sym of REQUIRED_WASM_EXPORTS) {
      expect(exportNames.has(sym)).toBe(true);
    }
    const imports = WebAssembly.Module.imports(mod);
    expect(imports).toEqual([{ module: 'env', name: 'now', kind: 'function' }]);
  });
});
