import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const {
  buildFfmpegThumbArgs,
  createThumbnailHandlers,
  isValidJpeg,
} = require('../electron/thumbnail-ipc.cjs');
const { resolveFfmpegPath } = require('../electron/ffmpeg-export.cjs');

// Mock mediabunny selectively so probeSource tests can simulate ProRes (canDecode() === false).
let mockInputFactory = null;
vi.mock('mediabunny', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    Input: class MockInput {
      constructor(opts) {
        this.disposed = false;
        this._inner = mockInputFactory ? mockInputFactory(opts) : new actual.Input(opts);
      }
      getPrimaryVideoTrack() { return this._inner.getPrimaryVideoTrack(); }
      getPrimaryAudioTrack() { return this._inner.getPrimaryAudioTrack(); }
      computeDuration() { return this._inner.computeDuration(); }
      dispose() {
        this.disposed = true;
        this._inner.dispose?.();
      }
    },
  };
});

import { probeSource } from '../src/media/probe.js';
import { MediaService } from '../src/media/media-service.js';

const flush = async () => { for (let i = 0; i < 16; i++) await Promise.resolve(); };

function stubWorkers() {
  const made = [];
  vi.stubGlobal('Worker', class {
    constructor() { made.push(this); }
    postMessage = vi.fn();
    terminate = vi.fn();
  });
  return made;
}

function makeFakeJpeg() {
  return new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);
}

afterEach(() => {
  mockInputFactory = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('probe.js preserves container metadata when WebCodecs cannot decode', () => {
  it('keeps real width, height, fps, duration, hasVideo, and hasAudio for ProRes without fallbackFile', async () => {
    mockInputFactory = () => ({
      getPrimaryVideoTrack: async () => ({
        getDisplayWidth: async () => 1920,
        getDisplayHeight: async () => 1080,
        computePacketStats: async () => ({ averagePacketRate: 30 }),
        canDecode: async () => false,
      }),
      getPrimaryAudioTrack: async () => ({
        canDecode: async () => false,
      }),
      computeDuration: async () => 276.033333,
      dispose: vi.fn(),
    });

    const res = await probeSource({}, { name: 'jirapro1080.mov', size: 5_292_889_913, kind: 'video' });
    expect(res).toMatchObject({
      kind: 'video',
      width: 1920,
      height: 1080,
      fps: 30,
      duration: 276_033_333,
      hasVideo: true,
      hasAudio: true,
      decodable: false,
      soundUnsupported: true,
    });
  });

  it('does not overwrite container metadata when <video> element reports zeros for ProRes', async () => {
    mockInputFactory = () => ({
      getPrimaryVideoTrack: async () => ({
        getDisplayWidth: async () => 1920,
        getDisplayHeight: async () => 1080,
        computePacketStats: async () => ({ averagePacketRate: 29.97 }),
        canDecode: async () => false,
      }),
      getPrimaryAudioTrack: async () => ({
        canDecode: async () => false,
      }),
      computeDuration: async () => 276.033333,
      dispose: vi.fn(),
    });

    const fakeEl = {
      preload: '',
      muted: false,
      videoWidth: 0,
      videoHeight: 0,
      duration: 276.033333,
      webkitAudioDecodedByteCount: 0,
      removeAttribute: vi.fn(),
      load: vi.fn(),
      set src(_v) { queueMicrotask(() => this.onloadedmetadata?.()); },
    };
    const origCreate = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tag) => (tag === 'video' ? fakeEl : origCreate(tag)));
    const origCreateUrl = URL.createObjectURL;
    const origRevokeUrl = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:fake');
    URL.revokeObjectURL = vi.fn();

    try {
      const file = new File([new Uint8Array(64)], 'jirapro1080.mov', { type: 'video/quicktime' });
      const res = await probeSource({}, { name: file.name, size: file.size, kind: 'video', fallbackFile: file });
      expect(res).toMatchObject({
        kind: 'video',
        width: 1920,
        height: 1080,
        fps: 29.97,
        duration: 276_033_333,
        hasVideo: true,
        hasAudio: true,
        decodable: false,
      });
    } finally {
      URL.createObjectURL = origCreateUrl;
      URL.revokeObjectURL = origRevokeUrl;
    }
  });

  it('falls back to codedWidth/codedHeight if getDisplayWidth/Height return 0', async () => {
    mockInputFactory = () => ({
      getPrimaryVideoTrack: async () => ({
        codedWidth: 3840,
        codedHeight: 2160,
        getDisplayWidth: async () => 0,
        getDisplayHeight: async () => { throw new Error('no display size'); },
        computePacketStats: async () => ({ averagePacketRate: 29.97 }),
        canDecode: async () => false,
      }),
      getPrimaryAudioTrack: async () => null,
      computeDuration: async () => 12,
      dispose: vi.fn(),
    });

    const res = await probeSource({}, { name: 'clip.mov', size: 1000, kind: 'video' });
    expect(res).toMatchObject({ width: 3840, height: 2160, hasVideo: true, hasAudio: false, decodable: false });
  });
});

