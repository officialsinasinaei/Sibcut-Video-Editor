/**
 * Pure export specification: format/codec catalogs, presets, browser capability
 * probing, bitrates, output sizes, size estimation, and error messages.
 * Shared cleanly between WebCodecs Export Engine, FFmpeg Export Engine, and UI.
 */
import { canEncodeVideo, canEncodeAudio } from 'mediabunny';
import { US } from '../lib/time.js';

/* Choices --------------------------------------------------------------------- */

export const RESOLUTIONS = [
  { value: 480, label: '480p' },
  { value: 720, label: '720p' },
  { value: 1080, label: '1080p' },
  { value: 1440, label: '2K' },
  { value: 2160, label: '4K' },
];

export const FRAME_RATES = [24, 25, 30, 50, 60];

export const BITRATE_LEVELS = [
  { value: 'small', label: 'Smaller file' },
  { value: 'balanced', label: 'Balanced' },
  { value: 'high', label: 'High quality' },
  { value: 'custom', label: 'Custom' },
];

export const QUALITY_MODES = [
  { value: 'crf', label: 'Constant Quality (CRF)' },
  { value: 'bitrate', label: 'Target Bitrate' },
  { value: 'lossless', label: 'Lossless' },
];

export const SPEED_PRESETS = [
  { value: 'fastest', label: 'Fastest' },
  { value: 'balanced', label: 'Balanced' },
  { value: 'max', label: 'Max Quality' },
];

export const BIT_DEPTHS = [
  { value: 8, label: '8-bit' },
  { value: 10, label: '10-bit' },
];

export const ENCODER_BACKENDS = [
  { value: 'auto', label: 'Auto' },
  { value: 'webcodecs', label: 'WebCodecs GPU' },
  { value: 'ffmpeg_hw', label: 'FFmpeg Hardware' },
  { value: 'ffmpeg_sw', label: 'FFmpeg Software' },
];

export const EXPORT_PRESETS = [
  {
    id: 'best_fastest',
    label: 'Best & Fastest',
    description: 'Native resolution & FPS, MP4 / H.264',
    nativeResolution: true,
    nativeFps: true,
    settings: {
      format: 'mp4',
      codec: 'avc',
      qualityMode: 'bitrate',
      bitrate: 'balanced',
      speedPreset: 'fastest',
      bitDepth: 8,
      encoderBackend: 'auto',
    },
  },
  {
    id: 'high_quality_4k',
    label: '4K / High Quality',
    description: '4K, constant quality (CRF), HEVC',
    settings: {
      resolution: 2160,
      format: 'mp4',
      codec: 'hevc',
      qualityMode: 'crf',
      crf: 18,
      bitrate: 'high',
      speedPreset: 'balanced',
      bitDepth: 8,
      encoderBackend: 'auto',
    },
  },
  {
    id: 'small_web',
    label: 'Small File / Web Share',
    description: 'Compact MP4 / H.264 for fast sharing',
    settings: {
      format: 'mp4',
      codec: 'avc',
      qualityMode: 'bitrate',
      bitrate: 'small',
      speedPreset: 'balanced',
      bitDepth: 8,
      encoderBackend: 'auto',
    },
  },
  {
    id: 'pro_master',
    label: 'Pro / Studio Master',
    description: 'MOV / ProRes 422 / 10-bit',
    settings: {
      format: 'mov',
      codec: 'prores',
      qualityMode: 'crf',
      speedPreset: 'max',
      bitDepth: 10,
      encoderBackend: 'auto',
    },
  },
];

export const VIDEO_CODECS = [
  { value: 'avc', label: 'H.264' },
  { value: 'hevc', label: 'HEVC' },
  { value: 'vp9', label: 'VP9' },
  { value: 'av1', label: 'AV1' },
  { value: 'prores', label: 'ProRes 422' },
  { value: 'prores_hq', label: 'ProRes 422 HQ' },
];

/** Containers and the codecs each one carries in this app, most compatible first. */
export const CONTAINERS = {
  mp4: { label: 'MP4', ext: 'mp4', mime: 'video/mp4', video: ['avc', 'hevc', 'av1'], audio: ['aac', 'opus'] },
  mov: { label: 'MOV', ext: 'mov', mime: 'video/quicktime', video: ['avc', 'hevc', 'prores', 'prores_hq'], audio: ['aac'] },
  webm: { label: 'WebM', ext: 'webm', mime: 'video/webm', video: ['vp9', 'av1'], audio: ['opus'] },
  mkv: { label: 'MKV', ext: 'mkv', mime: 'video/x-matroska', video: ['avc', 'hevc', 'vp9', 'av1'], audio: ['aac', 'opus', 'flac'] },
};

