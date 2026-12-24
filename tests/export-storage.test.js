import { afterEach, describe, expect, it, vi } from 'vitest';
import { WritableStream as NodeWritableStream } from 'node:stream/web';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { exportProject } from '../src/engine/exporter.js';
import { fixture, clip, onMain } from './helpers.js';

if (typeof globalThis.WritableStream !== 'function') {
  globalThis.WritableStream = NodeWritableStream;
}

const require = createRequire(import.meta.url);

afterEach(() => {
  vi.unstubAllGlobals();
  if (typeof window !== 'undefined') delete window.sibcutDesktop;
});

function temporaryStorage({ writeError } = {}) {
  const chunks = [];
  let closed = false;
  let name;
  const writable = new WritableStream({
    write(data) {
      if (writeError) throw writeError;
      chunks.push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice());
    },
    close() { closed = true; },
  });
  // FileSystemWritableFileStream's convenience write method releases its lock.
  writable.write = async (data) => {
    const writer = writable.getWriter();
    try { await writer.write(data); } finally { writer.releaseLock(); }
  };
  const dir = {
    async *keys() {},
    getFileHandle: vi.fn(async (key) => {
      name = key;
      return {
        createWritable: async () => writable,
        getFile: async () => {
          expect(closed).toBe(true);
          return new Blob(chunks);
        },
      };
    }),
    removeEntry: vi.fn(async () => {}),
  };
  const getDirectory = vi.fn(async () => ({ getDirectoryHandle: async () => dir }));
  vi.stubGlobal('navigator', { storage: { getDirectory } });
  return { getDirectory, dir, chunks, name: () => name };
}

function silentProject() {
  const p = fixture();
  onMain(p, clip('image', 0, 0.01));
  return p;
}