describe('media-service.js FFmpeg fallback for black frames, failed decodes, and missing filmstrips', () => {
  it('retries later timestamps via FFmpeg when poster frame is black at t=0', async () => {
    const made = stubWorkers();
    const blackWeb = { tag: 'black-web', close: vi.fn() };
    const blackFf = { tag: 'black-ff', close: vi.fn() };
    const brightFf = { tag: 'bright-ff', close: vi.fn() };

    const ffCalls = [];
    const getDesktopThumbnail = vi.fn(async ({ timeSec }) => {
      ffCalls.push(timeSec);
      return makeFakeJpeg();
    });
    let bmpSeq = 0;
    vi.stubGlobal('createImageBitmap', vi.fn(async () => (++bmpSeq === 1 ? blackFf : brightFf)));

    const service = new MediaService(
      { mediaBlob: async () => new Blob(['v']) },
      {
        getDesktopThumbnail,
        checkBlackFrame: (bmp) => bmp === blackWeb || bmp === blackFf,
      },
    );

    const asset = {
      id: 'g',
      hash: 'gx',
      kind: 'video',
      width: 3840,
      height: 2160,
      duration: 0,
      sourcePath: 'E:\\instagram\\GX010529.MP4',
    };
    const promise = service.poster(asset);
    await flush();
    const { id } = made[0].postMessage.mock.calls[0][0];
    made[0].onmessage({ data: { id, partial: { index: 0, bitmap: blackWeb } } });
    made[0].onmessage({ data: { id, ok: true } });

    const result = await promise;
    expect(result).toBe(brightFf);
    expect(ffCalls.length).toBeGreaterThanOrEqual(2);
    expect(ffCalls[0]).toBe(0);
    expect(ffCalls[1]).toBeGreaterThan(0);
    expect(blackWeb.close).toHaveBeenCalledTimes(1);
    expect(blackFf.close).toHaveBeenCalledTimes(1);
    service.dispose();
  });

  it('falls back to FFmpeg when WebCodecs fails on a legacy video asset with hasVideo=false/width=0', async () => {
    const made = stubWorkers();
    const brightFf = { tag: 'prores-thumb', close: vi.fn() };
    const getDesktopThumbnail = vi.fn(async () => makeFakeJpeg());
    vi.stubGlobal('createImageBitmap', vi.fn(async () => brightFf));

    const service = new MediaService(
      { mediaBlob: async () => new Blob(['mov']) },
      { getDesktopThumbnail, checkBlackFrame: () => false },
    );

    const legacyProRes = {
      id: 'p',
      hash: 'prores',
      kind: 'video',
      width: 0,
      height: 0,
      hasVideo: false,
      hasAudio: false,
      duration: 276_033_333,
      sourcePath: 'E:\\instagram\\jirapro1080.mov',
    };
    const promise = service.poster(legacyProRes);
    await flush();
    const { id } = made[0].postMessage.mock.calls[0][0];
    made[0].onmessage({ data: { id, ok: false, error: 'Cannot decode video' } });

    expect(await promise).toBe(brightFf);
    expect(getDesktopThumbnail).toHaveBeenCalledWith(expect.objectContaining({
      sourcePath: legacyProRes.sourcePath,
      timeSec: 1,
      height: 240,
    }));
    service.dispose();
  });

  it('falls back to FFmpeg when mediaBlob fails to read a video with sourcePath', async () => {
    stubWorkers();
    const brightFf = { tag: 'read-fallback', close: vi.fn() };
    const getDesktopThumbnail = vi.fn(async () => makeFakeJpeg());
    vi.stubGlobal('createImageBitmap', vi.fn(async () => brightFf));

    const service = new MediaService(
      { mediaBlob: async () => { throw new Error('Read timeout'); } },
      { getDesktopThumbnail, checkBlackFrame: () => false },
    );

    const asset = {
      id: 'r',
      hash: 'readfail',
      kind: 'video',
      width: 1920,
      height: 1080,
      duration: 10_000_000,
      sourcePath: 'E:\\instagram\\GX010529.MP4',
    };
    expect(await service.poster(asset)).toBe(brightFf);
    expect(getDesktopThumbnail).toHaveBeenCalledTimes(1);
    service.dispose();
  });

  it('fills filmstrip thumbnails via FFmpeg when WebCodecs silently skips frames or fails', async () => {
    vi.useFakeTimers();
    const made = stubWorkers();
    const goodWeb = { tag: 'web-0', close: vi.fn() };
    const ffBmp1 = { tag: 'ff-1', close: vi.fn() };
    const getDesktopThumbnail = vi.fn(async () => makeFakeJpeg());
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ffBmp1));

    const service = new MediaService(
      { mediaBlob: async () => new Blob(['v']) },
      { getDesktopThumbnail, checkBlackFrame: () => false },
    );

    const asset = {
      id: 's',
      hash: 'strip',
      kind: 'video',
      width: 3840,
      height: 2160,
      duration: 10_000_000,
      sourcePath: 'E:\\instagram\\GX010529.MP4',
    };
    service.thumb(asset, 0, 1);
    service.thumb(asset, 2, 1);
    await vi.advanceTimersByTimeAsync(16);
    await flush();

    // WebCodecs only delivers index 0 and silently skips index 1.
    const { id } = made[0].postMessage.mock.calls[0][0];
    made[0].onmessage({ data: { id, partial: { index: 0, bitmap: goodWeb } } });
    made[0].onmessage({ data: { id, ok: true } });
    await flush();

    expect(getDesktopThumbnail).toHaveBeenCalledWith(expect.objectContaining({
      sourcePath: asset.sourcePath,
      timeSec: 2,
      height: 96,
    }));
    expect(service.thumb(asset, 0, 1)).toBe(goodWeb);
    expect(service.thumb(asset, 2, 1)).toBe(ffBmp1);
    service.dispose();
  });
});

