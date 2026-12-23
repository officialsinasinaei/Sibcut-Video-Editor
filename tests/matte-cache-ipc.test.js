import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { registerMatteCacheIpc, isValidKey, isValidFrameIdx } from '../electron/matte-cache-ipc.cjs';

function createFakeIpc() {
  const handlers = new Map();
  return {
    handle(channel, fn) {
      handlers.set(channel, fn);
    },
    invoke(channel, event, ...args) {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`Missing handler for ${channel}`);
      return fn(event, ...args);
    },
  };
}

function makeMatte(w = 64, h = 64) {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = x - w / 2;
      const dy = y - h / 2;
      out[y * w + x] = dx * dx + dy * dy < (w * 0.3) ** 2 ? 255 : 0;
    }
  }
  return out;
}

describe('electron/matte-cache-ipc.cjs', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sibcut-matte-cache-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('round-trips zlib-deflated 8-bit grayscale frames and tracks hasFrames()', async () => {
    const ipc = createFakeIpc();
    registerMatteCacheIpc({ ipcMain: ipc, cacheRoot: tmpDir });
    const key = 'fp123__ppmattingv2-1__lb-ef-cc-1';
    const matte = makeMatte(128, 128);

    const wRes = await ipc.invoke('sibcut:matte-cache-write', {}, key, 12, matte, 128, 128);
    expect(wRes.ok).toBe(true);
    expect(wRes.compressedBytes).toBeLessThan(wRes.rawBytes / 5);

    await ipc.invoke('sibcut:matte-cache-write', {}, key, 2, matte, 128, 128);
    const hit = await ipc.invoke('sibcut:matte-cache-read', {}, key, 12);
    expect(hit).toBeTruthy();
    expect(hit.width).toBe(128);
    expect(hit.height).toBe(128);
    expect(Buffer.from(hit.bytes).equals(Buffer.from(matte))).toBe(true);

    expect(await ipc.invoke('sibcut:matte-cache-read', {}, key, 99)).toBeNull();

    const listing = await ipc.invoke('sibcut:matte-cache-has-frames', {}, key);
    expect(listing).toEqual({ count: 2, frames: [2, 12] });
  });

  it('strictly rejects path traversal keys and invalid frame indices/dimensions', async () => {
    const ipc = createFakeIpc();
    const ctrl = registerMatteCacheIpc({ ipcMain: ipc, cacheRoot: tmpDir });
    const matte = makeMatte(16, 16);

    for (const bad of ['../escape', '..\\escape', 'a/b', 'a\\b', '.hidden', 'ok..bad', '', null, 'foo\0bar']) {
      expect(isValidKey(bad)).toBe(false);
      const wRes = await ctrl.writeFrame(bad, 0, matte, 16, 16);
      expect(wRes.ok).toBe(false);
      expect(await ctrl.readFrame(bad, 0)).toBeNull();
      expect(await ctrl.hasFrames(bad)).toEqual({ count: 0, frames: [] });
      if (bad !== null) expect((await ctrl.clearCache(bad)).ok).toBe(false);
    }

    expect(isValidFrameIdx(-1)).toBe(false);
    expect(isValidFrameIdx(1.5)).toBe(false);
    expect(isValidFrameIdx(0)).toBe(true);
    expect((await ctrl.writeFrame('valid-key', -1, matte, 16, 16)).ok).toBe(false);
    expect((await ctrl.writeFrame('valid-key', 0, matte, 0, 16)).ok).toBe(false);
    expect((await ctrl.writeFrame('valid-key', 0, new Uint8Array(4), 16, 16)).ok).toBe(false);
  });

  it('enforces LRU disk cap and clears single keys or entire cache', async () => {
    const ipc = createFakeIpc();
    // Use true high-entropy bytes so zlib cannot shrink frames below the LRU cap.
    const makeNoise = () => new Uint8Array(crypto.randomBytes(64 * 64));

    const ctrl = registerMatteCacheIpc({ ipcMain: ipc, cacheRoot: tmpDir, maxBytes: 9000 });
    const wA = await ctrl.writeFrame('assetA__m__p', 0, makeNoise(), 64, 64);
    await new Promise((r) => setTimeout(r, 15));
    await ctrl.writeFrame('assetB__m__p', 0, makeNoise(), 64, 64);
    await new Promise((r) => setTimeout(r, 15));
    // Touch assetA so assetB becomes the least recently accessed directory.
    expect(await ctrl.readFrame('assetA__m__p', 0)).toBeTruthy();
    await new Promise((r) => setTimeout(r, 15));
    await ctrl.writeFrame('assetC__m__p', 0, makeNoise(), 64, 64);

    await ctrl.pruneNow();
    const stats = await ctrl.getStats();
    expect(stats.totalBytes).toBeLessThanOrEqual(9000);
    expect(wA.compressedBytes).toBeGreaterThan(3000);
    expect(await ctrl.readFrame('assetB__m__p', 0)).toBeNull(); // evicted as LRU
    expect(await ctrl.readFrame('assetC__m__p', 0)).toBeTruthy();

    await ctrl.clearCache('assetC__m__p');
    expect(await ctrl.readFrame('assetC__m__p', 0)).toBeNull();

    await ctrl.clearCache();
    expect((await ctrl.getStats()).totalBytes).toBe(0);
    expect((await ctrl.getStats()).entryCount).toBe(0);
  });

  it('writes frames atomically via atomicWriteFile without colliding temp files', async () => {
    const src = fs.readFileSync(path.resolve('electron/matte-cache-ipc.cjs'), 'utf8');
    expect(src).toContain('atomicWriteFile');
    expect(src).not.toContain('${filePath}.${process.pid}.${Date.now()}.tmp');

    const ipc = createFakeIpc();
    const ctrl = registerMatteCacheIpc({ ipcMain: ipc, cacheRoot: tmpDir });
    const key = 'concurrent__m__p';
    const writes = Array.from({ length: 8 }, (_, i) => {
      const m = new Uint8Array(16 * 16).fill(i * 20);
      return ctrl.writeFrame(key, 0, m, 16, 16);
    });
    const results = await Promise.all(writes);
    expect(results.every((r) => r.ok)).toBe(true);
    const files = fs.readdirSync(path.join(tmpDir, key));
    expect(files).toEqual(['0.bin']);
    expect(await ctrl.readFrame(key, 0)).toBeTruthy();
  });
});
