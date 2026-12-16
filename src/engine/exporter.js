/**
 * Export Engine (WebCodecs / Mediabunny): encodes video+audio into MP4/MOV/WebM
 * and audio-only exports into WAV/M4A/OGG/FLAC, reusing `export-spec.js` and
 * `frame-renderer.js`.
 */
import {
  Output, BufferTarget, StreamTarget, Mp4OutputFormat, MovOutputFormat, WebMOutputFormat, OggOutputFormat,
  FlacOutputFormat, CanvasSource, AudioSampleSource, AudioSample, Quality,
  canEncodeAudio, canEncodeVideo,
} from 'mediabunny';
import { US } from '../lib/time.js';
import { abortable } from '../lib/abort.js';
import { projectDuration } from '../model/timeline.js';
import { ensureLuts } from './luts.js';
import { ensureCutout } from './cutout.js';
import { audibleClips } from './scene.js';
import { mixChunks, wavHeader, pcm16 } from './audio-mix.js';
import { getExportStreamBridge } from '../desktop/bridge.js';

export * from './export-spec.js';
export * from './frame-renderer.js';

import {
  AUDIO_BITRATE, AUDIO_FORMATS, CONTAINERS, DEFAULT_SETTINGS, PEOPLE_TOOLS_FAILED,
  VIDEO_CODECS, WAV_MAX_US, WAV_TOO_LONG,
  estimateSize, frameCount, frameTime, outputSize, safeFileName, videoBitrate,
} from './export-spec.js';
import {
  FrameRenderer, abortError, checkAbort, preloadFonts, thumbnail, yieldToEventLoop,
} from './frame-renderer.js';

const rejectSkippedAudio = (_clip, error) => { throw error; };

/* Encoder delay --------------------------------------------------------------- */

const encoderDelays = new Map();

/** Silence an AAC encoder puts before the sound (priming), in seconds. */
export function encoderDelay(codec, { sampleRate = 48000, numberOfChannels = 2 } = {}) {
  if (codec !== 'aac' || typeof AudioEncoder === 'undefined' || typeof AudioDecoder === 'undefined') return Promise.resolve(0);
  const key = `${codec}/${sampleRate}/${channelsKey(numberOfChannels)}`;
  let p = encoderDelays.get(key);
  if (!p) {
    p = measureDelay('mp4a.40.2', sampleRate, numberOfChannels).catch(() => 0);
    encoderDelays.set(key, p);
  }
  return p;
}

const channelsKey = (n) => n;

async function measureDelay(codec, sampleRate, numberOfChannels) {
  const frames = Math.round(sampleRate / 2);
  const at = Math.round(sampleRate / 5);
  const width = 48;
  const chunks = [];
  let config = null;
  let failed = null;
  const enc = new AudioEncoder({
    output: (chunk, meta) => {
      chunks.push(chunk);
      if (meta?.decoderConfig) config = meta.decoderConfig;
    },
    error: (e) => (failed = e),
  });
  try {
    enc.configure({ codec, sampleRate, numberOfChannels, bitrate: AUDIO_BITRATE.aac });
    const data = new Float32Array(frames * numberOfChannels);
    for (let c = 0; c < numberOfChannels; c++) for (let i = 0; i < width; i++) data[c * frames + at + i] = 0.9 * Math.sin((i / width) * Math.PI);
    const input = new AudioData({ format: 'f32-planar', sampleRate, numberOfFrames: frames, numberOfChannels, timestamp: 0, data });
    try {
      enc.encode(input);
    } finally {
      input.close();
    }
    await enc.flush();
  } finally {
    if (enc.state !== 'closed') enc.close();
  }
  if (failed || !config) throw failed || new Error('No decoder config');
  let index = 0;
  let peak = -1;
  let best = 0;
  const dec = new AudioDecoder({
    output: (d) => {
      const f = new Float32Array(d.numberOfFrames);
      d.copyTo(f, { planeIndex: 0, format: 'f32-planar' });
      for (let i = 0; i < f.length; i++) {
        if (Math.abs(f[i]) > best) {
          best = Math.abs(f[i]);
          peak = index + i;
        }
      }
      index += f.length;
      d.close();
    },
    error: (e) => (failed = e),
  });
  try {
    dec.configure(config);
    for (const c of chunks) dec.decode(c);
    await dec.flush();
  } finally {
    if (dec.state !== 'closed') dec.close();
  }
  if (failed) throw failed;
  const delay = peak - (at + width / 2);
  if (best < 0.3 || delay < -1 || delay > sampleRate / 4) return 0;
  return Math.max(0, delay) / sampleRate;
}

