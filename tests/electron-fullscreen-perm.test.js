import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  registerThumbnailIpc,
  createThumbnailHandlers,
  getDiskFree,
  buildFfmpegThumbArgs,
  normalizeThumbRequest,
  isSafeAbsolutePath,
} from '../electron/thumbnail-ipc.cjs';
import {
  getDesktopDiskFree,
  getDesktopThumbnail,
  requestCutoutWarmUp,
} from '../src/desktop/bridge.js';

function createFakeIpc() {
  const handlers = new Map();
  return {
    handlers,
    handle(channel, fn) {
      handlers.set(channel, fn);
    },
    invoke(channel, event = {}, ...args) {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`Missing handler for ${channel}`);
      return fn(event, ...args);
    },
  };
}

function makeFakeJpeg(seed = 1) {
  return Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, seed & 0xff, 0xff, 0xd9]);
}

function runCmd(bin, args) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { shell: false, windowsHide: true, timeout: 15000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${err.message}\n${stderr}`));
      else resolve({ stdout, stderr });
    });
  });
}

describe('electron/main.cjs fullscreen, async media I/O, and lazy cutout warmup', () => {
  const mainSrc = fs.readFileSync(path.resolve('electron/main.cjs'), 'utf8');
  const preloadSrc = fs.readFileSync(path.resolve('electron/preload.cjs'), 'utf8');

  it('includes fullscreen in ALLOWED_PERMISSIONS', () => {
    const match = mainSrc.match(/const ALLOWED_PERMISSIONS = new Set\(\[([^\]]+)\]\)/);
    expect(match).not.toBeNull();
    expect(match[1]).toContain("'fullscreen'");
  });

  it('uses async fs.promises.stat with cache and 256 KB highWaterMark in streamLocalFileResponse', () => {
    const fnStart = mainSrc.indexOf('async function streamLocalFileResponse');
    expect(fnStart).toBeGreaterThan(-1);
    const fnBlock = mainSrc.slice(fnStart, mainSrc.indexOf('function registerMediaProtocol'));
    expect(fnBlock).not.toContain('fs.statSync');
    expect(mainSrc).toContain('MEDIA_STAT_CACHE_TTL_MS = 5000');
    expect(mainSrc).toContain('MEDIA_STREAM_HIGH_WATER_MARK = 256 * 1024');
    expect(mainSrc).toContain('await fs.promises.stat(filePath)');
    expect(mainSrc).toContain('invalidateMediaStat(filePath)');
    expect(mainSrc).toContain('highWaterMark: MEDIA_STREAM_HIGH_WATER_MARK');
  });

  it('defers DirectML cutout warmup behind sibcut:cutout-warmup IPC handler', () => {
    const readyStart = mainSrc.indexOf("win.once('ready-to-show'");
    const readyEnd = mainSrc.indexOf("if (process.env.SIBCUT_SMOKE_CHECK === '1')", readyStart);
    const readyBlock = mainSrc.slice(readyStart, readyEnd);
    expect(readyBlock).not.toContain('warmUp');
    expect(mainSrc).toContain("ipcMain.handle('sibcut:cutout-warmup'");
    expect(mainSrc).toContain('registerThumbnailIpc(');
  });

  it('exposes exact contract methods in electron/preload.cjs', () => {
    expect(preloadSrc).toContain("diskFree: (dirPath) => ipcRenderer.invoke('sibcut:disk-free', dirPath)");
    expect(preloadSrc).toContain("ffmpegThumb: (opts) => ipcRenderer.invoke('sibcut:ffmpeg-thumb', opts)");
    expect(preloadSrc).toContain("cutoutWarmUp: () => ipcRenderer.invoke('sibcut:cutout-warmup')");
    expect(preloadSrc).toContain("setCloseGuard: (active) => ipcRenderer.invoke('sibcut:window-set-close-guard'");
    expect(preloadSrc).toContain("onCloseCheck:");
    expect(preloadSrc).toContain("onSaveBeforeClose:");
  });

  it('guards decodeURIComponent, intercepts close with Save/Dont Save/Cancel, aborts storage streams, and forwards allowlists', () => {
    expect(mainSrc).toContain('function safeDecodeURIComponent');
    expect(mainSrc).toContain("new Response('Bad Request', { status: 400 })");
    expect(mainSrc).toContain("win.webContents.on('will-prevent-unload'");
    expect(mainSrc).toContain("win.on('close'");
    expect(mainSrc).toContain("buttons: ['Save', \"Don't Save\", 'Cancel']");
    expect(mainSrc).toContain('storageHandlers?.abortAllStreams?.()');
    expect(mainSrc).toContain('exportStreamManager?.allowPath?.(res.filePath)');
    expect(mainSrc).toContain('storageHandlers?.allowProjectPath?.(request.projectPath)');
    expect(mainSrc).not.toContain('let cutoutWarmUpPromise');
  });
});

describe('src/desktop/bridge.js helpers', () => {
  afterEach(() => {
    delete window.sibcutDesktop;
  });

  it('returns null / no-ops safely when not on desktop', async () => {
    delete window.sibcutDesktop;
    expect(await getDesktopDiskFree()).toBeNull();
    expect(await getDesktopThumbnail({ sourcePath: 'C:\\a.mp4' })).toBeNull();
    await expect(requestCutoutWarmUp()).resolves.toBeUndefined();
  });

  it('forwards diskFree, ffmpegThumb, and cutoutWarmUp to window.sibcutDesktop', async () => {
    const jpeg = makeFakeJpeg(42);
    const bridge = {
      isDesktop: true,
      diskFree: vi.fn(async () => ({ freeBytes: 9_000_000_000, totalBytes: 500_000_000_000 })),
      ffmpegThumb: vi.fn(async () => jpeg.buffer.slice(jpeg.byteOffset, jpeg.byteOffset + jpeg.byteLength)),
      cutoutWarmUp: vi.fn(async () => {}),
    };
    window.sibcutDesktop = bridge;

    const free = await getDesktopDiskFree('C:\\Cache');
    expect(bridge.diskFree).toHaveBeenCalledWith('C:\\Cache');
    expect(free).toEqual({ freeBytes: 9_000_000_000, totalBytes: 500_000_000_000 });

    const thumb = await getDesktopThumbnail({ sourcePath: 'C:\\video.mp4', timeSec: 1.5, width: 320, height: 180 });
    expect(bridge.ffmpegThumb).toHaveBeenCalledWith({ sourcePath: 'C:\\video.mp4', timeSec: 1.5, width: 320, height: 180 });
    expect(thumb).toBeInstanceOf(Uint8Array);
    expect(thumb[0]).toBe(0xff);
    expect(thumb[1]).toBe(0xd8);

    await requestCutoutWarmUp();
    expect(bridge.cutoutWarmUp).toHaveBeenCalledTimes(1);
  });

  it('returns null when bridge throws or returns malformed payloads', async () => {
    window.sibcutDesktop = {
      isDesktop: true,
      diskFree: vi.fn(async () => ({ freeBytes: NaN, totalBytes: 100 })),
      ffmpegThumb: vi.fn(async () => { throw new Error('boom'); }),
      cutoutWarmUp: vi.fn(async () => { throw new Error('boom'); }),
    };
    expect(await getDesktopDiskFree()).toBeNull();
    expect(await getDesktopThumbnail({ sourcePath: 'C:\\video.mp4' })).toBeNull();
    await expect(requestCutoutWarmUp()).resolves.toBeUndefined();
  });
});

describe('electron/thumbnail-ipc.cjs diskFree', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sibcut-diskfree-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns finite { freeBytes, totalBytes } for existing and not-yet-created dirs inside allowed root', async () => {
    const res = await getDiskFree(undefined, { defaultDir: tmpDir });
    expect(res).not.toBeNull();
    expect(Number.isFinite(res.freeBytes)).toBe(true);
    expect(Number.isFinite(res.totalBytes)).toBe(true);
    expect(res.freeBytes).toBeGreaterThanOrEqual(0);
    expect(res.totalBytes).toBeGreaterThan(0);

    const nestedMissing = path.join(tmpDir, 'nonexistent', 'cache', 'proxies');
    const nestedRes = await getDiskFree(nestedMissing, {
      defaultDir: tmpDir,
      allowedRoots: [tmpDir],
    });
    expect(nestedRes).not.toBeNull();
    expect(nestedRes.totalBytes).toBeGreaterThan(0);
  });

  it('rejects relative paths, NUL bytes, device paths, and disallowed roots', async () => {
    expect(isSafeAbsolutePath('relative/path')).toBe(false);
    expect(isSafeAbsolutePath(`${tmpDir}\0bad`)).toBe(false);
    expect(isSafeAbsolutePath('\\\\.\\PhysicalDrive0')).toBe(false);

    expect(await getDiskFree('relative/dir', { defaultDir: tmpDir, allowedRoots: [tmpDir] })).toBeNull();
    expect(await getDiskFree(`${tmpDir}\0evil`, { defaultDir: tmpDir, allowedRoots: [tmpDir] })).toBeNull();
    expect(await getDiskFree(os.homedir(), { defaultDir: tmpDir, allowedRoots: [tmpDir] })).toBeNull();
    expect(await getDiskFree(tmpDir, { defaultDir: tmpDir, statfs: null })).toBeNull();
    expect(await getDiskFree(tmpDir, {
      defaultDir: tmpDir,
      statfs: async () => { throw new Error('ENOSYS'); },
    })).toBeNull();
  });

  it('registers sibcut:disk-free and sibcut:ffmpeg-thumb IPC handlers', async () => {
    const ipc = createFakeIpc();
    registerThumbnailIpc({ ipcMain: ipc, cacheDir: tmpDir, allowedRoots: [tmpDir] });
    expect(ipc.handlers.has('sibcut:disk-free')).toBe(true);
    expect(ipc.handlers.has('sibcut:ffmpeg-thumb')).toBe(true);
    const info = await ipc.invoke('sibcut:disk-free');
    expect(info).toEqual({
      freeBytes: expect.any(Number),
      totalBytes: expect.any(Number),
    });
  });
});

describe('electron/thumbnail-ipc.cjs ffmpegThumb', () => {
  let tmpDir;
  let videoFile;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sibcut-thumb-ipc-'));
    videoFile = path.join(tmpDir, 'sample.mp4');
    fs.writeFileSync(videoFile, 'dummy-video-bytes');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('normalizes and builds safe ffmpeg args', () => {
    expect(normalizeThumbRequest({ sourcePath: 'relative.mp4' })).toBeNull();
    const req = normalizeThumbRequest({ sourcePath: videoFile, timeSec: -5, width: 9999, height: 1 });
    expect(req.timeSec).toBe(0);
    expect(req.width).toBe(1920);
    expect(req.height).toBe(16);

    const args = buildFfmpegThumbArgs(videoFile, { timeSec: 2.5, width: 320, height: 180 });
    expect(args).toContain('-ss');
    expect(args).toContain('2.500');
    expect(args).toContain('-i');
    expect(args).toContain(videoFile);
    expect(args).toContain('scale=320:180:force_original_aspect_ratio=decrease');
    expect(args).toContain('image2pipe');
    expect(args).toContain('mjpeg');
    expect(args[args.length - 1]).toBe('pipe:1');
  });

  it('validates allowed paths, missing files, and JPEG magic bytes', async () => {
    const execFileSpy = vi.fn(async () => makeFakeJpeg(1));
    const h = createThumbnailHandlers({
      cacheDir: path.join(tmpDir, 'cache'),
      isPathAllowed: (p) => p === path.resolve(videoFile),
      execFile: execFileSpy,
    });

    expect(await h.ffmpegThumb({}, { sourcePath: 'relative.mp4' })).toBeNull();
    expect(await h.ffmpegThumb({}, { sourcePath: path.join(tmpDir, 'blocked.mp4') })).toBeNull();
    expect(await h.ffmpegThumb({}, { sourcePath: `${videoFile}\0.mp4` })).toBeNull();
    expect(execFileSpy).not.toHaveBeenCalled();

    const badJpegHandlers = createThumbnailHandlers({
      cacheDir: path.join(tmpDir, 'cache-bad'),
      isPathAllowed: () => true,
      execFile: async () => Buffer.from('not-a-jpeg'),
    });
    expect(await badJpegHandlers.ffmpegThumb({}, { sourcePath: videoFile, timeSec: 0 })).toBeNull();
  });

  it('deduplicates in-flight requests, hits memory/disk cache, and enforces concurrency limit', async () => {
    const cacheDir = path.join(tmpDir, 'cache');
    let active = 0;
    let maxActive = 0;
    const calls = [];
    const fakeExec = vi.fn(async (_bin, args, opts) => {
      expect(opts.shell).toBe(false);
      expect(opts.windowsHide).toBe(true);
      expect(opts.timeout).toBe(8000);
      calls.push(args);
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 25));
      active--;
      return makeFakeJpeg(calls.length);
    });

    const h1 = createThumbnailHandlers({
      cacheDir,
      isPathAllowed: () => true,
      execFile: fakeExec,
      maxConcurrency: 2,
    });

    // 3 identical concurrent requests -> 1 ffmpeg call
    const [a, b, c] = await Promise.all([
      h1.ffmpegThumb({}, { sourcePath: videoFile, timeSec: 1.0, width: 320, height: 180 }),
      h1.ffmpegThumb({}, { sourcePath: videoFile, timeSec: 1.0, width: 320, height: 180 }),
      h1.ffmpegThumb({}, { sourcePath: videoFile, timeSec: 1.0, width: 320, height: 180 }),
    ]);
    expect(fakeExec).toHaveBeenCalledTimes(1);
    expect(a).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
    expect(Buffer.from(a).equals(Buffer.from(c))).toBe(true);

    // Mutating returned buffer must not corrupt cache
    a[0] = 0x00;
    const cachedMem = await h1.ffmpegThumb({}, { sourcePath: videoFile, timeSec: 1.0, width: 320, height: 180 });
    expect(cachedMem[0]).toBe(0xff);
    expect(fakeExec).toHaveBeenCalledTimes(1);

    // Fresh handler instance hits disk cache (wait briefly for async atomic write)
    const h2 = createThumbnailHandlers({
      cacheDir,
      isPathAllowed: () => true,
      execFile: fakeExec,
      maxConcurrency: 2,
    });
    const cachedDisk = await h2.ffmpegThumb({}, { sourcePath: videoFile, timeSec: 1.0, width: 320, height: 180 });
    expect(Buffer.from(cachedDisk).equals(Buffer.from(cachedMem))).toBe(true);
    expect(fakeExec).toHaveBeenCalledTimes(1);

    // 5 distinct timestamps -> max concurrent spawns never exceeds 2
    await Promise.all([2, 3, 4, 5, 6].map((t) =>
      h1.ffmpegThumb({}, { sourcePath: videoFile, timeSec: t, width: 320, height: 180 }),
    ));
    expect(maxActive).toBeLessThanOrEqual(2);
    expect(fakeExec).toHaveBeenCalledTimes(6);
  });

  const ffmpegExe = path.resolve('build', 'ffmpeg', 'ffmpeg.exe');
  it.skipIf(!fs.existsSync(ffmpegExe))('smoke-tests real bundled build/ffmpeg/ffmpeg.exe extraction and caching', async () => {
    const realMp4 = path.join(tmpDir, 'real-smoke.mp4');
    await runCmd(ffmpegExe, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc=duration=1:size=320x180:rate=15',
      '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast',
      realMp4,
    ]);

    const cacheDir = path.join(tmpDir, 'real-cache');
    const h = createThumbnailHandlers({
      cacheDir,
      isPathAllowed: (p) => p === path.resolve(realMp4),
      resolveFfmpegPath: () => ffmpegExe,
    });

    const jpg = await h.ffmpegThumb({}, { sourcePath: realMp4, timeSec: 0.4, width: 160, height: 90 });
    expect(jpg).toBeInstanceOf(Uint8Array);
    expect(jpg.byteLength).toBeGreaterThan(200);
    expect(jpg[0]).toBe(0xff);
    expect(jpg[1]).toBe(0xd8);
    expect(h.getStats().memEntries).toBe(1);
    expect(h.getStats().diskEntries).toBe(1);
  });
});