/** Audio-only formats; codec null means our own WAV writer. */
export const AUDIO_FORMATS = {
  wav: { label: 'WAV', ext: 'wav', mime: 'audio/wav', codec: null },
  m4a: { label: 'M4A (AAC)', ext: 'm4a', mime: 'audio/mp4', codec: 'aac' },
  ogg: { label: 'OGG (Opus)', ext: 'ogg', mime: 'audio/ogg', codec: 'opus' },
  flac: { label: 'FLAC', ext: 'flac', mime: 'audio/flac', codec: 'flac' },
};

/** Longest sound a WAV export holds: its header counts bytes in 32 bits (4 GB, about 6.2 h of 48 kHz stereo). */
export const WAV_MAX_US = Math.floor(((Math.floor((0xffffffff - 36) / 4) - 1) / 48000) * 1e6);
export const WAV_TOO_LONG = 'A WAV file can hold at most about 6 hours of sound. Choose M4A or OGG, or export a shorter part.';

/** Default container for a codec (when the codec is chosen first). */
export const CODEC_HOME = { avc: 'mp4', hevc: 'mp4', av1: 'mp4', vp9: 'webm', prores: 'mov', prores_hq: 'mov' };

/** Rough compression efficiency relative to H.264 at equal visual quality. */
const CODEC_EFFICIENCY = { avc: 1, hevc: 0.6, vp9: 0.65, av1: 0.5, prores: 14.5, prores_hq: 22 };
const LOSSLESS_EFFICIENCY = { avc: 1, hevc: 0.85, vp9: 0.85, av1: 0.75 };
const LEVEL_FACTOR = { small: 0.5, balanced: 1, high: 2 };
/** H.264 bits per pixel at 30 fps for the Balanced level (1080p30 is about 10 Mbps). */
const BASE_BPP = 0.16;
/** Rough H.264 lossless bits per pixel at 30 fps (1080p30 8-bit is about 100 Mbps). */
const LOSSLESS_BPP = 1.6;
/** Reference CRF value that matches the Balanced baseline bitrate (every -6 CRF ~2x bitrate). */
const REF_CRF = 20;
const PRO_AUDIO_PCM24_BPS = 48000 * 2 * 3 * 8;
const FLAC_ESTIMATE_BPS = 48000 * 2 * 2 * 8 * 0.6;

export const AUDIO_BITRATE = { aac: 192_000, opus: 160_000 };

export const PEOPLE_TOOLS_FAILED = "The people tools this video uses (background removal, retouch or body effects) couldn't load. Check your connection and try again.";

export const DEFAULT_SETTINGS = Object.freeze({
  name: '',
  destination: 'device',
  preset: 'best_fastest',
  video: true,
  resolution: 1080,
  bitrate: 'balanced',
  customMbps: 12,
  codec: 'avc',
  format: 'mp4',
  fps: 30,
  includeAudio: true,
  audio: false,
  audioFormat: 'wav',
  qualityMode: 'bitrate',
  crf: 20,
  speedPreset: 'balanced',
  bitDepth: 8,
  encoderBackend: 'auto',
});

/* Pure helpers ---------------------------------------------------------------- */

export const even = (n) => Math.max(2, Math.round(n / 2) * 2);

/** Output pixel size: project aspect, short side = resolution, even dimensions. */
export function outputSize(projW, projH, resolution) {
  const k = resolution / Math.min(projW, projH);
  return { width: even(projW * k), height: even(projH * k) };
}

/** Video bitrate in bits per second for a preset level, custom Mbps, CRF, lossless, or ProRes profile. */
export function videoBitrate({
  width,
  height,
  fps,
  codec = 'avc',
  level = 'balanced',
  customMbps = 12,
  qualityMode = 'bitrate',
  crf = 20,
  bitDepth = 8,
}) {
  const isProres = codec === 'prores' || codec === 'prores_hq';
  if (isProres) {
    // ProRes uses fixed intra-frame profiles independent of bitrate level, CRF, or custom target.
    const bps = width * height * 30 * BASE_BPP * (fps / 30) * CODEC_EFFICIENCY[codec];
    return Math.max(200_000, Math.round(bps / 1000) * 1000);
  }
  const tenBit = Number(bitDepth) === 10;
  if (qualityMode === 'lossless') {
    const bitDepthFactor = tenBit ? 1.25 : 1;
    const bps = width * height * 30 * LOSSLESS_BPP * (fps / 30) * (LOSSLESS_EFFICIENCY[codec] ?? 1) * bitDepthFactor;
    return Math.max(200_000, Math.round(bps / 1000) * 1000);
  }
  if (qualityMode === 'crf') {
    const q = Math.min(63, Math.max(0, Number.isFinite(Number(crf)) ? Number(crf) : REF_CRF));
    const crfFactor = 2 ** ((REF_CRF - q) / 6);
    const fpsFactor = (fps / 30) ** 0.7;
    const bitDepthFactor = tenBit ? 1.15 : 1;
    const bps = width * height * 30 * BASE_BPP * fpsFactor * (CODEC_EFFICIENCY[codec] ?? 1) * crfFactor * bitDepthFactor;
    return Math.max(200_000, Math.round(bps / 1000) * 1000);
  }
  if (level === 'custom') return Math.max(100_000, Math.round(customMbps * 1e6));
  const fpsFactor = (fps / 30) ** 0.7;
  const bitDepthFactor = tenBit ? 1.15 : 1;
  const bps = width * height * 30 * BASE_BPP * fpsFactor * (CODEC_EFFICIENCY[codec] ?? 1) * (LEVEL_FACTOR[level] ?? 1) * bitDepthFactor;
  return Math.max(200_000, Math.round(bps / 1000) * 1000);
}