/* Targets --------------------------------------------------------------------- */

const LARGE_OUTPUT = 400 * 1024 * 1024;
const liveFiles = new Set();
const FILE_LOCK = 'video-studio-export:';

async function holdFile(name) {
  if (!navigator.locks?.request) return () => {};
  let release = null;
  await new Promise((held) => {
    navigator.locks.request(FILE_LOCK + name, () => new Promise((r) => {
      release = r;
      held();
    })).catch(() => held());
  });
  return () => release?.();
}

async function abandoned(name) {
  if (liveFiles.has(name)) return false;
  if (navigator.locks?.request) return navigator.locks.request(FILE_LOCK + name, { ifAvailable: true }, (lock) => Boolean(lock)).catch(() => false);
  const made = Number(/^export-(\d+)-/.exec(name)?.[1]);
  return !Number.isFinite(made) || Date.now() - made > 24 * 3600 * 1000;
}

function createWritableSink(writable, { raw = false, outputPath = null, onAbort = null, getStats = null } = {}) {
  const writeRaw = async (data) => {
    const writer = writable.getWriter();
    try {
      await writer.write(data);
    } finally {
      writer.releaseLock();
    }
  };
  return {
    kind: 'file',
    outputPath,
    target: raw ? null : new StreamTarget(writable, { chunked: true }),
    write: raw ? writeRaw : null,
    finish: raw ? () => writable.close() : null,
    stats: () => getStats?.() || null,
    async result() {
      return null;
    },
    async discard() {
      if (onAbort) await onAbort().catch(() => {});
      else await writable.abort?.().catch(() => {});
    },
  };
}

async function openDesktopStreamTarget(outputPath, { raw = false } = {}) {
  const bridge = getExportStreamBridge();
  if (!bridge) throw new Error('Desktop export stream bridge is unavailable.');
  const { streamId, outputPath: resolvedPath } = await bridge.open({ outputPath });
  let closedStats = null;
  const writable = new WritableStream({
    async write(chunk) {
      if (chunk && typeof chunk === 'object' && 'data' in chunk) {
        await bridge.write(streamId, chunk.data, chunk.position);
      } else {
        await bridge.write(streamId, chunk, undefined);
      }
    },
    async close() {
      closedStats = (await bridge.close(streamId)) || null;
    },
    async abort() {
      await bridge.abort(streamId);
    },
  });
  return createWritableSink(writable, {
    raw,
    outputPath: resolvedPath || outputPath,
    onAbort: () => bridge.abort(streamId),
    getStats: () => closedStats,
  });
}

async function openTarget(estimated, force, { raw = false, outputPath = null, writable = null } = {}) {
  if (outputPath) return openDesktopStreamTarget(outputPath, { raw });
  if (writable) return createWritableSink(writable, { raw });
  const wantFile = force === 'file' || (force !== 'memory' && estimated > LARGE_OUTPUT);
  if (wantFile && navigator.storage?.getDirectory) {
    let name = null;
    let unlock = () => {};
    try {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle('video-studio-exports', { create: true });
      for await (const old of dir.keys()) if (await abandoned(old)) await dir.removeEntry(old).catch(() => {});
      name = `export-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.bin`;
      liveFiles.add(name);
      unlock = await holdFile(name);
      const handle = await dir.getFileHandle(name, { create: true });
      if (handle.createWritable) {
        const fileWritable = await handle.createWritable();
        return {
          kind: 'file',
          target: raw ? null : new StreamTarget(fileWritable, { chunked: true }),
          write: raw ? (data) => fileWritable.write(data) : null,
          finish: raw ? () => fileWritable.close() : null,
          async result(type) {
            const file = await handle.getFile();
            return new Blob([file], { type });
          },
          async discard() {
            await fileWritable.abort?.().catch(() => {});
            await dir.removeEntry(name).catch(() => {});
            liveFiles.delete(name);
            unlock();
          },
        };
      }
    } catch {
      /* fall back to memory */
    }
    if (name) {
      liveFiles.delete(name);
      unlock();
    }
  }
  if (raw) {
    const parts = [];
    return {
      kind: 'memory',
      async write(data) { parts.push(data); },
      async finish() {},
      async result(type) {
        const blob = new Blob(parts, { type });
        parts.length = 0;
        return blob;
      },
      async discard() { parts.length = 0; },
    };
  }
  const target = new BufferTarget();
  return {
    kind: 'memory',
    target,
    async result(type) {
      return new Blob([target.buffer], { type });
    },
    async discard() {},
  };
}

