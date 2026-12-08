import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  selectVideoEncoder,
  buildFfmpegArgs,
  probeEncoders,
  createExportManager,
  isHardwareEncoder,
} = require('../electron/ffmpeg-export.cjs');

describe('selectVideoEncoder', () => {
  it('prefers hardware encoders in NVENC > AMF > QSV > software order for avc', () => {
    expect(selectVideoEncoder('avc', ['libx264', 'h264_qsv', 'h264_amf', 'h264_nvenc'])).toEqual({
      encoder: 'h264_nvenc',
      hardware: true,
    });
    expect(selectVideoEncoder('avc', ['libx264', 'h264_qsv', 'h264_amf'])).toEqual({
      encoder: 'h264_amf',
      hardware: true,
    });
    expect(selectVideoEncoder('avc', ['libx264', 'h264_qsv'])).toEqual({
      encoder: 'h264_qsv',
      hardware: true,
    });
  });

  it('falls back to software encoders when no hardware encoders are available', () => {
    expect(selectVideoEncoder('avc', ['libx264'])).toEqual({ encoder: 'libx264', hardware: false });
    expect(selectVideoEncoder('hevc', ['libx265'])).toEqual({ encoder: 'libx265', hardware: false });
    expect(selectVideoEncoder('vp9', ['libvpx-vp9'])).toEqual({ encoder: 'libvpx-vp9', hardware: false });
    expect(selectVideoEncoder('av1', ['libaom-av1'])).toEqual({ encoder: 'libaom-av1', hardware: false });
  });

  it('prefers hevc_nvenc for hevc when available', () => {
    expect(selectVideoEncoder('hevc', ['libx265', 'hevc_nvenc'])).toEqual({
      encoder: 'hevc_nvenc',
      hardware: true,
    });
    expect(isHardwareEncoder('hevc_nvenc')).toBe(true);
    expect(isHardwareEncoder('libx264')).toBe(false);
  });
});

describe('probeEncoders', () => {
  it('verifies hardware encoders with a 1-frame test encode and drops failing ones', async () => {
    const execMock = vi.fn(async (_bin, args) => {
      if (args.includes('-encoders')) {
        return {
          ok: true,
          stdout: ' V..... h264_nvenc\n V..... hevc_nvenc\n V..... h264_amf\n V..... h264_qsv\n V..... libx264\n A..... aac\n A..... libopus\n',
          stderr: '',
        };
      }
      const encIdx = args.indexOf('-c:v');
      const enc = encIdx >= 0 ? args[encIdx + 1] : '';
      // Simulate only h264_qsv working on this machine.
      return { ok: enc === 'h264_qsv', stdout: '', stderr: enc === 'h264_qsv' ? '' : 'No device' };
    });

    const caps = await probeEncoders('ffmpeg.exe', execMock);
    expect(caps.available).toBe(true);
    expect(caps.hardware).toEqual(['h264_qsv']);
    expect(caps.software).toEqual(['libx264']);
    expect(caps.codecs).toEqual(['avc']);
    expect(caps.audio).toEqual(['aac', 'opus']);
    expect(caps.audioFormats).toEqual(['wav', 'm4a', 'ogg']);
  });

  it('returns available: false when ffmpeg fails to list encoders', async () => {
    const caps = await probeEncoders('missing-ffmpeg.exe', async () => ({ ok: false, stdout: '', stderr: 'not found' }));
    expect(caps.available).toBe(false);
    expect(caps.encoders).toEqual([]);
  });
});

describe('buildFfmpegArgs', () => {
  it('builds MP4 video+audio args with vflip, hardware encoder, and faststart', () => {
    const args = buildFfmpegArgs({
      kind: 'video',
      outputPath: 'C:\\out\\video.mp4',
      width: 1920,
      height: 1080,
      fps: 30,
      codec: 'avc',
      format: 'mp4',
      bitrate: 10_000_000,
      hasAudio: true,
      audioInput: '\\\\.\\pipe\\sibcut-audio-1',
      availableEncoders: ['h264_nvenc', 'libx264'],
      title: 'My Project',
    });

    expect(args).toContain('rawvideo');
    expect(args).toContain('1920x1080');
    expect(args).toContain('pipe:0');
    expect(args).toContain('\\\\.\\pipe\\sibcut-audio-1');
    expect(args).toContain('vflip,format=yuv420p');
    expect(args).toContain('h264_nvenc');
    expect(args).toContain('aac');
    expect(args).toContain('+faststart');
    expect(args[args.length - 1]).toBe('C:\\out\\video.mp4');
  });

  it('builds video-only WebM args with -an and libopus/libvpx-vp9', () => {
    const args = buildFfmpegArgs({
      kind: 'video',
      outputPath: 'C:\\out\\video.webm',
      width: 1280,
      height: 720,
      fps: 60,
      codec: 'vp9',
      format: 'webm',
      bitrate: 5_000_000,
      flipY: false,
      hasAudio: false,
      availableEncoders: ['libvpx-vp9'],
    });

    expect(args).toContain('libvpx-vp9');
    expect(args).toContain('-an');
    expect(args).not.toContain('+faststart');
    expect(args).not.toContain('vflip,format=yuv420p');
    expect(args).toContain('yuv420p');
  });

  it('builds audio-only args for wav, m4a, ogg, and flac', () => {
    expect(buildFfmpegArgs({ kind: 'audio', outputPath: 'a.wav', audioFormat: 'wav' })).toContain('pcm_s16le');
    expect(buildFfmpegArgs({ kind: 'audio', outputPath: 'a.m4a', audioFormat: 'm4a' })).toContain('aac');
    expect(buildFfmpegArgs({ kind: 'audio', outputPath: 'a.ogg', audioFormat: 'ogg' })).toContain('libopus');
    expect(buildFfmpegArgs({ kind: 'audio', outputPath: 'a.flac', audioFormat: 'flac' })).toContain('flac');
    expect(() => buildFfmpegArgs({ kind: 'audio', outputPath: 'a.xyz', audioFormat: 'xyz' })).toThrow();
    expect(() => buildFfmpegArgs({ kind: 'video' })).toThrow();
  });
});