/** Number of output frames for a duration: those whose time (frameTime) falls before its end, so a trailing partial frame counts. */
export function frameCount(durationUs, fps) {
  if (durationUs <= 0) return 0;
  let n = Math.max(1, Math.ceil((durationUs * fps) / US - 1e-6));
  // Frame times are rounded to whole microseconds: one may land on the end itself.
  while (n > 1 && frameTime(n - 1, fps) >= durationUs) n--;
  return n;
}

/** Timeline time (integer microseconds) of output frame i. */
export function frameTime(i, fps, start = 0) {
  return start + Math.round((i * US) / fps);
}

/** Estimated output size in bytes. */
export function estimateSize(settings, durationUs, { projW = 1920, projH = 1080 } = {}) {
  const sec = durationUs / US;
  let bytes = 0;
  if (settings.video) {
    const { width, height } = outputSize(projW, projH, settings.resolution);
    const mode = settings.qualityMode || 'bitrate';
    const isProres = settings.codec === 'prores' || settings.codec === 'prores_hq';
    const v = videoBitrate({
      width,
      height,
      fps: settings.fps,
      codec: settings.codec,
      level: settings.bitrate,
      customMbps: settings.customMbps,
      qualityMode: mode,
      crf: settings.crf,
      bitDepth: settings.bitDepth,
    });
    let a = 0;
    if (settings.includeAudio) {
      if (isProres) a = PRO_AUDIO_PCM24_BPS;
      else if (settings.format === 'mkv' && mode === 'lossless') a = FLAC_ESTIMATE_BPS;
      else a = AUDIO_BITRATE[audioCodecFor(settings.format)] || 0;
    }
    // Variable bitrate lands a little under target on most footage; container overhead adds about 1%.
    const vbrFactor = !isProres && mode === 'bitrate' ? 0.95 : 1;
    bytes += ((v * vbrFactor + a) * sec) / 8 * 1.01;
  }
  if (settings.audio) {
    const f = AUDIO_FORMATS[settings.audioFormat];
    if (!f?.codec) bytes += 44 + Math.round(sec * 48000) * 2 * 2;
    else if (f.codec === 'flac') bytes += (FLAC_ESTIMATE_BPS * sec) / 8;
    else bytes += (AUDIO_BITRATE[f.codec] * sec) / 8 * 1.02;
  }
  return Math.round(bytes);
}

/** Audio codec used inside a video container. */
export function audioCodecFor(format, encodableAudio) {
  const list = CONTAINERS[format]?.audio || [];
  if (!encodableAudio) return list[0] || null;
  return list.find((c) => encodableAudio.includes(c)) || null;
}

/** Quality modes supported by a capability object, or null when unrestricted. */
export function supportedQualityModes(caps) {
  if (!caps) return null;
  if (Array.isArray(caps.qualityModes)) return caps.qualityModes;
  const webcodecsOnly = !caps.encoders?.length
    && !caps.tenBitCodecs
    && !caps.video?.includes('prores')
    && !caps.video?.includes('prores_hq');
  return webcodecsOnly ? ['bitrate'] : null;
}

/**
 * Make codec and format agree and only use encodable codecs. changed says
 * which one the user just picked ('codec' or 'format'); the other one adapts.
 * caps = { video: [codec], audio: [codec] } from detectCapabilities().
 */