describe('WAV temporary storage', () => {
  it('streams PCM to a requested file, matching memory output, and releases it afterwards', async () => {
    const storage = temporaryStorage();
    const p = silentProject();
    const memory = await exportProject(p, {}, { audioFormat: 'wav' }, { kind: 'audio', target: 'memory' });
    const file = await exportProject(p, {}, { audioFormat: 'wav' }, { kind: 'audio', target: 'file' });
    expect(storage.getDirectory).toHaveBeenCalledTimes(1);
    expect(storage.chunks).toHaveLength(2); // RIFF header and one PCM chunk
    expect(await file.blob.arrayBuffer()).toEqual(await memory.blob.arrayBuffer());
    expect(file.blob.size).toBe(44 + 480 * 4);
    expect(storage.dir.removeEntry).not.toHaveBeenCalled();
    await file.release();
    expect(storage.dir.removeEntry).toHaveBeenCalledWith(storage.name());
  });

  it('discards its temporary file when audio cannot be read', async () => {
    const storage = temporaryStorage();
    const p = fixture();
    onMain(p, clip('video', 0, 0.01));
    await expect(exportProject(p, { mediaBlob: async () => { throw new Error('Offline'); } }, { audioFormat: 'wav' }, { kind: 'audio', target: 'file' })).rejects.toThrow('Offline');
    expect(storage.getDirectory).toHaveBeenCalledTimes(1);
    expect(storage.dir.removeEntry).toHaveBeenCalledWith(storage.name());
  });

  it('automatically selects a file for a large WAV before reading audio', async () => {
    const storage = temporaryStorage();
    const p = fixture();
    onMain(p, clip('video', 0, 3600));
    // Stop at the first source read; the test allocates only the 44-byte header.
    await expect(exportProject(p, { mediaBlob: async () => { throw new Error('Stop before mixing'); } }, { audioFormat: 'wav' }, { kind: 'audio' })).rejects.toThrow('Stop before mixing');
    expect(storage.getDirectory).toHaveBeenCalledTimes(1);
    expect(storage.chunks).toHaveLength(1);
    expect(storage.chunks[0].length).toBe(44);
    expect(storage.dir.removeEntry).toHaveBeenCalledWith(storage.name());
  });

  it('keeps the memory fallback when temporary storage is unavailable', async () => {
    const storage = temporaryStorage();
    storage.getDirectory.mockRejectedValue(new Error('Storage unavailable'));
    const result = await exportProject(silentProject(), {}, { audioFormat: 'wav' }, { kind: 'audio', target: 'file' });
    expect(result.blob.size).toBe(44 + 480 * 4);
    const bytes = await result.blob.arrayBuffer();
    await result.release();
    expect(await result.blob.arrayBuffer()).toEqual(bytes);
    expect(storage.dir.getFileHandle).not.toHaveBeenCalled();
  });

  it('rejects cancellation at the last chunk and discards its file', async () => {
    const storage = temporaryStorage();
    const controller = new AbortController();
    const pending = exportProject(silentProject(), {}, { audioFormat: 'wav' }, {
      kind: 'audio', target: 'file', signal: controller.signal,
      onProgress: ({ done, total }) => { if (done === total) controller.abort(); },
    });
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(storage.dir.removeEntry).toHaveBeenCalledWith(storage.name());
  });

  it('reports disk write failures and discards the temporary file', async () => {
    const storage = temporaryStorage({ writeError: new Error('Disk is full') });
    await expect(exportProject(silentProject(), {}, { audioFormat: 'wav' }, { kind: 'audio', target: 'file' })).rejects.toThrow('Disk is full');
    expect(storage.dir.removeEntry).toHaveBeenCalledWith(storage.name());
  });

  it.each(['resolve', 'reject'])('removes the temporary file while a canceled source read is still pending (%s later)', async (late) => {
    const storage = temporaryStorage();
    const p = fixture();
    onMain(p, clip('video', 0, 0.01));
    const controller = new AbortController();
    let complete;
    const library = { mediaBlob: vi.fn(() => new Promise((resolve, reject) => { complete = late === 'resolve' ? resolve : reject; })) };
    let outcome;
    const pending = exportProject(p, library, { audioFormat: 'wav' }, { kind: 'audio', target: 'file', signal: controller.signal })
      .then(() => { outcome = 'completed'; }, (err) => { outcome = err.name; });
    try {
      await vi.waitFor(() => expect(library.mediaBlob).toHaveBeenCalledTimes(1));
      controller.abort();
      await vi.waitFor(() => expect(outcome).toBe('AbortError'), { timeout: 200, interval: 5 });
      expect(storage.dir.removeEntry).toHaveBeenCalledWith(storage.name());
      expect(storage.chunks).toHaveLength(1); // Only the header, no source decoded.
    } finally {
      complete?.(late === 'resolve' ? new Blob(['late file']) : new Error('Late read failure'));
      await pending;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  });
});

describe('Desktop export stream IPC (electron/export-stream.cjs)', () => {
  const tempDirs = [];
  afterEach(async () => {
    while (tempDirs.length) {
      const dir = tempDirs.pop();
      await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  function makeTempDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sibcut-export-stream-'));
    tempDirs.push(dir);
    return dir;
  }

  it('rejects missing, relative, or unallowed outputPath and normalizes case on win32', async () => {
    const { createExportStreamHandlers } = require('../electron/export-stream.cjs');
    const handlers = createExportStreamHandlers({ platform: 'win32' });
    await expect(handlers.open(null, {})).rejects.toThrow(/absolute path/i);
    await expect(handlers.open(null, { outputPath: 'relative/out.mp4' })).rejects.toThrow(/absolute path/i);

    const blocked = path.join(makeTempDir(), 'blocked.mp4');
    await expect(handlers.open(null, { outputPath: blocked })).rejects.toThrow(/not allowed/i);

    const allowed = path.join(makeTempDir(), 'MixedCase.mp4');
    expect(handlers.allowPath(allowed)).toBe(true);
    expect(handlers.isPathAllowed(allowed.toUpperCase())).toBe(true);
    expect(handlers.isPathAllowed(allowed.toLowerCase())).toBe(true);
  });

  it('writes positioned chunks to disk and closes the file handle', async () => {
    const { createExportStreamHandlers } = require('../electron/export-stream.cjs');
    const handlers = createExportStreamHandlers();
    const outPath = path.join(makeTempDir(), 'nested', 'out.mp4');
    handlers.allowPath(outPath);
    const { streamId } = await handlers.open(null, { outputPath: outPath });

    await handlers.write(null, { streamId, data: new Uint8Array([1, 2, 3, 4]), position: 0 });
    await handlers.write(null, { streamId, data: new Uint8Array([9, 8]), position: 2 });
    const closed = await handlers.close(null, { streamId });

    expect(closed).toEqual({ outputPath: outPath, size: 4 });
    const written = await fs.promises.readFile(outPath);
    expect(Array.from(written)).toEqual([1, 2, 9, 8]);
    await expect(handlers.write(null, { streamId, data: new Uint8Array([5]), position: 0 })).rejects.toThrow(/closed|not found/i);
  });

  it('closes the file handle and deletes the partial file on abort', async () => {
    const { createExportStreamHandlers } = require('../electron/export-stream.cjs');
    const handlers = createExportStreamHandlers();
    const outPath = path.join(makeTempDir(), 'partial.mp4');
    handlers.allowPath(outPath);
    const { streamId } = await handlers.open(null, { outputPath: outPath });

    await handlers.write(null, { streamId, data: new Uint8Array([1, 2, 3, 4]), position: 0 });
    expect(fs.existsSync(outPath)).toBe(true);

    await handlers.abort(null, { streamId });
    expect(fs.existsSync(outPath)).toBe(false);
    // Idempotent second abort
    await expect(handlers.abort(null, { streamId })).resolves.toBeUndefined();
  });

  it('aborts all open streams for a closed BrowserWindow and registers IPC channels', async () => {
    const { registerExportStreamIpc } = require('../electron/export-stream.cjs');
    const registered = new Map();
    const ipcMain = { handle: vi.fn((ch, fn) => registered.set(ch, fn)) };
    const win = { id: 42, webContents: { id: 99 } };
    const BrowserWindow = { fromWebContents: (wc) => (wc?.id === 99 ? win : null) };
    const manager = registerExportStreamIpc({ ipcMain, BrowserWindow });

    const outPath = path.join(makeTempDir(), 'window-close.webm');
    await expect(registered.get('sibcut:export-stream-open')({ sender: { id: 99 } }, { outputPath: outPath })).rejects.toThrow(/not allowed/i);
    manager.allowPath(outPath);
    expect(manager.hasActiveForWindow(win)).toBe(false);
    const { streamId } = await registered.get('sibcut:export-stream-open')({ sender: { id: 99 } }, { outputPath: outPath });
    expect(manager.hasActiveForWindow(win)).toBe(true);
    await registered.get('sibcut:export-stream-write')(null, { streamId, data: new Uint8Array([7, 7, 7]), position: 0 });
    expect(fs.existsSync(outPath)).toBe(true);

    await manager.abortAllForWindow(win);
    expect(manager.hasActiveForWindow(win)).toBe(false);
    expect(fs.existsSync(outPath)).toBe(false);
    expect([...registered.keys()]).toEqual([
      'sibcut:export-stream-open',
      'sibcut:export-stream-write',
      'sibcut:export-stream-close',
      'sibcut:export-stream-abort',
    ]);
  });

  it('handles destroyed BrowserWindow and numeric windowId safely in hasActiveForWindow and abortAllForWindow', async () => {
    const { registerExportStreamIpc } = require('../electron/export-stream.cjs');
    const registered = new Map();
    const ipcMain = { handle: vi.fn((ch, fn) => registered.set(ch, fn)) };
    const winA = { id: 11, webContents: { id: 111 } };
    const winB = { id: 22, webContents: { id: 222 } };
    const BrowserWindow = {
      fromWebContents: (wc) => (wc?.id === 111 ? winA : wc?.id === 222 ? winB : null),
    };
    const manager = registerExportStreamIpc({ ipcMain, BrowserWindow });

    const dir = makeTempDir();
    const pathA = path.join(dir, 'a.mp4');
    const pathB = path.join(dir, 'b.mp4');
    manager.allowPath(pathA);
    manager.allowPath(pathB);

    const streamA = await registered.get('sibcut:export-stream-open')({ sender: { id: 111 } }, { outputPath: pathA });
    const streamB = await registered.get('sibcut:export-stream-open')({ sender: { id: 222 } }, { outputPath: pathB });

    const idGetter = vi.fn(() => { throw new TypeError('Object has been destroyed'); });
    const flaggedDestroyedWin = { isDestroyed: () => true, get id() { return idGetter(); } };
    expect(() => manager.hasActiveForWindow(flaggedDestroyedWin)).not.toThrow();
    expect(manager.hasActiveForWindow(flaggedDestroyedWin)).toBe(false);
    await expect(manager.abortAllForWindow(flaggedDestroyedWin)).resolves.toBeUndefined();
    expect(idGetter).not.toHaveBeenCalled();

    const throwingDestroyedWin = { isDestroyed: () => false, get id() { throw new TypeError('Object has been destroyed'); } };
    expect(() => manager.hasActiveForWindow(throwingDestroyedWin)).not.toThrow();
    expect(manager.hasActiveForWindow(throwingDestroyedWin)).toBe(false);
    await expect(manager.abortAllForWindow(throwingDestroyedWin)).resolves.toBeUndefined();

    // Numeric windowId cancels only winA's active stream and leaves winB untouched
    expect(manager.hasActiveForWindow(11)).toBe(true);
    expect(manager.hasActiveForWindow(22)).toBe(true);
    await manager.abortAllForWindow(11);
    expect(manager.hasActiveForWindow(11)).toBe(false);
    expect(manager.hasActiveForWindow(22)).toBe(true);
    expect(fs.existsSync(pathA)).toBe(false);
    expect(fs.existsSync(pathB)).toBe(true);

    await manager.abortAllForWindow(22);
    expect(fs.existsSync(pathB)).toBe(false);
    expect(streamA.streamId).not.toBe(streamB.streamId);
  });
});

describe('Desktop StreamTarget in exporter.js', () => {
  const tempDirs = [];
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.doUnmock('mediabunny');
    vi.doUnmock('../src/engine/compositor.js');
    vi.resetModules();
    while (tempDirs.length) {
      const dir = tempDirs.pop();
      await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  function makeTempDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sibcut-exporter-stream-'));
    tempDirs.push(dir);
    return dir;
  }

  function stubDesktopExportStream() {
    const { createExportStreamHandlers } = require('../electron/export-stream.cjs');
    const handlers = createExportStreamHandlers();
    const exportStream = {
      open: vi.fn((opts) => {
        if (opts?.outputPath) handlers.allowPath(opts.outputPath);
        return handlers.open(null, opts);
      }),
      write: vi.fn((streamId, data, position) => handlers.write(null, { streamId, data, position })),
      close: vi.fn((streamId) => handlers.close(null, { streamId })),
      abort: vi.fn((streamId) => handlers.abort(null, { streamId })),
    };
    window.sibcutDesktop = { isDesktop: true, exportStream };
    return exportStream;
  }

  it('exposes getExportStreamBridge only when running in Desktop Shell', async () => {
    const { getExportStreamBridge } = await import('../src/desktop/bridge.js');
    expect(getExportStreamBridge()).toBeNull();
    const bridge = stubDesktopExportStream();
    expect(getExportStreamBridge()).toBe(bridge);
  });

  it('streams WAV audio directly to outputPath without buffering in RAM and deletes partial file on abort', async () => {
    const exportStream = stubDesktopExportStream();
    const outPath = path.join(makeTempDir(), 'audio.wav');
    const result = await exportProject(silentProject(), {}, { audioFormat: 'wav' }, {
      kind: 'audio',
      outputPath: outPath,
    });
    expect(result.blob).toBeNull();
    expect(result.filePath).toBe(outPath);
    expect(result.outputPath).toBe(outPath);
    expect(result.size).toBe(44 + 480 * 4);
    expect(exportStream.open).toHaveBeenCalledWith({ outputPath: outPath });
    expect(exportStream.close).toHaveBeenCalledTimes(1);
    const written = await fs.promises.readFile(outPath);
    expect(written.byteLength).toBe(44 + 480 * 4);

    // release() (called when closing Export dialog) must NEVER delete a saved desktop file
    await result.release();
    expect(exportStream.abort).not.toHaveBeenCalled();
    expect(fs.existsSync(outPath)).toBe(true);
    expect((await fs.promises.readFile(outPath)).byteLength).toBe(44 + 480 * 4);

    // Explicit discard() (used when canceling) still cleans up
    await result.discard();
    expect(exportStream.abort).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(outPath)).toBe(false);

    // Abort mid-stream deletes partial file
    const abortPath = path.join(makeTempDir(), 'abort.wav');
    const controller = new AbortController();
    await expect(exportProject(silentProject(), {}, { audioFormat: 'wav' }, {
      kind: 'audio',
      outputPath: abortPath,
      signal: controller.signal,
      onProgress: ({ done, total }) => { if (done === total) controller.abort(); },
    })).rejects.toMatchObject({ name: 'AbortError' });
    expect(exportStream.abort).toHaveBeenCalledTimes(2);
    expect(fs.existsSync(abortPath)).toBe(false);
  });

  it.each([
    { format: 'mp4', codec: 'avc', expectedFastStart: 'reserve' },
    { format: 'mov', codec: 'hevc', expectedFastStart: 'reserve' },
    { format: 'webm', codec: 'vp9', expectedFastStart: undefined },
  ])('streams 8-bit $format ($codec) via Mediabunny StreamTarget to outputPath on Desktop', async ({ format, codec, expectedFastStart }) => {
    const exportStream = stubDesktopExportStream();
    const seen = { targets: [], formats: [], fastStarts: [] };
    vi.resetModules();
    vi.doMock('../src/engine/compositor.js', () => ({
      Compositor: class {
        resize() {}
        render() { return true; }
        dispose() {}
      },
    }));
    vi.doMock('mediabunny', async (original) => {
      const real = await original();
      return {
        ...real,
        canEncodeVideo: async () => true,
        canEncodeAudio: async () => true,
        Mp4OutputFormat: class { constructor(opts) { seen.formats.push('mp4'); seen.fastStarts.push(opts?.fastStart); } },
        MovOutputFormat: class { constructor(opts) { seen.formats.push('mov'); seen.fastStarts.push(opts?.fastStart); } },
        WebMOutputFormat: class { constructor(opts) { seen.formats.push('webm'); seen.fastStarts.push(opts?.fastStart); } },
        Output: class {
          state = 'pending';
          constructor({ target }) {
            seen.targets.push(target);
            this.target = target;
          }
          addVideoTrack() {}
          addAudioTrack() {}
          setMetadataTags() {}
          async start() { this.state = 'started'; }
          async finalize() {
            const writer = this.target._writable.getWriter();
            await writer.write({ type: 'write', data: new Uint8Array([0x00, 0x00, 0x00, 0x18]), position: 0 });
            await writer.write({ type: 'write', data: new Uint8Array([0x66, 0x74, 0x79, 0x70]), position: 4 });
            await writer.close();
            this.state = 'finalized';
          }
          async cancel() {
            await this.target._writable.abort().catch(() => {});
            this.state = 'canceled';
          }
        },
        CanvasSource: class { async add() {} close() {} },
        AudioSampleSource: class { async add() {} close() {} },
      };
    });

    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ close() {} })));
    const { exportProject: exportProjectFresh } = await import('../src/engine/exporter.js');
    const outPath = path.join(makeTempDir(), `out.${format}`);
    const result = await exportProjectFresh(silentProject(), { mediaBlob: async () => new Blob(['img']) }, { format, codec, includeAudio: false }, {
      kind: 'video',
      outputPath: outPath,
    });

    expect(seen.targets[0].constructor.name).toBe('StreamTarget');
    expect(seen.formats[0]).toBe(format);
    expect(seen.fastStarts[0]).toBe(expectedFastStart);
    expect(result.blob).toBeNull();
    expect(result.filePath).toBe(outPath);
    expect(result.outputPath).toBe(outPath);
    expect(result.size).toBe(8);
    expect(exportStream.open).toHaveBeenCalledWith({ outputPath: outPath });
    expect(exportStream.close).toHaveBeenCalledTimes(1);
    const onDisk = await fs.promises.readFile(outPath);
    expect(Array.from(onDisk)).toEqual([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);
  });

  it('closes file handle and deletes partial file when video export fails or aborts mid-stream', async () => {
    const exportStream = stubDesktopExportStream();
    vi.resetModules();
    vi.doMock('../src/engine/compositor.js', () => ({
      Compositor: class {
        resize() {}
        render() { return true; }
        dispose() {}
      },
    }));
    vi.doMock('mediabunny', async (original) => {
      const real = await original();
      return {
        ...real,
        canEncodeVideo: async () => true,
        canEncodeAudio: async () => true,
        Output: class {
          state = 'pending';
          constructor({ target }) { this.target = target; }
          addVideoTrack() {}
          addAudioTrack() {}
          setMetadataTags() {}
          async start() {
            this.state = 'started';
            const writer = this.target._writable.getWriter();
            await writer.write({ type: 'write', data: new Uint8Array([1, 2, 3, 4]), position: 0 });
            writer.releaseLock();
          }
          async finalize() { this.state = 'finalized'; }
          async cancel() {
            await this.target._writable.abort().catch(() => {});
            this.state = 'canceled';
          }
        },
        CanvasSource: class {
          async add() { throw new Error('Simulated GPU encoder failure'); }
          close() {}
        },
        AudioSampleSource: class { async add() {} close() {} },
      };
    });

    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ close() {} })));
    const { exportProject: exportProjectFresh } = await import('../src/engine/exporter.js');
    const outPath = path.join(makeTempDir(), 'failed.mp4');
    await expect(exportProjectFresh(silentProject(), { mediaBlob: async () => new Blob(['img']) }, { format: 'mp4', codec: 'avc', includeAudio: false }, {
      kind: 'video',
      outputPath: outPath,
    })).rejects.toThrow('Simulated GPU encoder failure');

    expect(exportStream.abort).toHaveBeenCalled();
    expect(fs.existsSync(outPath)).toBe(false);
  });

  it('supports a caller-provided WritableStream via StreamTarget without buffering in RAM', async () => {
    vi.resetModules();
    vi.doMock('../src/engine/compositor.js', () => ({
      Compositor: class {
        resize() {}
        render() { return true; }
        dispose() {}
      },
    }));
    const seen = { targets: [] };
    vi.doMock('mediabunny', async (original) => {
      const real = await original();
      return {
        ...real,
        canEncodeVideo: async () => true,
        canEncodeAudio: async () => true,
        Output: class {
          state = 'pending';
          constructor({ target }) { seen.targets.push(target); this.target = target; }
          addVideoTrack() {}
          addAudioTrack() {}
          setMetadataTags() {}
          async start() { this.state = 'started'; }
          async finalize() {
            const writer = this.target._writable.getWriter();
            await writer.write({ type: 'write', data: new Uint8Array([42]), position: 0 });
            await writer.close();
            this.state = 'finalized';
          }
          async cancel() { this.state = 'canceled'; }
        },
        CanvasSource: class { async add() {} close() {} },
        AudioSampleSource: class { async add() {} close() {} },
      };
    });

    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ close() {} })));
    const { exportProject: exportProjectFresh } = await import('../src/engine/exporter.js');
    const written = [];
    const writable = new WritableStream({
      write(chunk) { written.push(chunk); },
    });
    const result = await exportProjectFresh(silentProject(), { mediaBlob: async () => new Blob(['img']) }, { format: 'mp4', codec: 'avc', includeAudio: false }, {
      kind: 'video',
      writable,
    });

    expect(seen.targets[0].constructor.name).toBe('StreamTarget');
    expect(result.blob).toBeNull();
    expect(written).toHaveLength(1);
    expect(Array.from(written[0].data)).toEqual([42]);
  });
});
