/**
 * Renderer-side native FFmpeg Export Engine driver.
 * Renders Timeline frames on WebGL2 via FrameRenderer, pre-mixes PCM audio via
 * mixChunks/pcm16 into the Electron sidecar's temporary WAV file, and streams
 * raw RGBA video frames over a single stdin pipe to FFmpeg.
 */
import { projectDuration } from '../model/timeline.js';
import { audibleClips } from './scene.js';
import { pcm16 } from './audio-mix.js';
import { getFfmpegExportBridge } from '../desktop/bridge.js';
import {
  AUDIO_FORMATS,
  CONTAINERS,
  DEFAULT_SETTINGS,
  frameCount,
  outputSize,
  safeFileName,
  videoBitrate,
} from './export-spec.js';
import {
  checkAbort,
  emitFinalizing,
  pumpAudioMix,
  rejectSkippedAudio,
  runExportSession,
} from './export-runner.js';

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
    qualityModes: ['crf', 'bitrate', 'lossless'],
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
    await pumpAudioMix(project, library, {
      duration,
      sampleRate,
      channels,
      signal,
      started,
      onProgress,
      onChunk: async (chunk) => {
        const pcm = pcm16(chunk.channels);
        await bridge.writeAudio(sessionId, new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength));
      },
    });

    checkAbort(signal);
    emitFinalizing(onProgress, started);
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
  const pixelBuffer = new Uint8Array(width * height * 4);

  const { result: res, elapsed } = await runExportSession({
    project,
    library,
    width,
    height,
    fps,
    total,
    phase,
    requireGl: true,
    signal,
    onProgress,
    onAbort: () => { bridge.cancel(sessionId).catch(() => {}); },
    beforeFrames: beforeFrames
      ? ({ started }) => beforeFrames({ sessionId, started })
      : null,
    writeFrame: (_i, _t, fraction, { gl }) => {
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixelBuffer);
      return bridge.writeVideo(sessionId, pixelBuffer, fraction);
    },
    finalize: () => bridge.finish(sessionId),
    onError: () => bridge.cancel(sessionId).catch(() => {}),
  });

  return { res, elapsed, startResult };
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

const AUDIO_PROGRESS_WEIGHT = 0.15;
const VIDEO_PROGRESS_WEIGHT = 1 - AUDIO_PROGRESS_WEIGHT;

function createUnifiedProgress(onProgress) {
  if (!onProgress) return undefined;
  let highWater = 0;
  return (p) => {
    if (!p) return;
    const elapsed = Number(p.elapsed) || 0;
    if (p.phase === 'finalizing') {
      highWater = 1;
      onProgress({ ...p, fraction: 1, remaining: 0 });
      return;
    }
    const raw = Math.max(0, Math.min(1, Number(p.fraction) || 0));
    const weighted = p.phase === 'audio'
      ? raw * AUDIO_PROGRESS_WEIGHT
      : AUDIO_PROGRESS_WEIGHT + raw * VIDEO_PROGRESS_WEIGHT;
    const fraction = Math.max(highWater, Math.min(1, weighted));
    highWater = fraction;
    const remaining = fraction > 0.005 ? (elapsed / fraction) * (1 - fraction) : (Number(p.remaining) || 0);
    onProgress({
      ...p,
      fraction,
      remaining: Math.max(0, remaining),
    });
  };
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
  const reportProgress = hasAudio ? createUnifiedProgress(onProgress) : onProgress;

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
      ? ({ sessionId, started }) => pumpAudioMix(project, library, {
        duration,
        sampleRate,
        channels,
        signal,
        started,
        onProgress: reportProgress,
        onSkip: s.audioOptional ? () => {} : rejectSkippedAudio,
        yieldThrottleMs: 12,
        onChunk: async (chunk) => {
          const pcm = pcm16(chunk.channels);
          await bridge.writeAudio(sessionId, new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength));
        },
      })
      : null,
    onProgress: reportProgress,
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