export function reconcile(settings, caps, changed = 'format') {
  const s = { ...settings };
  const prevCodec = s.codec;
  const prevFormat = s.format;
  const prevQualityMode = s.qualityMode;
  const prevBitDepth = s.bitDepth;
  const can = (c) => !caps || caps.video.includes(c);
  if (!CONTAINERS[s.format]) s.format = 'mp4';
  if (changed === 'codec' && can(s.codec) && !CONTAINERS[s.format].video.includes(s.codec)) {
    s.format = CODEC_HOME[s.codec] || Object.keys(CONTAINERS).find((f) => CONTAINERS[f].video.includes(s.codec)) || s.format;
  }
  if (!CONTAINERS[s.format].video.includes(s.codec) || !can(s.codec)) {
    const inFormat = CONTAINERS[s.format].video.find(can);
    if (inFormat) s.codec = inFormat;
    else {
      // Nothing encodable in this container: move to the first one that works.
      for (const [f, info] of Object.entries(CONTAINERS)) {
        const c = info.video.find(can);
        if (c) {
          s.format = f;
          s.codec = c;
          break;
        }
      }
    }
  }
  if (caps && !caps.audioFormats?.includes(s.audioFormat)) s.audioFormat = caps.audioFormats?.[0] || 'wav';
  const allowedQualityModes = supportedQualityModes(caps);
  if (allowedQualityModes && s.qualityMode && !allowedQualityModes.includes(s.qualityMode)) {
    s.qualityMode = allowedQualityModes.includes('bitrate') ? 'bitrate' : (allowedQualityModes[0] || 'bitrate');
  }
  if (s.codec === 'prores' || s.codec === 'prores_hq') {
    s.bitDepth = 10;
  } else if (s.bitDepth !== undefined) {
    s.bitDepth = Number(s.bitDepth) === 10 ? 10 : 8;
    const noTenBit = caps && (
      Array.isArray(caps.tenBitCodecs)
        ? !caps.tenBitCodecs.includes(s.codec)
        : (allowedQualityModes ? !allowedQualityModes.includes('crf') : false)
    );
    if (s.bitDepth === 10 && noTenBit) {
      s.bitDepth = 8;
    }
  }
  if (
    s.preset &&
    s.preset !== 'custom' &&
    (s.codec !== prevCodec || s.format !== prevFormat || s.qualityMode !== prevQualityMode || s.bitDepth !== prevBitDepth)
  ) {
    s.preset = 'custom';
  }
  return s;
}

/** Codecs the browser can actually encode for the chosen size. */
export async function detectCapabilities({ width = 1920, height = 1080, fps = 30 } = {}) {
  const video = [];
  await Promise.all(VIDEO_CODECS.map(async ({ value }) => {
    const bitrate = videoBitrate({ width, height, fps, codec: value });
    const ok = await canEncodeVideo(value, { width, height, bitrate, frameRate: fps }).catch(() => false);
    if (ok) video.push(value);
  }));
  const audio = [];
  await Promise.all(['aac', 'opus', 'flac'].map(async (codec) => {
    const ok = await canEncodeAudio(codec, { numberOfChannels: 2, sampleRate: 48000, bitrate: AUDIO_BITRATE[codec] || 128_000 }).catch(() => false);
    if (ok) audio.push(codec);
  }));
  const order = (list, ref) => ref.filter((c) => list.includes(c));
  const audioFormats = Object.entries(AUDIO_FORMATS).filter(([, f]) => !f.codec || audio.includes(f.codec)).map(([k]) => k);
  return {
    video: order(video, VIDEO_CODECS.map((c) => c.value)),
    audio: order(audio, ['aac', 'opus', 'flac']),
    audioFormats,
    qualityModes: ['bitrate'],
  };
}

/** File-system safe base name. */
export function safeFileName(name, fallback = 'Untitled') {
  const s = String(name || '').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-').replace(/\s+/g, ' ').trim().replace(/^\.+/, '');
  return (s || fallback).slice(0, 120);
}

export function formatBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '0 KB';
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(n < 10 * 1024 ** 2 ? 1 : 0)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

/** Human readable message for an export failure. */
export function describeError(err, settings = {}) {
  if (err?.name === 'AbortError') return 'Export canceled.';
  const msg = String(err?.message || err || '');
  const codec = VIDEO_CODECS.find((c) => c.value === settings.codec)?.label || settings.codec;
  if (err instanceof RangeError || /out of memory|allocation|array buffer/i.test(msg) || err?.name === 'QuotaExceededError') {
    return 'The export ran out of memory or storage space. Try a lower resolution, a shorter project, or free up disk space.';
  }
  if (/not supported|unsupported|NotSupportedError|EncodingError|configure/i.test(msg) || err?.name === 'NotSupportedError') {
    return `This browser could not encode ${codec || 'the video'} at this resolution. Try H.264, a lower resolution or another format.`;
  }
  if (/WebGL/i.test(msg)) return 'The graphics context was lost or WebGL2 is unavailable, so frames could not be rendered.';
  if (/decod/i.test(msg)) return `A media file could not be decoded: ${msg}`;
  return msg ? `Export failed: ${msg}` : 'Export failed for an unknown reason.';
}