describe('createExportManager pipe lifecycle & cancellation', () => {
  function makeMockSpawn({ exitCode = 0, stderrText = '' } = {}) {
    let lastChild = null;
    const spawnFn = vi.fn(() => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = vi.fn(() => {
        child.emit('exit', null, 'SIGKILL');
      });
      child.stdin.on('finish', () => {
        if (stderrText) child.stderr.emit('data', Buffer.from(stderrText));
        queueMicrotask(() => child.emit('exit', exitCode, null));
      });
      lastChild = child;
      return child;
    });
    return { spawnFn, getLastChild: () => lastChild };
  }

  const okExec = async (_bin, args) => {
    if (args.includes('-encoders')) return { ok: true, stdout: ' V..... libx264\n A..... aac\n', stderr: '' };
    return { ok: false, stdout: '', stderr: '' };
  };

  it('streams video frames, updates taskbar progress, and clears progress on finish', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sibcut-ff-test-'));
    const outPath = path.join(tmpDir, 'out.mp4');
    const { spawnFn, getLastChild } = makeMockSpawn({ exitCode: 0 });
    const win = { isDestroyed: () => false, setProgressBar: vi.fn() };
    const manager = createExportManager({ spawnFn, execFn: okExec });

    const { sessionId, encoder, hardware } = await manager.startSession(win, {
      kind: 'video',
      outputPath: outPath,
      width: 64,
      height: 64,
      fps: 30,
      hasAudio: false,
    });

    expect(encoder).toBe('libx264');
    expect(hardware).toBe(false);
    expect(win.setProgressBar).toHaveBeenCalledWith(0);

    const received = [];
    getLastChild().stdin.on('data', (d) => received.push(d));

    await manager.writeVideo(sessionId, new Uint8Array(64 * 64 * 4), 0.5);
    expect(win.setProgressBar).toHaveBeenCalledWith(0.5);

    fs.writeFileSync(outPath, Buffer.from('fake-mp4-bytes'));
    const result = await manager.finishSession(sessionId);

    expect(Buffer.concat(received).length).toBe(64 * 64 * 4);
    expect(result).toEqual({ outputPath: outPath, size: 14 });
    expect(win.setProgressBar).toHaveBeenLastCalledWith(-1);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('cancels active session, kills process, removes partial output, and clears taskbar progress', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sibcut-ff-cancel-'));
    const outPath = path.join(tmpDir, 'partial.mp4');
    fs.writeFileSync(outPath, Buffer.from('partial'));

    const { spawnFn, getLastChild } = makeMockSpawn({ exitCode: 0 });
    const win = { isDestroyed: () => false, setProgressBar: vi.fn() };
    const manager = createExportManager({ spawnFn, execFn: okExec });

    const { sessionId } = await manager.startSession(win, {
      kind: 'video',
      outputPath: outPath,
      width: 64,
      height: 64,
      fps: 30,
      hasAudio: false,
    });

    await manager.cancelSession(sessionId);

    expect(getLastChild().kill).toHaveBeenCalledWith('SIGKILL');
    expect(fs.existsSync(outPath)).toBe(false);
    expect(win.setProgressBar).toHaveBeenLastCalledWith(-1);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('clears taskbar progress and removes partial file when ffmpeg exits non-zero', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sibcut-ff-err-'));
    const outPath = path.join(tmpDir, 'broken.mp4');
    fs.writeFileSync(outPath, Buffer.from('broken'));

    const { spawnFn } = makeMockSpawn({ exitCode: 1, stderrText: 'encoder failed' });
    const win = { isDestroyed: () => false, setProgressBar: vi.fn() };
    const manager = createExportManager({ spawnFn, execFn: okExec });

    const { sessionId } = await manager.startSession(win, {
      kind: 'video',
      outputPath: outPath,
      width: 64,
      height: 64,
      fps: 30,
      hasAudio: false,
    });

    await expect(manager.finishSession(sessionId)).rejects.toThrow(/encoder failed/);
    expect(fs.existsSync(outPath)).toBe(false);
    expect(win.setProgressBar).toHaveBeenLastCalledWith(-1);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
