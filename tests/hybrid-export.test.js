import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  exportProject: vi.fn(),
  detectCapabilities: vi.fn(),
  exportWithFfmpeg: vi.fn(),
  detectFfmpegCapabilities: vi.fn(),
}));

vi.mock('../src/engine/exporter.js', () => ({
  exportProject: mocks.exportProject,
  detectCapabilities: mocks.detectCapabilities,
}));

vi.mock('../src/engine/ffmpeg-exporter.js', () => ({
  exportWithFfmpeg: mocks.exportWithFfmpeg,
  detectFfmpegCapabilities: mocks.detectFfmpegCapabilities,
}));

import { exportHybrid, routeExportBackend } from '../src/engine/hybrid-exporter.js';

describe('routeExportBackend', () => {
  const fullCaps = {
    webcodecs: true,
    ffmpeg: { available: true, hardware: ['h264_nvenc', 'hevc_nvenc'] },
  };

  it('routes Auto standard 8-bit MP4/MOV/WebM bitrate exports to webcodecs', () => {
    expect(routeExportBackend({ format: 'mp4', codec: 'avc', qualityMode: 'bitrate', bitDepth: 8, encoderBackend: 'auto' }, fullCaps)).toBe('webcodecs');
    expect(routeExportBackend({ format: 'mov', codec: 'hevc', bitrate: 'balanced' }, fullCaps)).toBe('webcodecs');
    expect(routeExportBackend({ format: 'webm', codec: 'vp9' }, fullCaps)).toBe('webcodecs');
  });

  it('routes Auto CRF, Lossless, 10-bit, ProRes, and MKV exports to ffmpeg_hw when hardware is available', () => {
    expect(routeExportBackend({ format: 'mp4', codec: 'avc', qualityMode: 'crf' }, fullCaps)).toBe('ffmpeg_hw');
    expect(routeExportBackend({ format: 'mp4', codec: 'avc', qualityMode: 'lossless' }, fullCaps)).toBe('ffmpeg_hw');
    expect(routeExportBackend({ format: 'mp4', codec: 'hevc', bitDepth: 10 }, fullCaps)).toBe('ffmpeg_hw');
    expect(routeExportBackend({ format: 'mov', codec: 'prores' }, fullCaps)).toBe('ffmpeg_hw');
    expect(routeExportBackend({ format: 'mov', codec: 'prores_hq' }, fullCaps)).toBe('ffmpeg_hw');
    expect(routeExportBackend({ format: 'mkv', codec: 'avc' }, fullCaps)).toBe('ffmpeg_hw');
  });

  it('routes Auto FFmpeg-only exports to ffmpeg_sw when no hardware encoders are available', () => {
    const swOnlyCaps = { webcodecs: true, ffmpeg: { available: true, hardware: [] } };
    expect(routeExportBackend({ format: 'mp4', codec: 'avc', qualityMode: 'crf' }, swOnlyCaps)).toBe('ffmpeg_sw');
    expect(routeExportBackend({ format: 'mkv', codec: 'hevc' }, swOnlyCaps)).toBe('ffmpeg_sw');
  });

  it('respects explicit encoderBackend overrides', () => {
    expect(routeExportBackend({ format: 'mp4', codec: 'avc', encoderBackend: 'ffmpeg_hw' }, fullCaps)).toBe('ffmpeg_hw');
    expect(routeExportBackend({ format: 'mp4', codec: 'avc', encoderBackend: 'ffmpeg_sw' }, fullCaps)).toBe('ffmpeg_sw');
    expect(routeExportBackend({ format: 'mp4', codec: 'avc', encoderBackend: 'webcodecs' }, fullCaps)).toBe('webcodecs');
  });

  it('falls back to ffmpeg when webcodecs is unavailable', () => {
    const noWcCaps = { webcodecs: false, ffmpeg: { available: true, hardware: ['h264_nvenc'] } };
    expect(routeExportBackend({ format: 'mp4', codec: 'avc' }, noWcCaps)).toBe('ffmpeg_hw');
  });
});

function createFakePlayer(initiallyPlaying = true) {
  const player = {
    playing: initiallyPlaying,
    pauseCalls: 0,
    pause() {
      this.pauseCalls++;
      this.playing = false;
    },
  };
  return player;
}