/** Shared planar Float32 helper with reusable scratch capacity to prevent per-chunk GC spikes. */
function createPlanarAudioPusher(audioSource, sampleRate, timestampLead = 0) {
  let scratch = null;
  let at = 0;
  return async (channels, frames) => {
    const numChannels = channels.length;
    const needed = frames * numChannels;
    if (!scratch || scratch.length < needed) scratch = new Float32Array(needed);
    const view = scratch.length === needed ? scratch : scratch.subarray(0, needed);
    for (let c = 0; c < numChannels; c++) view.set(channels[c], c * frames);
    const sample = new AudioSample({
      data: view,
      format: 'f32-planar',
      numberOfChannels: numChannels,
      sampleRate,
      timestamp: at - timestampLead,
    });
    try {
      await audioSource.add(sample);
    } finally {
      sample.close();
    }
    at += frames / sampleRate;
    return at;
  };
}

/* Export ---------------------------------------------------------------------- */

export async function exportProject(project, library, settings, { kind = 'video', onProgress, signal, target: forceTarget, outputPath, writable } = {}) {
  const snap = structuredClone(project);
  const s = { ...DEFAULT_SETTINGS, ...settings };
  const duration = projectDuration(snap);
  if (duration <= 0) throw new Error('The timeline is empty. Add some media before exporting.');
  checkAbort(signal);
  const base = safeFileName(s.name || snap.name);
  return kind === 'audio'
    ? exportAudio(snap, library, s, duration, base, { onProgress, signal, forceTarget, outputPath, writable })
    : exportVideo(snap, library, s, duration, base, { onProgress, signal, forceTarget, outputPath, writable });
}

