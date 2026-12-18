/**
 * Renderer-side native FFmpeg Export Engine driver.
 * Renders Timeline frames on WebGL2 via FrameRenderer, pre-mixes PCM audio via
 * mixChunks/pcm16 into the Electron sidecar's temporary WAV file, and streams
 * raw RGBA video frames over a single stdin pipe to FFmpeg.
 */
import { abortable } from '../lib/abort.js';
import { projectDuration } from '../model/timeline.js';
import { ensureLuts } from './luts.js';
import { ensureCutout } from './cutout.js';
import { audibleClips } from './scene.js';
import { mixChunks, pcm16 } from './audio-mix.js';
import { getFfmpegExportBridge } from '../desktop/bridge.js';
import {
  AUDIO_FORMATS,
  CONTAINERS,
  DEFAULT_SETTINGS,
  PEOPLE_TOOLS_FAILED,
  frameCount,
  frameTime,
  outputSize,
  safeFileName,
  videoBitrate,
} from './export-spec.js';
import {
  FrameRenderer,
  preloadFonts,
  thumbnail,
  yieldToEventLoop,
} from './frame-renderer.js';

const abortError = () => new DOMException('Export canceled', 'AbortError');
const checkAbort = (signal) => {
  if (signal?.aborted) throw abortError();
};
const rejectSkippedAudio = (_clip, error) => {
  throw error;
};

export function isNativeFfmpegAvailable() {
  return getFfmpegExportBridge() !== null;
}

export async function detectFfmpegCapabilities() {
  const bridge = getFfmpegExportBridge();
  if (!bridge) return null;
  const caps = await bridge.getCapabilities();
  if (!caps?.available) return null;
  return {
    video: caps.codecs?.length ? caps.codecs : ['avc'],
    audio: caps.audio?.length ? caps.audio : ['aac'],
    audioFormats: caps.audioFormats?.length ? caps.audioFormats : ['wav'],
    hardware: caps.hardware || [],
    encoders: caps.encoders || [],
    tenBitEncoders: caps.tenBitEncoders || [],
    tenBitCodecs: caps.tenBitCodecs || [],
    encoderBitDepths: caps.encoderBitDepths || {},
  };
}

export async function exportWithFfmpeg(project, library, settings, { kind = 'video', outputPath, onProgress, signal } = {}) {
  const bridge = getFfmpegExportBridge();
  if (!bridge) throw new Error('Native FFmpeg export is only available in the desktop app.');
  if (!outputPath) throw new Error('Output file path is required.');

  const snap = structuredClone(project);
  const s = { ...DEFAULT_SETTINGS, ...settings };
  const duration = projectDuration(snap);
  if (duration <= 0) throw new Error('The timeline is empty. Add some media before exporting.');
  checkAbort(signal);

  if (kind === 'audio') {
    return exportAudioWithFfmpeg(bridge, snap, library, s, duration, outputPath, { onProgress, signal });
  }
  if (kind === 'gif') {
    return exportGifSessionWithFfmpeg(bridge, snap, library, s, duration, outputPath, { onProgress, signal });
  }
  return exportVideoWithFfmpeg(bridge, snap, library, s, duration, outputPath, { onProgress, signal });
}

export function exportGifWithFfmpeg(project, library, settings, { outputPath, onProgress, signal } = {}) {
  return exportWithFfmpeg(project, library, settings, { kind: 'gif', outputPath, onProgress, signal });
}

