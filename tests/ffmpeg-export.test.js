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
  it('builds MP4 video+audio args with temp WAV file input, vflip, hardware encoder, and faststart', () => {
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
      audioInput: 'C:\\tmp\\sibcut-audio-1.wav',
      availableEncoders: ['h264_nvenc', 'libx264'],
      title: 'My Project',
    });

    expect(args).toContain('rawvideo');
    expect(args).toContain('1920x1080');
    expect(args).toContain('pipe:0');
    expect(args).toContain('C:\\tmp\\sibcut-audio-1.wav');
    expect(args).not.toContain('s16le');
    expect(args.join(' ')).not.toContain('\\\\.\\pipe\\');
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

  it('pre-mixes audio into a temp WAV file before spawning single-pipe ffmpeg, then deletes temp WAV on finish', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sibcut-ff-wav-'));
    const outPath = path.join(tmpDir, 'av.mp4');
    let capturedArgs = null;
    let wavBytesAtSpawn = null;

    const spawnFn = vi.fn((_bin, args) => {
      capturedArgs = args;
      const wavArgIdx = args.lastIndexOf('-i');
      const wavPath = args[wavArgIdx + 1];
      wavBytesAtSpawn = fs.readFileSync(wavPath);

      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = vi.fn();
      child.stdin.on('finish', () => {
        queueMicrotask(() => child.emit('exit', 0, null));
      });
      return child;
    });

    const win = { isDestroyed: () => false, setProgressBar: vi.fn() };
    const manager = createExportManager({ spawnFn, execFn: okExec });

    const { sessionId } = await manager.startSession(win, {
      kind: 'video',
      outputPath: outPath,
      width: 32,
      height: 32,
      fps: 30,
      hasAudio: true,
      sampleRate: 48000,
      channels: 2,
    });

    expect(spawnFn).not.toHaveBeenCalled();

    const pcmChunk1 = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const pcmChunk2 = new Uint8Array([9, 10, 11, 12]);
    await manager.writeAudio(sessionId, pcmChunk1, 0.25);
    await manager.writeAudio(sessionId, pcmChunk2, 0.5);
    expect(spawnFn).not.toHaveBeenCalled();

    await manager.writeVideo(sessionId, new Uint8Array(32 * 32 * 4), 1);
    expect(spawnFn).toHaveBeenCalledTimes(1);

    const wavArgIdx = capturedArgs.lastIndexOf('-i');
    const wavPath = capturedArgs[wavArgIdx + 1];
    expect(wavPath).toMatch(/\.wav$/);
    expect(capturedArgs.join(' ')).not.toContain('\\\\.\\pipe\\');

    // Verify 44-byte RIFF/WAVE header + 12 bytes of PCM data
    expect(wavBytesAtSpawn.length).toBe(44 + 12);
    expect(wavBytesAtSpawn.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(wavBytesAtSpawn.readUInt32LE(4)).toBe(36 + 12);
    expect(wavBytesAtSpawn.subarray(8, 16).toString('ascii')).toBe('WAVEfmt ');
    expect(wavBytesAtSpawn.readUInt16LE(22)).toBe(2); // channels
    expect(wavBytesAtSpawn.readUInt32LE(24)).toBe(48000); // sampleRate
    expect(wavBytesAtSpawn.subarray(36, 40).toString('ascii')).toBe('data');
    expect(wavBytesAtSpawn.readUInt32LE(40)).toBe(12);
    expect([...wavBytesAtSpawn.subarray(44)]).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);

    fs.writeFileSync(outPath, Buffer.from('mp4-ok'));
    const res = await manager.finishSession(sessionId);
    expect(res).toEqual({ outputPath: outPath, size: 6 });
    expect(fs.existsSync(wavPath)).toBe(false);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('deletes temp WAV and partial output when canceled during audio pre-mix before spawn', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sibcut-ff-wav-cancel-'));
    const outPath = path.join(tmpDir, 'canceled.mp4');
    fs.writeFileSync(outPath, Buffer.from('partial'));

    const { spawnFn } = makeMockSpawn({ exitCode: 0 });
    const win = { isDestroyed: () => false, setProgressBar: vi.fn() };
    const manager = createExportManager({ spawnFn, execFn: okExec });

    const { sessionId } = await manager.startSession(win, {
      kind: 'video',
      outputPath: outPath,
      width: 32,
      height: 32,
      fps: 30,
      hasAudio: true,
    });

    await manager.writeAudio(sessionId, new Uint8Array([1, 2, 3, 4]));
    const wavFilesBefore = fs.readdirSync(os.tmpdir()).filter((f) => f.includes(sessionId) && f.endsWith('.wav'));
    expect(wavFilesBefore.length).toBe(1);

    await manager.cancelSession(sessionId);

    expect(spawnFn).not.toHaveBeenCalled();
    expect(fs.existsSync(outPath)).toBe(false);
    expect(fs.existsSync(path.join(os.tmpdir(), wavFilesBefore[0]))).toBe(false);
    expect(win.setProgressBar).toHaveBeenLastCalledWith(-1);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('deletes temp WAV and partial output when ffmpeg exits non-zero with audio', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sibcut-ff-wav-err-'));
    const outPath = path.join(tmpDir, 'broken-av.mp4');
    fs.writeFileSync(outPath, Buffer.from('broken'));

    let wavPath = null;
    const spawnFn = vi.fn((_bin, args) => {
      wavPath = args[args.lastIndexOf('-i') + 1];
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = vi.fn();
      child.stdin.on('finish', () => {
        child.stderr.emit('data', Buffer.from('mux failed'));
        queueMicrotask(() => child.emit('exit', 1, null));
      });
      return child;
    });

    const win = { isDestroyed: () => false, setProgressBar: vi.fn() };
    const manager = createExportManager({ spawnFn, execFn: okExec });

    const { sessionId } = await manager.startSession(win, {
      kind: 'video',
      outputPath: outPath,
      width: 32,
      height: 32,
      fps: 30,
      hasAudio: true,
    });

    await manager.writeAudio(sessionId, new Uint8Array([1, 2, 3, 4]));
    await manager.writeVideo(sessionId, new Uint8Array(32 * 32 * 4));
    expect(fs.existsSync(wavPath)).toBe(true);

    await expect(manager.finishSession(sessionId)).rejects.toThrow(/mux failed/);
    expect(fs.existsSync(wavPath)).toBe(false);
    expect(fs.existsSync(outPath)).toBe(false);
    expect(win.setProgressBar).toHaveBeenLastCalledWith(-1);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('waits for stdin drain backpressure when writing video frames', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sibcut-ff-bp-'));
    const outPath = path.join(tmpDir, 'bp.mp4');
    let childStdin = null;
    const spawnFn = vi.fn(() => {
      const child = new EventEmitter();
      childStdin = new EventEmitter();
      childStdin.destroyed = false;
      childStdin.writableEnded = false;
      childStdin.write = vi.fn(() => false);
      childStdin.end = vi.fn((cb) => {
        childStdin.writableEnded = true;
        cb?.();
        queueMicrotask(() => child.emit('exit', 0, null));
      });
      child.stdin = childStdin;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = vi.fn();
      return child;
    });

    const win = { isDestroyed: () => false, setProgressBar: vi.fn() };
    const manager = createExportManager({ spawnFn, execFn: okExec });
    const { sessionId } = await manager.startSession(win, {
      kind: 'video',
      outputPath: outPath,
      width: 16,
      height: 16,
      fps: 30,
      hasAudio: false,
    });

    let resolved = false;
    const writePromise = manager.writeVideo(sessionId, new Uint8Array(16 * 16 * 4), 0.5).then(() => {
      resolved = true;
    });

    await Promise.resolve();
    expect(resolved).toBe(false);
    childStdin.emit('drain');
    await writePromise;
    expect(resolved).toBe(true);

    fs.writeFileSync(outPath, Buffer.from('ok'));
    await manager.finishSession(sessionId);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});

describe('exportWithFfmpeg renderer pre-mix ordering', () => {
  it('pre-mixes all audio chunks before writing any video frames', async () => {
    vi.resetModules();
    const callOrder = [];
    const bridgeMock = {
      start: vi.fn(async () => {
        callOrder.push('start');
        return { sessionId: 'sess-1', encoder: 'libx264', hardware: false };
      }),
      writeAudio: vi.fn(async () => {
        callOrder.push('writeAudio');
      }),
      writeVideo: vi.fn(async () => {
        callOrder.push('writeVideo');
      }),
      finish: vi.fn(async () => {
        callOrder.push('finish');
        return { outputPath: 'C:\\out\\test.mp4', size: 1234 };
      }),
      cancel: vi.fn(async () => {
        callOrder.push('cancel');
      }),
    };

    vi.doMock('../src/desktop/bridge.js', () => ({
      getFfmpegExportBridge: () => bridgeMock,
    }));
    vi.doMock('../src/engine/scene.js', () => ({
      audibleClips: () => [{ id: 'clip-1' }],
    }));
    vi.doMock('../src/engine/luts.js', () => ({
      ensureLuts: async () => {},
    }));
    vi.doMock('../src/engine/cutout.js', () => ({
      ensureCutout: async () => true,
    }));
    vi.doMock('../src/engine/audio-mix.js', () => ({
      mixChunks: async function* (_proj, _lib, opts) {
        opts?.onProgress?.({ done: 1, total: 2 });
        yield { channels: [new Float32Array(48000), new Float32Array(48000)], frames: 48000 };
        opts?.onProgress?.({ done: 2, total: 2 });
        yield { channels: [new Float32Array(48000), new Float32Array(48000)], frames: 48000 };
      },
      pcm16: (ch) => new Int16Array(ch[0].length * ch.length),
    }));
    vi.doMock('../src/engine/exporter.js', async (importOriginal) => {
      const actual = await importOriginal();
      return {
        ...actual,
        preloadFonts: async () => {},
        thumbnail: async () => null,
        yieldToEventLoop: async () => {},
        FrameRenderer: class {
          constructor() {
            this.canvas = {};
            this.compositor = { gl: { RGBA: 0x1908, UNSIGNED_BYTE: 0x1401, readPixels: () => {} } };
          }
          async render() {}
          async dispose() {}
        },
      };
    });

    const { exportWithFfmpeg } = await import('../src/engine/ffmpeg-exporter.js');
    const phases = [];
    const project = {
      name: 'Test',
      settings: { width: 64, height: 64, fps: 30 },
      tracks: [
        {
          id: 't1',
          type: 'video',
          clips: [{ id: 'c1', start: 0, duration: 100_000 }],
        },
      ],
    };

    const res = await exportWithFfmpeg(project, {}, { fps: 30, resolution: 'source', includeAudio: true }, {
      kind: 'video',
      outputPath: 'C:\\out\\test.mp4',
      onProgress: (p) => phases.push(p.phase),
    });

    expect(res.filePath).toBe('C:\\out\\test.mp4');
    expect(callOrder).toEqual([
      'start',
      'writeAudio',
      'writeAudio',
      'writeVideo',
      'writeVideo',
      'writeVideo',
      'finish',
    ]);
    expect(phases[0]).toBe('audio');
    expect(phases).toContain('video');
    expect(phases[phases.length - 1]).toBe('finalizing');

    vi.doUnmock('../src/desktop/bridge.js');
    vi.doUnmock('../src/engine/scene.js');
    vi.doUnmock('../src/engine/luts.js');
    vi.doUnmock('../src/engine/cutout.js');
    vi.doUnmock('../src/engine/audio-mix.js');
    vi.doUnmock('../src/engine/exporter.js');
  });
});
