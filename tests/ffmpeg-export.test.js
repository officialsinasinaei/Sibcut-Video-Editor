import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  VIDEO_FORMAT_FILTERS,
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

  it('respects encoderBackend (ffmpeg_hw, ffmpeg_sw) and 10-bit encoder capability', () => {
    expect(selectVideoEncoder('avc', ['h264_nvenc', 'libx264'], { encoderBackend: 'ffmpeg_sw' })).toEqual({
      encoder: 'libx264',
      hardware: false,
    });
    expect(selectVideoEncoder('avc', ['h264_nvenc', 'libx264'], { encoderBackend: 'ffmpeg_hw' })).toEqual({
      encoder: 'h264_nvenc',
      hardware: true,
    });
    expect(() => selectVideoEncoder('avc', ['libx264'], { encoderBackend: 'ffmpeg_hw' })).toThrow(/hardware/i);

    expect(selectVideoEncoder('hevc', ['hevc_amf', 'libx265'], {
      bitDepth: 10,
      tenBitEncoders: ['libx265'],
    })).toEqual({
      encoder: 'libx265',
      hardware: false,
    });

    expect(selectVideoEncoder('prores', ['prores_ks'])).toEqual({
      encoder: 'prores_ks',
      hardware: false,
    });
    expect(selectVideoEncoder('prores_hq', ['prores_ks'])).toEqual({
      encoder: 'prores_ks',
      hardware: false,
    });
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

  it('probes 8-bit and 10-bit capability per encoder without false positives', async () => {
    const execMock = vi.fn(async (_bin, args) => {
      if (args.includes('-encoders')) {
        return {
          ok: true,
          stdout: [
            ' V..... h264_qsv',
            ' V..... hevc_nvenc',
            ' V..... libx264',
            ' V..... libx265',
            ' V..... prores_ks',
            ' A..... aac',
          ].join('\n'),
          stderr: '',
        };
      }
      const helpArg = args.find((a) => String(a).startsWith('encoder='));
      if (helpArg) {
        const enc = helpArg.slice('encoder='.length);
        if (enc === 'h264_qsv') return { ok: true, stdout: '    Supported pixel formats: nv12 qsv\n', stderr: '' };
        if (enc === 'hevc_nvenc') return { ok: true, stdout: '    Supported pixel formats: nv12 p010le\n', stderr: '' };
        if (enc === 'libx264') return { ok: true, stdout: '    Supported pixel formats: yuv420p\n', stderr: '' };
        if (enc === 'libx265') return { ok: true, stdout: '    Supported pixel formats: yuv420p yuv420p10le\n', stderr: '' };
        if (enc === 'prores_ks') return { ok: true, stdout: '    Supported pixel formats: yuv422p10le\n', stderr: '' };
      }
      const encIdx = args.indexOf('-c:v');
      const enc = encIdx >= 0 ? args[encIdx + 1] : '';
      const pfIdx = args.indexOf('-pix_fmt');
      const pf = pfIdx >= 0 ? args[pfIdx + 1] : 'yuv420p';
      if (enc === 'h264_qsv' && pf === 'p010le') {
        // Simulate FFmpeg auto-converting p010le -> nv12 and exiting 0 (must NOT be a false positive!)
        return { ok: true, stdout: '', stderr: '' };
      }
      return { ok: true, stdout: '', stderr: '' };
    });

    const caps = await probeEncoders('ffmpeg.exe', execMock);
    expect(caps.tenBitEncoders).toEqual(['hevc_nvenc', 'libx265', 'prores_ks']);
    expect(caps.tenBitEncoders).not.toContain('h264_qsv');
    expect(caps.tenBitEncoders).not.toContain('libx264');
    expect(caps.encoderBitDepths.h264_qsv).toEqual([8]);
    expect(caps.encoderBitDepths.hevc_nvenc).toEqual([8, 10]);
    expect(caps.encoderBitDepths.libx265).toEqual([8, 10]);
    expect(caps.encoderBitDepths.prores_ks).toEqual([10]);
    expect(caps.codecs).toContain('prores');
    expect(caps.codecs).toContain('prores_hq');
    expect(caps.tenBitCodecs).toEqual(['hevc', 'prores', 'prores_hq']);
  });

  it('hits disk cache with 0 extra spawns, invalidates on mtimeMs/size change, and recovers from corrupt/unwritable cache', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sibcut-probe-cache-'));
    const fakeBin = path.join(tmpDir, 'ffmpeg.exe');
    const cacheFile = path.join(tmpDir, 'cache', 'ffmpeg-encoders.json');
    fs.writeFileSync(fakeBin, Buffer.from('binary-v1'));

    const execMock = vi.fn(async (_bin, args) => {
      if (args.includes('-encoders')) {
        return { ok: true, stdout: ' V..... libx264\n A..... aac\n', stderr: '' };
      }
      return { ok: false, stdout: '', stderr: '' };
    });

    // Cold probe writes cache
    const first = await probeEncoders(fakeBin, execMock, { cacheFile });
    const callsAfterCold = execMock.mock.calls.length;
    expect(first.available).toBe(true);
    expect(callsAfterCold).toBeGreaterThan(0);
    expect(fs.existsSync(cacheFile)).toBe(true);

    // Warm probe hits disk cache with 0 extra spawns
    const second = await probeEncoders(fakeBin, execMock, { cacheFile });
    expect(second).toEqual(first);
    expect(execMock).toHaveBeenCalledTimes(callsAfterCold);

    // Changing binary size invalidates cache
    fs.writeFileSync(fakeBin, Buffer.from('binary-v2-larger'));
    await probeEncoders(fakeBin, execMock, { cacheFile });
    expect(execMock.mock.calls.length).toBeGreaterThan(callsAfterCold);

    // Changing only mtimeMs invalidates cache
    const callsBeforeMtime = execMock.mock.calls.length;
    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(fakeBin, future, future);
    await probeEncoders(fakeBin, execMock, { cacheFile });
    expect(execMock.mock.calls.length).toBeGreaterThan(callsBeforeMtime);

    // Corrupt cache warns, re-probes, and rewrites valid cache
    const callsBeforeCorrupt = execMock.mock.calls.length;
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    fs.writeFileSync(cacheFile, '{not-valid-json', 'utf8');
    const recovered = await probeEncoders(fakeBin, execMock, { cacheFile });
    expect(recovered.available).toBe(true);
    expect(execMock.mock.calls.length).toBeGreaterThan(callsBeforeCorrupt);
    expect(warnSpy).toHaveBeenCalled();
    expect(JSON.parse(fs.readFileSync(cacheFile, 'utf8')).caps.available).toBe(true);

    // Unwritable cache path (path points to an existing directory) warns and still returns probed caps
    const callsBeforeUnwritable = execMock.mock.calls.length;
    const dirAsFile = path.join(tmpDir, 'blocked-cache');
    fs.mkdirSync(dirAsFile);
    const fallbackCaps = await probeEncoders(fakeBin, execMock, { cacheFile: dirAsFile });
    expect(fallbackCaps.available).toBe(true);
    expect(execMock.mock.calls.length).toBeGreaterThan(callsBeforeUnwritable);

    warnSpy.mockRestore();
    fs.rmSync(tmpDir, { recursive: true, force: true });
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

  it('builds ProRes 422 and ProRes 422 HQ MOV args with prores_ks, yuv422p10le, and pcm_s24le audio', () => {
    const prores422 = buildFfmpegArgs({
      kind: 'video',
      outputPath: 'C:\\out\\master.mov',
      codec: 'prores',
      format: 'mov',
      hasAudio: true,
      audioInput: 'C:\\tmp\\a.wav',
      availableEncoders: ['prores_ks'],
    });
    expect(prores422).toContain('prores_ks');
    expect(prores422.slice(prores422.indexOf('-profile:v'), prores422.indexOf('-profile:v') + 2)).toEqual(['-profile:v', '2']);
    expect(prores422).toContain('vflip,format=yuv422p10le');
    expect(prores422).toContain('pcm_s24le');
    expect(prores422).not.toContain('-b:v');
    expect(prores422).toContain('+faststart');

    const proresHq = buildFfmpegArgs({
      kind: 'video',
      outputPath: 'C:\\out\\hq.mov',
      codec: 'prores_hq',
      format: 'mov',
      hasAudio: false,
      availableEncoders: ['prores_ks'],
    });
    expect(proresHq).toContain('prores_ks');
    expect(proresHq.slice(proresHq.indexOf('-profile:v'), proresHq.indexOf('-profile:v') + 2)).toEqual(['-profile:v', '3']);
    expect(proresHq).toContain('vflip,format=yuv422p10le');
    expect(proresHq).toContain('-an');
  });

  it('builds 10-bit args using yuv420p10le for software and p010le for hardware', () => {
    const sw10 = buildFfmpegArgs({
      kind: 'video',
      outputPath: 'C:\\out\\10bit.mkv',
      codec: 'hevc',
      format: 'mkv',
      bitDepth: 10,
      availableEncoders: ['libx265'],
    });
    expect(sw10).toContain('vflip,format=yuv420p10le');
    expect(sw10).not.toContain('+faststart');

    const hw10 = buildFfmpegArgs({
      kind: 'video',
      outputPath: 'C:\\out\\10bit-hw.mp4',
      codec: 'hevc',
      format: 'mp4',
      bitDepth: 10,
      availableEncoders: ['hevc_nvenc', 'libx265'],
      tenBitEncoders: ['hevc_nvenc', 'libx265'],
    });
    expect(hw10).toContain('hevc_nvenc');
    expect(hw10).toContain('vflip,format=p010le');

    const fallbackHw8 = buildFfmpegArgs({
      kind: 'video',
      outputPath: 'C:\\out\\fallback-8bit-hw.mp4',
      codec: 'avc',
      format: 'mp4',
      bitDepth: 10,
      availableEncoders: ['h264_nvenc', 'libx264'],
      tenBitEncoders: ['hevc_nvenc', 'libx265'],
    });
    expect(fallbackHw8).toContain('h264_nvenc');
    expect(fallbackHw8).toContain('vflip,format=yuv420p');

    const fallbackSw8 = buildFfmpegArgs({
      kind: 'video',
      outputPath: 'C:\\out\\fallback-8bit-sw.mp4',
      codec: 'avc',
      format: 'mp4',
      bitDepth: 10,
      availableEncoders: ['libx264'],
      tenBitEncoders: [],
    });
    expect(fallbackSw8).toContain('libx264');
    expect(fallbackSw8).toContain('vflip,format=yuv420p');
  });

  it('builds CRF/CQ qualityMode and speedPreset args across software and hardware encoders', () => {
    const swCrf = buildFfmpegArgs({
      kind: 'video',
      outputPath: 'C:\\out\\crf.mp4',
      codec: 'avc',
      format: 'mp4',
      qualityMode: 'crf',
      crf: 18,
      speedPreset: 'max',
      availableEncoders: ['libx264'],
    });
    expect(swCrf.slice(swCrf.indexOf('-crf'), swCrf.indexOf('-crf') + 2)).toEqual(['-crf', '18']);
    expect(swCrf.slice(swCrf.indexOf('-preset'), swCrf.indexOf('-preset') + 2)).toEqual(['-preset', 'slow']);
    expect(swCrf).not.toContain('-b:v');

    const nvencCq = buildFfmpegArgs({
      kind: 'video',
      outputPath: 'C:\\out\\nvenc-cq.mp4',
      codec: 'avc',
      format: 'mp4',
      qualityMode: 'crf',
      crf: 21,
      speedPreset: 'fastest',
      availableEncoders: ['h264_nvenc'],
    });
    expect(nvencCq.slice(nvencCq.indexOf('-cq'), nvencCq.indexOf('-cq') + 2)).toEqual(['-cq', '21']);
    expect(nvencCq.slice(nvencCq.indexOf('-preset'), nvencCq.indexOf('-preset') + 2)).toEqual(['-preset', 'p1']);

    const vp9Crf = buildFfmpegArgs({
      kind: 'video',
      outputPath: 'C:\\out\\vp9.mkv',
      codec: 'vp9',
      format: 'mkv',
      qualityMode: 'crf',
      crf: 24,
      speedPreset: 'max',
      availableEncoders: ['libvpx-vp9'],
    });
    expect(vp9Crf.slice(vp9Crf.indexOf('-crf'), vp9Crf.indexOf('-crf') + 2)).toEqual(['-crf', '24']);
    expect(vp9Crf.slice(vp9Crf.indexOf('-b:v'), vp9Crf.indexOf('-b:v') + 2)).toEqual(['-b:v', '0']);
    expect(vp9Crf.slice(vp9Crf.indexOf('-cpu-used'), vp9Crf.indexOf('-cpu-used') + 2)).toEqual(['-cpu-used', '0']);
  });

  it('builds Lossless (-crf 0 / -qp 0) args in MKV and MP4', () => {
    const mkvLossless = buildFfmpegArgs({
      kind: 'video',
      outputPath: 'C:\\out\\lossless.mkv',
      codec: 'avc',
      format: 'mkv',
      qualityMode: 'lossless',
      hasAudio: true,
      audioInput: 'C:\\tmp\\a.wav',
      availableEncoders: ['libx264'],
    });
    expect(mkvLossless.slice(mkvLossless.indexOf('-crf'), mkvLossless.indexOf('-crf') + 2)).toEqual(['-crf', '0']);
    expect(mkvLossless).toContain('flac');
    expect(mkvLossless).not.toContain('+faststart');

    const mp4NvencLossless = buildFfmpegArgs({
      kind: 'video',
      outputPath: 'C:\\out\\lossless-nv.mp4',
      codec: 'avc',
      format: 'mp4',
      qualityMode: 'lossless',
      availableEncoders: ['h264_nvenc'],
    });
    expect(mp4NvencLossless.slice(mp4NvencLossless.indexOf('-qp'), mp4NvencLossless.indexOf('-qp') + 2)).toEqual(['-qp', '0']);
    expect(mp4NvencLossless).toContain('constqp');
    expect(mp4NvencLossless).toContain('+faststart');
  });

  it('builds palettegen/paletteuse GIF args with width, fps, loop, and flipY', () => {
    expect(VIDEO_FORMAT_FILTERS.gif).toEqual({ name: 'Animated GIF', extensions: ['gif'] });

    const looped = buildFfmpegArgs({
      kind: 'gif',
      outputPath: 'C:\\out\\anim.gif',
      width: 480,
      height: 270,
      fps: 12,
      loop: 0,
      flipY: true,
    });
    expect(looped).toContain('rawvideo');
    expect(looped).toContain('rgba');
    expect(looped).toContain('480x270');
    expect(looped.slice(looped.indexOf('-r'), looped.indexOf('-r') + 2)).toEqual(['-r', '12']);
    expect(looped).toContain('pipe:0');
    const vfIdx = looped.indexOf('-vf');
    expect(vfIdx).toBeGreaterThan(-1);
    expect(looped[vfIdx + 1]).toContain('vflip');
    expect(looped[vfIdx + 1]).toContain('palettegen');
    expect(looped[vfIdx + 1]).toContain('paletteuse');
    expect(looped.slice(looped.indexOf('-loop'), looped.indexOf('-loop') + 2)).toEqual(['-loop', '0']);
    expect(looped).not.toContain('-c:v');
    expect(looped).toContain('-an');
    expect(looped[looped.length - 1]).toBe('C:\\out\\anim.gif');

    const playOnce = buildFfmpegArgs({
      kind: 'gif',
      outputPath: 'C:\\out\\once.gif',
      width: 320,
      height: 180,
      fps: 15,
      loop: false,
      flipY: false,
    });
    const vfOnce = playOnce[playOnce.indexOf('-vf') + 1];
    expect(vfOnce).not.toContain('vflip');
    expect(vfOnce).toContain('palettegen');
    expect(vfOnce).toContain('paletteuse');
    expect(playOnce.slice(playOnce.indexOf('-loop'), playOnce.indexOf('-loop') + 2)).toEqual(['-loop', '-1']);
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

  it('serializes concurrent async writeAudio calls before patching WAV header and spawning', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sibcut-ff-wav-seq-'));
    const outPath = path.join(tmpDir, 'seq.mp4');
    let wavBytesAtSpawn = null;
    let wavPath = null;

    const spawnFn = vi.fn((_bin, args) => {
      wavPath = args[args.lastIndexOf('-i') + 1];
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
      width: 16,
      height: 16,
      fps: 30,
      hasAudio: true,
      sampleRate: 16000,
      channels: 1,
    });

    const w1 = manager.writeAudio(sessionId, new Uint8Array([1, 2, 3, 4]));
    const w2 = manager.writeAudio(sessionId, new Uint8Array([5, 6, 7, 8]));
    const w3 = manager.writeAudio(sessionId, new Uint8Array([9, 10]));
    await Promise.all([w1, w2, w3]);

    await manager.writeVideo(sessionId, new Uint8Array(16 * 16 * 4), 1);
    expect(wavBytesAtSpawn.length).toBe(44 + 10);
    expect(wavBytesAtSpawn.readUInt32LE(4)).toBe(36 + 10);
    expect(wavBytesAtSpawn.readUInt32LE(40)).toBe(10);
    expect(wavBytesAtSpawn.readUInt16LE(22)).toBe(1);
    expect(wavBytesAtSpawn.readUInt32LE(24)).toBe(16000);
    expect([...wavBytesAtSpawn.subarray(44)]).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

    fs.writeFileSync(outPath, Buffer.from('ok'));
    await manager.finishSession(sessionId);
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

  it('starts a gif session without temp WAV or video encoder selection and uses .gif in save dialog', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sibcut-ff-gif-'));
    const outPath = path.join(tmpDir, 'out.gif');
    const { spawnFn } = makeMockSpawn();
    const dialog = { showSaveDialog: vi.fn(async () => ({ canceled: false, filePath: outPath })) };
    const win = { isDestroyed: () => false, setProgressBar: vi.fn() };
    const manager = createExportManager({ spawnFn, execFn: okExec, dialog });

    const dlg = await manager.showSaveDialog(win, { kind: 'gif', defaultName: 'Clip' });
    expect(dlg.filePath).toBe(outPath);
    expect(dialog.showSaveDialog).toHaveBeenCalledWith(win, expect.objectContaining({
      defaultPath: expect.stringMatching(/Clip\.gif$/),
      filters: expect.arrayContaining([expect.objectContaining({ extensions: ['gif'] })]),
    }));

    const started = await manager.startSession(win, {
      kind: 'gif',
      outputPath: outPath,
      width: 320,
      height: 180,
      fps: 12,
      loop: 0,
      encoderBackend: 'ffmpeg_hw',
    });
    expect(started.encoder).toBe('gif');
    expect(started.hardware).toBe(false);
    expect(spawnFn).toHaveBeenCalledTimes(1);

    fs.writeFileSync(outPath, Buffer.from('GIF89a'));
    const res = await manager.finishSession(started.sessionId);
    expect(res.size).toBe(6);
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
    vi.doMock('../src/engine/frame-renderer.js', async (importOriginal) => {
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
    vi.doUnmock('../src/engine/frame-renderer.js');
    vi.doUnmock('../src/engine/exporter.js');
  });

  it('forwards qualityMode, crf, speedPreset, bitDepth, encoderBackend and exposes 10-bit capabilities', async () => {
    vi.resetModules();
    let startedOpts = null;
    const bridgeMock = {
      getCapabilities: vi.fn(async () => ({
        available: true,
        codecs: ['avc', 'hevc', 'prores', 'prores_hq'],
        audio: ['aac'],
        audioFormats: ['wav', 'm4a'],
        hardware: ['hevc_nvenc'],
        encoders: ['hevc_nvenc', 'libx265', 'prores_ks'],
        tenBitEncoders: ['hevc_nvenc', 'libx265', 'prores_ks'],
        tenBitCodecs: ['hevc', 'prores', 'prores_hq'],
        encoderBitDepths: { hevc_nvenc: [8, 10], libx265: [8, 10], prores_ks: [10] },
      })),
      start: vi.fn(async (opts) => {
        startedOpts = opts;
        return { sessionId: 'sess-pro', encoder: 'prores_ks', hardware: false };
      }),
      writeAudio: vi.fn(async () => {}),
      writeVideo: vi.fn(async () => {}),
      finish: vi.fn(async () => ({ outputPath: 'C:\\out\\pro.mov', size: 4096 })),
      cancel: vi.fn(async () => {}),
    };

    vi.doMock('../src/desktop/bridge.js', () => ({ getFfmpegExportBridge: () => bridgeMock }));
    vi.doMock('../src/engine/scene.js', () => ({ audibleClips: () => [] }));
    vi.doMock('../src/engine/luts.js', () => ({ ensureLuts: async () => {} }));
    vi.doMock('../src/engine/cutout.js', () => ({ ensureCutout: async () => true }));
    vi.doMock('../src/engine/frame-renderer.js', async (importOriginal) => {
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

    const { detectFfmpegCapabilities, exportWithFfmpeg } = await import('../src/engine/ffmpeg-exporter.js');
    const caps = await detectFfmpegCapabilities();
    expect(caps.tenBitEncoders).toEqual(['hevc_nvenc', 'libx265', 'prores_ks']);
    expect(caps.tenBitCodecs).toEqual(['hevc', 'prores', 'prores_hq']);
    expect(caps.encoderBitDepths.prores_ks).toEqual([10]);

    const project = {
      name: 'ProTest',
      settings: { width: 64, height: 64, fps: 30 },
      tracks: [{ id: 't1', type: 'video', clips: [{ id: 'c1', start: 0, duration: 50_000 }] }],
    };

    await exportWithFfmpeg(project, {}, {
      fps: 30,
      resolution: 64,
      codec: 'prores_hq',
      format: 'mov',
      qualityMode: 'crf',
      crf: 16,
      speedPreset: 'max',
      bitDepth: 8,
      encoderBackend: 'ffmpeg_sw',
      includeAudio: false,
    }, { kind: 'video', outputPath: 'C:\\out\\pro.mov' });

    expect(startedOpts).toMatchObject({
      codec: 'prores_hq',
      format: 'mov',
      qualityMode: 'crf',
      crf: 16,
      speedPreset: 'max',
      bitDepth: 10,
      encoderBackend: 'ffmpeg_sw',
    });

    vi.doUnmock('../src/desktop/bridge.js');
    vi.doUnmock('../src/engine/scene.js');
    vi.doUnmock('../src/engine/luts.js');
    vi.doUnmock('../src/engine/cutout.js');
    vi.doUnmock('../src/engine/frame-renderer.js');
    vi.doUnmock('../src/engine/exporter.js');
  });

  it('exports palettegen GIF via exportWithFfmpeg(kind: gif) and exportGifWithFfmpeg with width/fps/loop and cancel cleanup', async () => {
    vi.resetModules();
    let startedOpts = null;
    const bridgeMock = {
      start: vi.fn(async (opts) => {
        startedOpts = opts;
        return { sessionId: 'sess-gif', encoder: 'gif', hardware: false };
      }),
      writeAudio: vi.fn(async () => {}),
      writeVideo: vi.fn(async () => {}),
      finish: vi.fn(async () => ({ outputPath: 'C:\\out\\anim.gif', size: 2048 })),
      cancel: vi.fn(async () => {}),
    };

    let renderCount = 0;
    let disposed = false;
    const ac = new AbortController();

    vi.doMock('../src/desktop/bridge.js', () => ({ getFfmpegExportBridge: () => bridgeMock }));
    vi.doMock('../src/engine/scene.js', () => ({ audibleClips: () => [] }));
    vi.doMock('../src/engine/luts.js', () => ({ ensureLuts: async () => {} }));
    vi.doMock('../src/engine/cutout.js', () => ({ ensureCutout: async () => true }));
    vi.doMock('../src/engine/frame-renderer.js', async (importOriginal) => {
      const actual = await importOriginal();
      return {
        ...actual,
        preloadFonts: async () => {},
        thumbnail: async () => null,
        yieldToEventLoop: async () => {},
        FrameRenderer: class {
          constructor(_p, _l, w, h) {
            this.width = w;
            this.height = h;
            this.canvas = {};
            this.compositor = { gl: { RGBA: 0x1908, UNSIGNED_BYTE: 0x1401, readPixels: () => {} } };
          }
          async render() {
            renderCount += 1;
          }
          async dispose() {
            disposed = true;
          }
        },
      };
    });
    vi.doMock('../src/engine/exporter.js', async (importOriginal) => {
      const actual = await importOriginal();
      return {
        ...actual,
        preloadFonts: async () => {},
        thumbnail: async () => null,
        yieldToEventLoop: async () => {},
        FrameRenderer: class {
          constructor(_p, _l, w, h) {
            this.width = w;
            this.height = h;
            this.canvas = {};
            this.compositor = { gl: { RGBA: 0x1908, UNSIGNED_BYTE: 0x1401, readPixels: () => {} } };
          }
          async render() {
            renderCount += 1;
          }
          async dispose() {
            disposed = true;
          }
        },
      };
    });

    const { exportWithFfmpeg, exportGifWithFfmpeg } = await import('../src/engine/ffmpeg-exporter.js');
    const project = {
      name: 'GifTest',
      settings: { width: 1280, height: 720, fps: 30 },
      tracks: [{ id: 't1', type: 'video', clips: [{ id: 'c1', start: 0, duration: 250_000 }] }],
    };

    const phases = [];
    const res = await exportWithFfmpeg(project, {}, {
      gifWidth: 480,
      gifFps: 12,
      gifLoop: true,
    }, {
      kind: 'gif',
      outputPath: 'C:\\out\\anim.gif',
      onProgress: (p) => phases.push(p.phase),
    });

    expect(startedOpts).toMatchObject({
      kind: 'gif',
      outputPath: 'C:\\out\\anim.gif',
      width: 480,
      height: 270,
      fps: 12,
      loop: 0,
      flipY: true,
      pixelFormat: 'rgba',
    });
    expect(bridgeMock.writeAudio).not.toHaveBeenCalled();
    expect(bridgeMock.writeVideo).toHaveBeenCalledTimes(3);
    expect(renderCount).toBe(3);
    expect(disposed).toBe(true);
    expect(phases).toContain('gif');
    expect(phases[phases.length - 1]).toBe('finalizing');
    expect(res).toMatchObject({
      kind: 'gif',
      filePath: 'C:\\out\\anim.gif',
      size: 2048,
      fileName: 'GifTest.gif',
      mimeType: 'image/gif',
      width: 480,
      height: 270,
      frames: 3,
    });

    // exportGifWithFfmpeg with gifLoop: false and AbortSignal cancellation
    disposed = false;
    bridgeMock.writeVideo.mockImplementationOnce(async () => {
      ac.abort();
    });
    await expect(exportGifWithFfmpeg(project, {}, {
      gifWidth: 320,
      gifFps: 10,
      gifLoop: false,
    }, {
      outputPath: 'C:\\out\\once.gif',
      signal: ac.signal,
    })).rejects.toMatchObject({ name: 'AbortError' });

    expect(startedOpts).toMatchObject({ kind: 'gif', width: 320, height: 180, fps: 10, loop: -1 });
    expect(bridgeMock.cancel).toHaveBeenCalledWith('sess-gif');
    expect(disposed).toBe(true);

    vi.doUnmock('../src/desktop/bridge.js');
    vi.doUnmock('../src/engine/scene.js');
    vi.doUnmock('../src/engine/luts.js');
    vi.doUnmock('../src/engine/cutout.js');
    vi.doUnmock('../src/engine/frame-renderer.js');
    vi.doUnmock('../src/engine/exporter.js');
  });

  it('reports FFmpeg unavailable when desktop bridge is absent so browser GifWriter fallback can be used', async () => {
    vi.resetModules();
    vi.doMock('../src/desktop/bridge.js', () => ({ getFfmpegExportBridge: () => null }));
    vi.doMock('../src/engine/cutout.js', () => ({ ensureCutout: async () => true }));

    const { isNativeFfmpegAvailable, exportGifWithFfmpeg } = await import('../src/engine/ffmpeg-exporter.js');
    expect(isNativeFfmpegAvailable()).toBe(false);
    await expect(exportGifWithFfmpeg(
      { name: 'Fallback', settings: { width: 64, height: 64, fps: 30 }, tracks: [] },
      {},
      { gifWidth: 64, gifFps: 12, gifLoop: true },
      { outputPath: 'C:\\out\\fallback.gif' },
    )).rejects.toThrow(/only available in the desktop app/i);

    vi.doUnmock('../src/desktop/bridge.js');
    vi.doUnmock('../src/engine/cutout.js');
  });
});

describe('Gemini Web normal-FPS tiny proxy args', () => {
  it('supports optional audioBitrate, audioChannels, audioSampleRate, and gopSeconds while keeping defaults unchanged', () => {
    const def = buildFfmpegArgs({
      kind: 'video',
      outputPath: 'C:\\out\\default.mp4',
      fps: 30,
      hasAudio: true,
      audioInput: 'C:\\tmp\\a.wav',
      availableEncoders: ['libx264'],
    });
    expect(def.slice(def.indexOf('-g'), def.indexOf('-g') + 2)).toEqual(['-g', '60']);
    expect(def.slice(def.indexOf('-b:a'), def.indexOf('-b:a') + 2)).toEqual(['-b:a', '192k']);
    expect(def).not.toContain('-ac');
    expect(def).not.toContain('-ar');

    const proxy = buildFfmpegArgs({
      kind: 'video',
      outputPath: 'C:\\out\\proxy.mp4',
      width: 640,
      height: 360,
      fps: 30,
      codec: 'avc',
      format: 'mp4',
      qualityMode: 'crf',
      crf: 34,
      speedPreset: 'fastest',
      encoderBackend: 'ffmpeg_sw',
      gopSeconds: 4,
      hasAudio: true,
      audioInput: 'C:\\tmp\\p.wav',
      audioBitrate: '32k',
      audioChannels: 1,
      audioSampleRate: 16000,
      availableEncoders: ['h264_nvenc', 'libx264'],
    });
    expect(proxy).toContain('libx264');
    expect(proxy.slice(proxy.indexOf('-crf'), proxy.indexOf('-crf') + 2)).toEqual(['-crf', '34']);
    expect(proxy.slice(proxy.indexOf('-preset'), proxy.indexOf('-preset') + 2)).toEqual(['-preset', 'veryfast']);
    expect(proxy.slice(proxy.indexOf('-g'), proxy.indexOf('-g') + 2)).toEqual(['-g', '120']);
    expect(proxy.slice(proxy.indexOf('-ac'), proxy.indexOf('-ac') + 2)).toEqual(['-ac', '1']);
    expect(proxy.slice(proxy.indexOf('-ar'), proxy.indexOf('-ar') + 2)).toEqual(['-ar', '16000']);
    expect(proxy.slice(proxy.indexOf('-b:a'), proxy.indexOf('-b:a') + 2)).toEqual(['-b:a', '32k']);
    expect(proxy).toContain('+faststart');
    expect(proxy).not.toContain('zerolatency');
  });

  it('caps geminiProxyFps at 30 and builds deterministic tiny proxy settings', async () => {
    const { geminiProxyFps, geminiProxySettings } = await import('../src/engine/ffmpeg-exporter.js');
    expect(geminiProxyFps({ settings: { fps: 24 } })).toBe(24);
    expect(geminiProxyFps({ settings: { fps: 25 } })).toBe(25);
    expect(geminiProxyFps({ settings: { fps: 29.97 } })).toBe(30);
    expect(geminiProxyFps({ settings: { fps: 30 } })).toBe(30);
    expect(geminiProxyFps({ settings: { fps: 60 } })).toBe(30);
    expect(geminiProxySettings({ settings: { fps: 60 } })).toMatchObject({
      format: 'mp4',
      codec: 'avc',
      resolution: 360,
      fps: 30,
      qualityMode: 'crf',
      crf: 34,
      speedPreset: 'fastest',
      encoderBackend: 'ffmpeg_sw',
      gopSeconds: 4,
      audioBitrate: '32k',
      audioChannels: 1,
      audioSampleRate: 16000,
    });
  });
});
