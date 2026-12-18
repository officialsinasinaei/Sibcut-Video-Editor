import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { desktopBackend } from '../src/storage/backends.js';

const require = createRequire(import.meta.url);
const { createMediaHandlers, registerMediaIpc, allowProjectMediaPaths } = require('../electron/media-ipc.cjs');
const { createStorageHandlers } = require('../electron/storage-ipc.cjs');

describe('electron/media-ipc allowlist & FD-LRU cache', () => {
  let tmpDir;
  let handlers;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sibcut-media-sec-'));
  });

  afterEach(async () => {
    await handlers?.closeAllHandles?.();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('rejects unallowed paths on stat, readFile, fingerprintPath, and urlForPath', async () => {
    const secret = path.join(tmpDir, 'secret.txt');
    fs.writeFileSync(secret, 'top-secret-bytes');

    handlers = createMediaHandlers({
      dialog: { showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })) },
      getWindow: () => ({}),
    });

    expect(handlers.isPathAllowed(secret)).toBe(false);
    const [st] = await handlers.statPaths(null, [secret]);
    expect(st.exists).toBe(false);
    expect(st.denied).toBe(true);
    expect(handlers.isPathAllowed(secret)).toBe(false);

    await expect(handlers.readFile(null, secret)).rejects.toThrow(/not allowed/i);
    await expect(handlers.readFile(null, secret, { start: 0, end: 4 })).rejects.toThrow(/not allowed/i);
    await expect(handlers.fingerprintPath(null, secret)).rejects.toThrow(/not allowed/i);
    expect(await handlers.urlForPath(null, secret)).toBeNull();
  });

  it('allows explicitly permitted paths for stat, readFile, fingerprint, and urlForPath', async () => {
    const file = path.join(tmpDir, 'clip.bin');
    fs.writeFileSync(file, 'ABCDEFGHIJ');

    handlers = createMediaHandlers({ getWindow: () => ({}) });
    handlers.allowPath(file);

    const [st] = await handlers.statPaths(null, [file]);
    expect(st.exists).toBe(true);
    expect(st.size).toBe(10);

    const range = await handlers.readFile(null, file, { start: 2, end: 6 });
    expect(new TextDecoder().decode(range)).toBe('CDEF');

    const fp = await handlers.fingerprintPath(null, file);
    expect(typeof fp).toBe('string');
    expect(fp.length).toBe(64);

    const url = await handlers.urlForPath(null, file);
    expect(url).toMatch(/^sibcut-media:\/\/local\/\?p=/);
  });

  it('re-allows persisted asset sourcePaths when main process reads a project', async () => {
    const libDir = path.join(tmpDir, 'lib');
    const cacheDir = path.join(tmpDir, 'cache');
    const mediaFile = path.join(tmpDir, 'asset.mp4');
    fs.writeFileSync(mediaFile, 'mp4-data');

    handlers = createMediaHandlers({ getWindow: () => ({}) });
    const storage = createStorageHandlers({
      paths: { libraryDir: libDir, cacheDir },
      onProjectRead: (content) => allowProjectMediaPaths(handlers, content),
    });

    await storage.writeText(null, 'library', 'projects/p1.json', JSON.stringify({
      id: 'p1',
      assets: { a1: { id: 'a1', sourcePath: mediaFile } },
    }));

    expect(handlers.isPathAllowed(mediaFile)).toBe(false);
    await storage.readText(null, 'library', 'projects/p1.json');
    expect(handlers.isPathAllowed(mediaFile)).toBe(true);
    expect((await handlers.statPaths(null, [mediaFile]))[0].exists).toBe(true);
  });

  it('authorizes dropped native files via allowDropped and rejects directories, missing, or relative paths', async () => {
    const file = path.join(tmpDir, 'dropped.mp4');
    const dir = path.join(tmpDir, 'subdir');
    const missing = path.join(tmpDir, 'ghost.mp4');
    fs.writeFileSync(file, 'video-bytes');
    fs.mkdirSync(dir);

    const listeners = new Map();
    const ipcMain = {
      handle: vi.fn(),
      on: vi.fn((channel, fn) => listeners.set(channel, fn)),
    };
    handlers = registerMediaIpc(ipcMain, { getWindow: () => ({}) });

    expect(listeners.has('sibcut:media-allow-dropped')).toBe(true);
    const callSync = (p) => {
      const event = { returnValue: undefined };
      listeners.get('sibcut:media-allow-dropped')(event, p);
      return event.returnValue;
    };

    expect(callSync(dir)).toBe(false);
    expect(handlers.isPathAllowed(dir)).toBe(false);
    expect(callSync(missing)).toBe(false);
    expect(handlers.isPathAllowed(missing)).toBe(false);
    expect(callSync('relative/file.mp4')).toBe(false);
    expect(callSync(null)).toBe(false);
    expect(callSync('')).toBe(false);

    expect(callSync(file)).toBe(true);
    expect(handlers.isPathAllowed(file)).toBe(true);
    expect((await handlers.statPaths(null, [file]))[0].exists).toBe(true);
    expect((await handlers.readFile(null, file, { start: 0, end: 5 })).byteLength).toBe(5);
  });

  it('reuses FileHandles for repeated range reads, evicts LRU beyond capacity, and closes on shutdown', async () => {
    const files = ['a.bin', 'b.bin', 'c.bin'].map((name, i) => {
      const p = path.join(tmpDir, name);
      fs.writeFileSync(p, `file-${i}-0123456789`);
      return p;
    });

    const opened = [];
    const closed = [];
    const openSpy = vi.fn(async (p, flags) => {
      const fh = await fs.promises.open(p, flags);
      const origClose = fh.close.bind(fh);
      const wrapped = {
        read: fh.read.bind(fh),
        close: vi.fn(async () => {
          closed.push(p);
          return origClose();
        }),
      };
      opened.push(p);
      return wrapped;
    });

    handlers = createMediaHandlers({
      open: openSpy,
      maxHandles: 2,
      idleMs: 60_000,
      getWindow: () => ({}),
    });
    for (const f of files) handlers.allowPath(f);

    // Repeated range reads on the same file should reuse one handle.
    await handlers.readFile(null, files[0], { start: 0, end: 4 });
    await handlers.readFile(null, files[0], { start: 4, end: 8 });
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(handlers.handleCacheSize()).toBe(1);

    // Access file 1 -> cache [0, 1]; touch file 0 -> LRU order [1, 0].
    await handlers.readFile(null, files[1], { start: 0, end: 4 });
    await handlers.readFile(null, files[0], { start: 0, end: 4 });
    expect(handlers.handleCacheSize()).toBe(2);
    expect(closed).toEqual([]);

    // Opening file 2 evicts least-recently-used file 1 (not file 0).
    await handlers.readFile(null, files[2], { start: 0, end: 4 });
    expect(handlers.handleCacheSize()).toBe(2);
    await vi.waitFor(() => expect(closed).toContain(files[1]));
    expect(closed).not.toContain(files[0]);

    // Closing all handles releases the remaining open descriptors.
    await handlers.closeAllHandles();
    expect(handlers.handleCacheSize()).toBe(0);
    expect(closed).toContain(files[0]);
    expect(closed).toContain(files[2]);
  });

  it('closes idle handles automatically after idleMs', async () => {
    const file = path.join(tmpDir, 'idle.bin');
    fs.writeFileSync(file, '0123456789');

    const closeSpy = vi.fn();
    handlers = createMediaHandlers({
      open: async (p, flags) => {
        const fh = await fs.promises.open(p, flags);
        const origClose = fh.close.bind(fh);
        return {
          read: fh.read.bind(fh),
          close: () => {
            closeSpy();
            return origClose();
          },
        };
      },
      idleMs: 40,
      getWindow: () => ({}),
    });
    handlers.allowPath(file);

    await handlers.readFile(null, file, { start: 0, end: 4 });
    expect(handlers.handleCacheSize()).toBe(1);
    await vi.waitFor(() => expect(closeSpy).toHaveBeenCalledTimes(1), { timeout: 1000 });
    expect(handlers.handleCacheSize()).toBe(0);
  });
});