async function exportVideo(project, library, s, duration, base, { onProgress, signal, forceTarget, outputPath, writable }) {
  const container = CONTAINERS[s.format];
  if (!container) throw new Error(`Unknown format ${s.format}`);
  if (!container.video.includes(s.codec)) throw new Error(`${s.codec} cannot go in ${container.label}`);
  if (s.format === 'mkv' || s.codec === 'prores' || s.codec === 'prores_hq') {
    throw new Error(`${container.label} / ${s.codec} requires the native FFmpeg Export Engine.`);
  }
  const fps = s.fps;
  const { width, height } = outputSize(project.settings.width, project.settings.height, s.resolution);
  const bitrate = videoBitrate({ width, height, fps, codec: s.codec, level: s.bitrate, customMbps: s.customMbps });
  const total = frameCount(duration, fps);
  const supported = await canEncodeVideo(s.codec, { width, height, bitrate, frameRate: fps }).catch(() => false);
  if (!supported) {
    const label = VIDEO_CODECS.find((c) => c.value === s.codec)?.label || s.codec;
    throw new Error(`This browser cannot encode ${label} at ${width}x${height} (not supported). Try a lower resolution or another codec.`);
  }
  const hw = await canEncodeVideo(s.codec, { width, height, bitrate, frameRate: fps, hardwareAcceleration: 'prefer-hardware' }).catch(() => false);
  let audioCodec = null;
  if (s.includeAudio && audibleClips(project).length) {
    for (const c of container.audio) {
      if (await canEncodeAudio(c, { numberOfChannels: 2, sampleRate: 48000, bitrate: AUDIO_BITRATE[c] }).catch(() => false)) {
        audioCodec = c;
        break;
      }
    }
    if (!audioCodec && !s.audioOptional) throw new Error(`This browser cannot encode sound for ${container.label}. Choose another format, or turn off Export audio.`);
  }
  const sampleRate = 48000;
  const totalSamples = Math.round((duration * sampleRate) / US);
  const audioLead = audioCodec ? await encoderDelay(audioCodec, { sampleRate, numberOfChannels: 2 }) : 0;
  checkAbort(signal);
  const estimated = estimateSize({ ...s, audio: false }, duration, { projW: project.settings.width, projH: project.settings.height });
  const sink = await openTarget(estimated, forceTarget, { outputPath, writable });
  const fileTarget = sink.kind === 'file';
  const format = s.format === 'webm' ? new WebMOutputFormat() : s.format === 'mov' ? new MovOutputFormat({ fastStart: fileTarget ? 'reserve' : 'in-memory' }) : new Mp4OutputFormat({ fastStart: fileTarget ? 'reserve' : 'in-memory' });
  const output = new Output({ format, target: sink.target });
  let renderer = null;
  let audioGen = null;
  const started = performance.now();
  try {
    checkAbort(signal);
    renderer = new FrameRenderer(project, library, width, height, { signal });
    const videoSource = new CanvasSource(renderer.canvas, {
      codec: s.codec,
      quality: new Quality({ bitrate, bitrateMode: 'variable' }),
      keyFrameInterval: 2,
      latencyMode: 'quality',
      hardwareAcceleration: hw ? 'prefer-hardware' : 'no-preference',
    });
    output.addVideoTrack(videoSource, { frameRate: fps, maximumPacketCount: total + 2 });
    let audioSource = null;
    if (audioCodec) {
      audioSource = new AudioSampleSource({ codec: audioCodec, quality: new Quality({ bitrate: AUDIO_BITRATE[audioCodec] }) });
      output.addAudioTrack(audioSource, { maximumPacketCount: Math.ceil(totalSamples / 480) + 64 });
    }
    output.setMetadataTags({ title: s.name || project.name, date: new Date() });
    await output.start();
    await abortable(() => preloadFonts(project), signal);
    await abortable(() => ensureLuts(project, library).catch(() => {}), signal);
    if (!(await abortable(() => ensureCutout(project, { retry: true }), signal))) throw new Error(PEOPLE_TOOLS_FAILED);

    let audioAt = 0;
    let audioDone = !audioSource;
    const pushAudio = audioSource ? createPlanarAudioPusher(audioSource, sampleRate, audioLead) : null;
    if (audioSource) audioGen = mixChunks(project, library, { end: duration, sampleRate, channels: 2, signal, onSkip: rejectSkippedAudio });
    const pumpAudio = async (untilSec) => {
      while (!audioDone && audioAt < untilSec) {
        checkAbort(signal);
        const r = await audioGen.next();
        checkAbort(signal);
        if (r.done) {
          audioDone = true;
          break;
        }
        const { channels, frames } = r.value;
        audioAt = await pushAudio(channels, frames);
      }
    };

    let lastPreview = 0;
    let lastYield = performance.now();
    let lastReport = 0;
    for (let i = 0; i < total; i++) {
      checkAbort(signal);
      const t = frameTime(i, fps);
      await pumpAudio(t / US + 1);
      checkAbort(signal);
      await renderer.render(t);
      checkAbort(signal);
      await videoSource.add(i / fps, 1 / fps);
      const now = performance.now();
      if (onProgress && (now - lastReport > 100 || i === total - 1)) {
        lastReport = now;
        const elapsed = (now - started) / 1000;
        const done = i + 1;
        const progress = { phase: 'video', done, total, fraction: done / total, elapsed, remaining: (elapsed / done) * (total - done), fps: done / Math.max(0.001, elapsed) };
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
    await pumpAudio(Infinity);
    checkAbort(signal);
    videoSource.close();
    audioSource?.close();
    onProgress?.({ phase: 'finalizing', done: total, total, fraction: 1, elapsed: (performance.now() - started) / 1000, remaining: 0 });
    checkAbort(signal);
    await output.finalize();
    checkAbort(signal);
    const mimeType = container.mime;
    const blob = await sink.result(mimeType);
    checkAbort(signal);
    const elapsed = (performance.now() - started) / 1000;
    const stats = sink.stats?.();
    const savedPath = stats?.outputPath || sink.outputPath;
    return {
      kind: 'video',
      blob,
      ...(savedPath ? {
        filePath: savedPath,
        outputPath: savedPath,
        ...(stats?.size != null ? { size: stats.size } : {}),
      } : {}),
      release: () => sink.discard(),
      fileName: `${base}.${container.ext}`,
      mimeType,
      width,
      height,
      frames: total,
      duration,
      elapsed,
      fps: total / elapsed,
      codec: s.codec,
      audioCodec,
      bitrate,
      hardware: hw,
    };
  } catch (err) {
    if (output.state !== 'finalized' && output.state !== 'canceled') await output.cancel().catch(() => {});
    await sink.discard();
    throw err;
  } finally {
    await audioGen?.return?.().catch(() => {});
    await renderer?.dispose().catch(() => {});
  }
}

async function exportAudio(project, library, s, duration, base, { onProgress, signal, forceTarget, outputPath, writable }) {
  const f = AUDIO_FORMATS[s.audioFormat];
  if (!f) throw new Error(`Unknown audio format ${s.audioFormat}`);
  const sampleRate = 48000;
  const channels = 2;
  const started = performance.now();
  const report = ({ done, total }) => {
    const elapsed = (performance.now() - started) / 1000;
    onProgress?.({ phase: 'audio', done, total, fraction: total ? done / total : 1, elapsed, remaining: done ? (elapsed / done) * (total - done) : 0 });
  };
  let sink = null;
  const result = (blob) => {
    checkAbort(signal);
    const elapsed = (performance.now() - started) / 1000;
    const stats = sink?.stats?.();
    const savedPath = stats?.outputPath || sink?.outputPath;
    return {
      kind: 'audio',
      blob,
      ...(savedPath ? {
        filePath: savedPath,
        outputPath: savedPath,
        ...(stats?.size != null ? { size: stats.size } : {}),
      } : {}),
      release: () => sink?.discard(),
      fileName: `${base}.${f.ext}`,
      mimeType: f.mime,
      frames: 0,
      duration,
      elapsed,
    };
  };
  if (!f.codec) {
    if (duration > WAV_MAX_US) throw new Error(WAV_TOO_LONG);
    const totalFrames = Math.round((duration * sampleRate) / US);
    sink = await openTarget(44 + totalFrames * channels * 2, forceTarget, { raw: true, outputPath, writable });
    try {
      checkAbort(signal);
      await sink.write(wavHeader(totalFrames, channels, sampleRate));
      for await (const chunk of mixChunks(project, library, { end: duration, sampleRate, channels, signal, onProgress: report, onSkip: rejectSkippedAudio })) {
        checkAbort(signal);
        await sink.write(pcm16(chunk.channels));
        await yieldToEventLoop();
      }
      checkAbort(signal);
      await sink.finish();
      checkAbort(signal);
      return result(await sink.result(f.mime));
    } catch (err) {
      await sink.discard();
      throw err;
    }
  }
  if (!(await canEncodeAudio(f.codec, { numberOfChannels: channels, sampleRate }).catch(() => false))) {
    throw new Error(`This browser cannot encode ${f.label} audio (not supported). Choose WAV instead.`);
  }
  checkAbort(signal);
  const estimated = estimateSize({ ...s, video: false, audio: true }, duration);
  sink = await openTarget(estimated, forceTarget, { outputPath, writable });
  const format = s.audioFormat === 'm4a' ? new Mp4OutputFormat({ fastStart: sink.kind === 'file' ? false : 'in-memory' }) : s.audioFormat === 'ogg' ? new OggOutputFormat() : new FlacOutputFormat();
  const output = new Output({ format, target: sink.target });
  try {
    checkAbort(signal);
    const source = new AudioSampleSource({ codec: f.codec, quality: new Quality({ bitrate: AUDIO_BITRATE[f.codec] || 192_000 }) });
    output.addAudioTrack(source);
    output.setMetadataTags({ title: s.name || project.name, date: new Date() });
    await output.start();
    const lead = await encoderDelay(f.codec, { sampleRate, numberOfChannels: channels });
    const pushAudio = createPlanarAudioPusher(source, sampleRate, lead);
    for await (const chunk of mixChunks(project, library, { end: duration, sampleRate, channels, signal, onProgress: report, onSkip: rejectSkippedAudio })) {
      checkAbort(signal);
      await pushAudio(chunk.channels, chunk.frames);
      await yieldToEventLoop();
    }
    source.close();
    checkAbort(signal);
    await output.finalize();
    checkAbort(signal);
    return result(await sink.result(f.mime));
  } catch (err) {
    if (output.state !== 'finalized' && output.state !== 'canceled') await output.cancel().catch(() => {});
    await sink.discard();
    throw err;
  }
}