describe('thumbnail-ipc.cjs encodes 10-bit HEVC/ProRes pixfmts to valid yuvj420p JPEGs', () => {
  it('buildFfmpegThumbArgs maps primary video stream and forces yuvj420p pix_fmt', () => {
    const args = buildFfmpegThumbArgs('E:\\media\\clip.mov', { timeSec: 1.5, width: 320, height: 180 });
    expect(args).toContain('-map');
    expect(args[args.indexOf('-map') + 1]).toBe('0:v:0');
    expect(args).toContain('-pix_fmt');
    expect(args[args.indexOf('-pix_fmt') + 1]).toBe('yuvj420p');
    expect(args).toContain('scale=320:180:force_original_aspect_ratio=decrease');
  });

  it('produces valid non-empty JPEGs from synthetic yuv420p10le and yuv422p10le videos via real ffmpeg', async () => {
    const ffmpegBin = resolveFfmpegPath({ isPackaged: false });
    if (!ffmpegBin || !fs.existsSync(ffmpegBin)) return;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sibcut-thumb-10bit-'));
    const cacheDir = path.join(tmpDir, 'cache');
    try {
      const files = [
        { name: 'hevc10.mp4', args: ['-f', 'lavfi', '-i', 'testsrc=duration=1:size=320x180:rate=15', '-c:v', 'libx264', '-pix_fmt', 'yuv420p10le'] },
        { name: 'prores10.mov', args: ['-f', 'lavfi', '-i', 'testsrc=duration=1:size=320x180:rate=15', '-c:v', 'prores_ks', '-profile:v', '2', '-pix_fmt', 'yuv422p10le'] },
      ];
      const handlers = createThumbnailHandlers({
        cacheDir,
        isPathAllowed: () => true,
        resolveFfmpegPath: () => ffmpegBin,
      });

      for (const f of files) {
        const outPath = path.join(tmpDir, f.name);
        execFileSync(ffmpegBin, ['-hide_banner', '-loglevel', 'error', '-y', ...f.args, outPath], { windowsHide: true });
        const jpg = await handlers.ffmpegThumb({}, { sourcePath: outPath, timeSec: 0.5, width: 320, height: 180 });
        expect(jpg).not.toBeNull();
        expect(jpg.byteLength).toBeGreaterThan(500);
        expect(isValidJpeg(Buffer.from(jpg))).toBe(true);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