describe('desktopBackend chunked streaming writes', () => {
  it('streams large blobs in chunks via openStream/writeStream/closeStream without calling arrayBuffer on the whole blob', async () => {
    const size = 2.5 * 1024 * 1024;
    const payload = new Uint8Array(size);
    payload[0] = 7;
    payload[size - 1] = 42;
    const blob = new Blob([payload]);
    const wholeArrayBuffer = vi.spyOn(blob, 'arrayBuffer');

    const chunks = [];
    const storage = {
      openStream: vi.fn(async () => ({ streamId: 's1' })),
      writeStream: vi.fn(async (_id, data, pos) => {
        chunks.push({ pos, len: data.byteLength, first: data[0], last: data[data.byteLength - 1] });
      }),
      closeStream: vi.fn(async () => ({ size })),
      abortStream: vi.fn(async () => {}),
      writeBytes: vi.fn(async () => {}),
    };

    const progress = [];
    const backend = desktopBackend({ storage }, 'library');
    await backend.writeBlob('media/big.mp4', blob, { onProgress: (p) => progress.push(p) });

    expect(wholeArrayBuffer).not.toHaveBeenCalled();
    expect(storage.writeBytes).not.toHaveBeenCalled();
    expect(storage.openStream).toHaveBeenCalledWith('library', 'media/big.mp4');
    expect(storage.closeStream).toHaveBeenCalledWith('s1');
    expect(storage.abortStream).not.toHaveBeenCalled();
    expect(chunks.length).toBe(3);
    expect(chunks[0]).toMatchObject({ pos: 0, len: 1024 * 1024, first: 7 });
    expect(chunks[1]).toMatchObject({ pos: 1024 * 1024, len: 1024 * 1024 });
    expect(chunks[2]).toMatchObject({ pos: 2 * 1024 * 1024, len: 0.5 * 1024 * 1024, last: 42 });
    expect(progress.at(-1)).toBe(1);
  });

  it('aborts the stream if a chunk write fails', async () => {
    const storage = {
      openStream: vi.fn(async () => ({ streamId: 's2' })),
      writeStream: vi.fn(async () => {
        throw new Error('ENOSPC');
      }),
      closeStream: vi.fn(async () => {}),
      abortStream: vi.fn(async () => {}),
    };
    const backend = desktopBackend({ storage }, 'library');
    await expect(backend.writeBlob('media/fail.mp4', new Blob([new Uint8Array(16)]))).rejects.toThrow('ENOSPC');
    expect(storage.abortStream).toHaveBeenCalledWith('s2');
    expect(storage.closeStream).not.toHaveBeenCalled();
  });
});