describe('exportHybrid', () => {
  beforeEach(() => {
    mocks.exportProject.mockReset();
    mocks.detectCapabilities.mockReset().mockResolvedValue({ video: ['avc', 'hevc'], audio: ['aac'] });
    mocks.exportWithFfmpeg.mockReset();
    mocks.detectFfmpegCapabilities.mockReset().mockResolvedValue({
      video: ['avc', 'hevc', 'prores'],
      audio: ['aac'],
      hardware: ['h264_nvenc', 'hevc_nvenc'],
    });
  });

  it('pauses active player, routes Auto standard export to WebCodecs with outputPath, and reports backend & encoder', async () => {
    const player = createFakePlayer(true);
    mocks.exportProject.mockResolvedValue({
      kind: 'video',
      blob: null,
      filePath: 'C:/exports/out.mp4',
      outputPath: 'C:/exports/out.mp4',
      size: 123456,
      codec: 'avc',
      hardware: true,
    });

    const res = await exportHybrid({}, {}, { format: 'mp4', codec: 'avc' }, {
      kind: 'video',
      outputPath: 'C:/exports/out.mp4',
      player,
    });

    expect(player.pauseCalls).toBe(1);
    expect(player.playing).toBe(false);
    expect(mocks.exportProject).toHaveBeenCalledTimes(1);
    expect(mocks.exportProject.mock.calls[0][3]).toMatchObject({
      kind: 'video',
      outputPath: 'C:/exports/out.mp4',
    });
    expect(mocks.exportWithFfmpeg).not.toHaveBeenCalled();
    expect(res.backend).toBe('webcodecs');
    expect(res.encoder).toBeTruthy();
    expect(res.filePath).toBe('C:/exports/out.mp4');
    expect(res.size).toBe(123456);
  });

  it('routes CRF/10-bit/ProRes/MKV to FFmpeg and leaves player idle even if export fails', async () => {
    const player = createFakePlayer(true);
    mocks.exportWithFfmpeg.mockRejectedValue(new Error('Disk is full'));

    await expect(
      exportHybrid({}, {}, { format: 'mkv', codec: 'hevc', qualityMode: 'crf' }, {
        kind: 'video',
        outputPath: 'C:/exports/out.mkv',
        player,
      }),
    ).rejects.toThrow('Disk is full');

    expect(player.pauseCalls).toBe(1);
    expect(player.playing).toBe(false);
    expect(mocks.exportWithFfmpeg).toHaveBeenCalledTimes(1);
    expect(mocks.exportProject).not.toHaveBeenCalled();
  });

  it('falls back WebCodecs -> FFmpeg Hardware -> FFmpeg Software on encoder init failure and invokes onFallback', async () => {
    const onFallback = vi.fn();
    mocks.exportProject.mockRejectedValue(new Error('This browser cannot encode H.264 at 3840x2160 (not supported).'));
    mocks.exportWithFfmpeg
      .mockRejectedValueOnce(new Error('NVENC encoder initialization failed'))
      .mockResolvedValueOnce({
        kind: 'video',
        outputPath: 'C:/exports/out.mp4',
        codec: 'avc',
        encoder: 'libx264',
        hardware: false,
      });

    const res = await exportHybrid({}, {}, { format: 'mp4', codec: 'avc', encoderBackend: 'auto' }, {
      kind: 'video',
      outputPath: 'C:/exports/out.mp4',
      onFallback,
    });

    expect(mocks.exportProject).toHaveBeenCalledTimes(1);
    expect(mocks.exportWithFfmpeg).toHaveBeenCalledTimes(2);
    expect(mocks.exportWithFfmpeg.mock.calls[0][2].encoderBackend).toBe('ffmpeg_hw');
    expect(mocks.exportWithFfmpeg.mock.calls[1][2].encoderBackend).toBe('ffmpeg_sw');
    expect(onFallback).toHaveBeenCalledTimes(2);
    expect(onFallback).toHaveBeenNthCalledWith(1, expect.objectContaining({ from: 'webcodecs', to: 'ffmpeg_hw' }));
    expect(onFallback).toHaveBeenNthCalledWith(2, expect.objectContaining({ from: 'ffmpeg_hw', to: 'ffmpeg_sw' }));
    expect(res.backend).toBe('ffmpeg_sw');
    expect(res.encoder).toBe('libx264');
  });

  it('does NOT fall back on user AbortError', async () => {
    const onFallback = vi.fn();
    const controller = new AbortController();
    mocks.exportProject.mockImplementation(async () => {
      controller.abort();
      throw new DOMException('Export canceled', 'AbortError');
    });

    await expect(
      exportHybrid({}, {}, { format: 'mp4', codec: 'avc' }, {
        kind: 'video',
        outputPath: 'C:/exports/out.mp4',
        signal: controller.signal,
        onFallback,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(mocks.exportProject).toHaveBeenCalledTimes(1);
    expect(mocks.exportWithFfmpeg).not.toHaveBeenCalled();
    expect(onFallback).not.toHaveBeenCalled();
  });

  it('does NOT fall back on non-encoder project/IO errors (e.g. empty timeline, offline audio)', async () => {
    const onFallback = vi.fn();
    mocks.exportProject.mockRejectedValue(new Error('The timeline is empty. Add some media before exporting.'));

    await expect(
      exportHybrid({}, {}, { format: 'mp4', codec: 'avc' }, {
        kind: 'video',
        outputPath: 'C:/exports/out.mp4',
        onFallback,
      }),
    ).rejects.toThrow('The timeline is empty');

    expect(mocks.exportWithFfmpeg).not.toHaveBeenCalled();
    expect(onFallback).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'EACCES message', err: new Error('EACCES: permission denied, open out.mp4') },
    { label: 'ENOENT message', err: new Error('ENOENT: no such file or directory') },
    { label: 'EPERM message', err: new Error('EPERM: operation not permitted') },
    { label: 'EROFS message', err: new Error('EROFS: read-only file system') },
    { label: 'ENOSPC message', err: new Error('ENOSPC: no space left on device') },
    { label: 'read-only message', err: new Error('Cannot write to read-only directory') },
    { label: 'permission denied message', err: new Error('Permission denied writing output') },
    { label: 'EACCES code only', err: Object.assign(new Error('open failed'), { code: 'EACCES' }) },
    { label: 'ENOENT code only', err: Object.assign(new Error('missing parent'), { code: 'ENOENT' }) },
  ])('does NOT fall back on $label', async ({ err }) => {
    const onFallback = vi.fn();
    mocks.exportProject.mockRejectedValue(err);

    await expect(
      exportHybrid({}, {}, { format: 'mp4', codec: 'avc', encoderBackend: 'auto' }, {
        kind: 'video',
        outputPath: 'C:/exports/out.mp4',
        onFallback,
      }),
    ).rejects.toThrow(err.message);

    expect(mocks.exportWithFfmpeg).not.toHaveBeenCalled();
    expect(onFallback).not.toHaveBeenCalled();
  });

  it('falls back ffmpeg_hw -> ffmpeg_sw when Auto routes pro/CRF export to ffmpeg_hw and init fails', async () => {
    const onFallback = vi.fn();
    mocks.exportWithFfmpeg
      .mockRejectedValueOnce(new Error('hevc_nvenc failed to initialize'))
      .mockResolvedValueOnce({
        kind: 'video',
        outputPath: 'C:/exports/out.mp4',
        codec: 'hevc',
        encoder: 'libx265',
        hardware: false,
      });

    const res = await exportHybrid({}, {}, { format: 'mp4', codec: 'hevc', bitDepth: 10 }, {
      kind: 'video',
      outputPath: 'C:/exports/out.mp4',
      onFallback,
    });

    expect(mocks.exportWithFfmpeg).toHaveBeenCalledTimes(2);
    expect(mocks.exportWithFfmpeg.mock.calls[0][2].encoderBackend).toBe('ffmpeg_hw');
    expect(mocks.exportWithFfmpeg.mock.calls[1][2].encoderBackend).toBe('ffmpeg_sw');
    expect(onFallback).toHaveBeenCalledWith(expect.objectContaining({ from: 'ffmpeg_hw', to: 'ffmpeg_sw' }));
    expect(res.backend).toBe('ffmpeg_sw');
    expect(res.encoder).toBe('libx265');
  });

  it('aborts immediately on pre-aborted AbortSignal without starting any engine, and pauses player', async () => {
    const controller = new AbortController();
    controller.abort();
    const player = createFakePlayer(true);

    await expect(
      exportHybrid({}, {}, { format: 'mp4', codec: 'avc' }, {
        kind: 'video',
        outputPath: 'C:/exports/out.mp4',
        player,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(player.playing).toBe(false);
    expect(mocks.exportProject).not.toHaveBeenCalled();
    expect(mocks.exportWithFfmpeg).not.toHaveBeenCalled();
  });

  it('propagates AbortSignal to active FFmpeg engine and releases result if aborted at completion', async () => {
    const controller = new AbortController();
    const release = vi.fn().mockResolvedValue(undefined);
    mocks.exportWithFfmpeg.mockImplementation(async (_proj, _lib, _s, { signal }) => {
      expect(signal).toBe(controller.signal);
      controller.abort();
      return { kind: 'video', outputPath: 'C:/exports/out.mkv', encoder: 'libx264', release };
    });

    await expect(
      exportHybrid({}, {}, { format: 'mkv', codec: 'avc' }, {
        kind: 'video',
        outputPath: 'C:/exports/out.mkv',
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(release).toHaveBeenCalledTimes(1);
  });
});