async function exportAudioWithFfmpeg(bridge, project, library, s, duration, outputPath, { onProgress, signal }) {
  const f = AUDIO_FORMATS[s.audioFormat];
  if (!f) throw new Error(`Unknown audio format ${s.audioFormat}`);
  const sampleRate = 48000;
  const channels = 2;
  const started = performance.now();

  const { sessionId } = await bridge.start({
    kind: 'audio',
    outputPath,
    audioFormat: s.audioFormat,
    sampleRate,
    channels,
    title: s.name || project.name,
  });

  const onAbort = () => {
    bridge.cancel(sessionId).catch(() => {});
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    checkAbort(signal);
    const report = ({ done, total }) => {
      const elapsed = (performance.now() - started) / 1000;
      onProgress?.({
        phase: 'audio',
        done,
        total,
        fraction: total ? done / total : 1,
        elapsed,
        remaining: done ? (elapsed / done) * (total - done) : 0,
      });
    };

    for await (const chunk of mixChunks(project, library, { end: duration, sampleRate, channels, signal, onProgress: report, onSkip: rejectSkippedAudio })) {
      checkAbort(signal);
      const pcm = pcm16(chunk.channels);
      const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
      await bridge.writeAudio(sessionId, bytes);
      await yieldToEventLoop();
    }

    checkAbort(signal);
    onProgress?.({ phase: 'finalizing', done: 1, total: 1, fraction: 1, elapsed: (performance.now() - started) / 1000, remaining: 0 });
    const res = await bridge.finish(sessionId);
    checkAbort(signal);
    const elapsed = (performance.now() - started) / 1000;
    const base = safeFileName(s.name || project.name);
    return {
      kind: 'audio',
      filePath: res.outputPath,
      size: res.size,
      fileName: `${base}.${f.ext}`,
      mimeType: f.mime,
      frames: 0,
      duration,
      elapsed,
    };
  } catch (err) {
    await bridge.cancel(sessionId).catch(() => {});
    throw err;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

async function prepareFrameRenderer(project, library, width, height, signal) {
  const renderer = new FrameRenderer(project, library, width, height, { signal });
  const gl = renderer.compositor?.gl;
  if (!gl) {
    await renderer.dispose().catch(() => {});
    throw new Error('WebGL2 is unavailable, so frames could not be rendered.');
  }
  try {
    await abortable(() => preloadFonts(project), signal);
    await abortable(() => ensureLuts(project, library).catch(() => {}), signal);
    if (!(await abortable(() => ensureCutout(project, { retry: true }), signal))) {
      throw new Error(PEOPLE_TOOLS_FAILED);
    }
    return { renderer, gl };
  } catch (err) {
    await renderer.dispose().catch(() => {});
    throw err;
  }
}

async function streamFramesToFfmpeg({ bridge, sessionId, renderer, gl, width, height, fps, total, phase, started, onProgress, signal }) {
  const pixelBuffer = new Uint8Array(width * height * 4);
  let lastPreview = 0;
  let lastYield = performance.now();
  let lastReport = 0;

  for (let i = 0; i < total; i++) {
    checkAbort(signal);
    const t = frameTime(i, fps);
    await renderer.render(t);
    checkAbort(signal);

    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixelBuffer);
    const fraction = (i + 1) / total;
    await bridge.writeVideo(sessionId, pixelBuffer, fraction);

    const now = performance.now();
    if (onProgress && (now - lastReport > 100 || i === total - 1)) {
      lastReport = now;
      const elapsed = (now - started) / 1000;
      const done = i + 1;
      const progress = {
        phase,
        done,
        total,
        fraction: done / total,
        elapsed,
        remaining: (elapsed / done) * (total - done),
        fps: done / Math.max(0.001, elapsed),
      };
      if (now - lastPreview > 500 || i === 0) {
        lastPreview = now;
        progress.preview = await thumbnail(renderer.canvas);
      }
      onProgress(progress);
    }

    if (now - lastYield > 12) {
      await yieldToEventLoop();
      lastYield = performance.now();
    }
  }
}

async function runFfmpegFrameSession({
  bridge,
  project,
  library,
  width,
  height,
  fps,
  total,
  phase,
  startOptions,
  beforeFrames,
  onProgress,
  signal,
}) {
  checkAbort(signal);
  const startResult = await bridge.start(startOptions);
  const { sessionId } = startResult;

  const onAbort = () => {
    bridge.cancel(sessionId).catch(() => {});
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  let renderer = null;
  const started = performance.now();

  try {
    checkAbort(signal);
    const prepared = await prepareFrameRenderer(project, library, width, height, signal);
    renderer = prepared.renderer;

    if (beforeFrames) {
      await beforeFrames({ sessionId, started });
    }

    await streamFramesToFfmpeg({
      bridge,
      sessionId,
      renderer,
      gl: prepared.gl,
      width,
      height,
      fps,
      total,
      phase,
      started,
      onProgress,
      signal,
    });

    checkAbort(signal);
    onProgress?.({ phase: 'finalizing', done: total, total, fraction: 1, elapsed: (performance.now() - started) / 1000, remaining: 0 });
    checkAbort(signal);
    const res = await bridge.finish(sessionId);
    checkAbort(signal);

    return {
      res,
      elapsed: (performance.now() - started) / 1000,
      startResult,
    };
  } catch (err) {
    await bridge.cancel(sessionId).catch(() => {});
    throw err;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    await renderer?.dispose().catch(() => {});
  }
}

async function exportGifSessionWithFfmpeg(bridge, project, library, s, duration, outputPath, { onProgress, signal }) {
  const { width: pw, height: ph } = project.settings;
  const width = Math.min(Number(s.gifWidth) || 480, pw);
  const height = Math.max(2, Math.round((ph * width) / pw / 2) * 2);
  const fps = Math.max(1, Number(s.gifFps) || 12);
  const loop = s.gifLoop === false ? -1 : 0;
  const total = frameCount(duration, fps);

  const { res, elapsed } = await runFfmpegFrameSession({
    bridge,
    project,
    library,
    width,
    height,
    fps,
    total,
    phase: 'gif',
    startOptions: {
      kind: 'gif',
      outputPath,
      width,
      height,
      fps,
      loop,
      pixelFormat: 'rgba',
      flipY: true,
      title: s.name || project.name,
    },
    onProgress,
    signal,
  });

  const base = safeFileName(s.name || project.name);
  return {
    kind: 'gif',
    filePath: res.outputPath,
    size: res.size,
    fileName: `${base}.gif`,
    mimeType: 'image/gif',
    width,
    height,
    frames: total,
    duration,
    elapsed,
    fps: total / Math.max(0.001, elapsed),
  };
}

export function geminiProxyFps(project) {
  const src = Number(project?.settings?.fps) || 30;
  return Math.max(1, Math.min(30, Math.round(src)));
}

export function geminiProxySettings(project) {
  return {
    format: 'mp4',
    codec: 'avc',
    resolution: 360,
    fps: geminiProxyFps(project),
    bitrate: 'small',
    qualityMode: 'crf',
    crf: 34,
    speedPreset: 'fastest',
    encoderBackend: 'ffmpeg_sw',
    gopSeconds: 4,
    includeAudio: true,
    audioOptional: true,
    audioBitrate: '32k',
    audioChannels: 1,
    audioSampleRate: 16000,
    sampleRate: 16000,
    channels: 1,
  };
}

export async function exportProxyWithFfmpeg(project, library, { fileName = 'captions-proxy.mp4', onProgress, signal } = {}) {
  const bridge = getFfmpegExportBridge();
  if (!bridge?.proxyTempPath) throw new Error('Native FFmpeg proxy export is unavailable.');
  const outputPath = await bridge.proxyTempPath(fileName);
  return exportWithFfmpeg(project, library, geminiProxySettings(project), {
    kind: 'video',
    outputPath,
    onProgress,
    signal,
  });
}

async function exportVideoWithFfmpeg(bridge, project, library, s, duration, outputPath, { onProgress, signal }) {
  const container = CONTAINERS[s.format];
  if (!container) throw new Error(`Unknown format ${s.format}`);
  if (!container.video.includes(s.codec)) throw new Error(`${s.codec} cannot go in ${container.label}`);

  const fps = s.fps;
  const { width, height } = outputSize(project.settings.width, project.settings.height, s.resolution);
  const bitrate = videoBitrate({ width, height, fps, codec: s.codec, level: s.bitrate, customMbps: s.customMbps });
  const total = frameCount(duration, fps);
  const sampleRate = Number(s.sampleRate) > 0 ? Math.round(Number(s.sampleRate)) : 48000;
  const channels = Number(s.channels) > 0 ? Math.round(Number(s.channels)) : 2;
  const hasAudio = Boolean(s.includeAudio && audibleClips(project).length);
  const bitDepth = (s.codec === 'prores' || s.codec === 'prores_hq' || Number(s.bitDepth) === 10) ? 10 : 8;

  const { res, elapsed, startResult } = await runFfmpegFrameSession({
    bridge,
    project,
    library,
    width,
    height,
    fps,
    total,
    phase: 'video',
    startOptions: {
      kind: 'video',
      outputPath,
      width,
      height,
      fps,
      codec: s.codec,
      format: s.format,
      bitrate,
      qualityMode: s.qualityMode || 'bitrate',
      crf: s.crf ?? 20,
      speedPreset: s.speedPreset || 'balanced',
      bitDepth,
      encoderBackend: s.encoderBackend || 'auto',
      gopSeconds: s.gopSeconds ?? 2,
      pixelFormat: 'rgba',
      flipY: true,
      hasAudio,
      audioBitrate: s.audioBitrate ?? null,
      audioChannels: s.audioChannels ?? null,
      audioSampleRate: s.audioSampleRate ?? null,
      sampleRate,
      channels,
      title: s.name || project.name,
    },
    beforeFrames: hasAudio
      ? async ({ sessionId, started }) => {
        let lastAudioYield = performance.now();
        const reportAudio = ({ done, total: audioTotal }) => {
          const audioElapsed = (performance.now() - started) / 1000;
          onProgress?.({
            phase: 'audio',
            done,
            total: audioTotal,
            fraction: audioTotal ? done / audioTotal : 1,
            elapsed: audioElapsed,
            remaining: done ? (audioElapsed / done) * (audioTotal - done) : 0,
          });
        };

        for await (const chunk of mixChunks(project, library, {
          end: duration,
          sampleRate,
          channels,
          signal,
          onProgress: reportAudio,
          onSkip: s.audioOptional ? () => {} : rejectSkippedAudio,
        })) {
          checkAbort(signal);
          const pcm = pcm16(chunk.channels);
          const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
          await bridge.writeAudio(sessionId, bytes);
          const now = performance.now();
          if (now - lastAudioYield > 12) {
            await yieldToEventLoop();
            lastAudioYield = performance.now();
          }
        }
      }
      : null,
    onProgress,
    signal,
  });

  const base = safeFileName(s.name || project.name);
  return {
    kind: 'video',
    filePath: res.outputPath,
    size: res.size,
    fileName: `${base}.${container.ext}`,
    mimeType: container.mime,
    width,
    height,
    frames: total,
    duration,
    elapsed,
    fps: total / Math.max(0.001, elapsed),
    codec: s.codec,
    bitrate,
    encoder: startResult.encoder,
    hardware: startResult.hardware,
  };
}
