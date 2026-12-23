/**
 * Hybrid Export Engine coordinator:
 * Routes Auto exports between GPU-direct WebCodecs and native FFmpeg,
 * handles automatic fallback (WebCodecs -> FFmpeg Hardware -> FFmpeg Software)
 * on encoder init failure, pauses active timeline preview playback, and
 * propagates instant AbortSignal cancellation across both engines.
 */
import { detectCapabilities, exportProject } from './exporter.js';
import { detectFfmpegCapabilities, exportWithFfmpeg } from './ffmpeg-exporter.js';

const FFMPEG_ONLY_CODECS = new Set(['prores', 'prores_hq']);
const FFMPEG_ONLY_FORMATS = new Set(['mkv']);
const FFMPEG_ONLY_QUALITY_MODES = new Set(['crf', 'lossless']);

/**
 * Determine the preferred export backend ('webcodecs' | 'ffmpeg_hw' | 'ffmpeg_sw')
 * for the given export settings and detected capabilities.
 */
export function routeExportBackend(settings = {}, capabilities = {}) {
  const backendPref = settings.encoderBackend || 'auto';
  const ffmpegCaps = capabilities.ffmpeg;
  const hasFfmpegHw = Boolean(ffmpegCaps?.hardware?.length);
  const preferredFfmpeg = hasFfmpegHw ? 'ffmpeg_hw' : 'ffmpeg_sw';

  if (backendPref === 'webcodecs') return 'webcodecs';
  if (backendPref === 'ffmpeg_hw') return 'ffmpeg_hw';
  if (backendPref === 'ffmpeg_sw') return 'ffmpeg_sw';
  if (backendPref === 'ffmpeg') return preferredFfmpeg;

  const needsFfmpeg =
    FFMPEG_ONLY_QUALITY_MODES.has(settings.qualityMode) ||
    Number(settings.bitDepth) === 10 ||
    FFMPEG_ONLY_CODECS.has(settings.codec) ||
    FFMPEG_ONLY_FORMATS.has(settings.format);

  if (needsFfmpeg) return preferredFfmpeg;
  if (capabilities.webcodecs === false) return preferredFfmpeg;
  return 'webcodecs';
}

function pausePlayerIfPlaying(player) {
  if (player && player.playing && typeof player.pause === 'function') {
    player.pause();
  }
}

async function resolveCapabilities(capabilities) {
  if (capabilities) return capabilities;
  const [wcCaps, ffmpegCaps] = await Promise.all([
    detectCapabilities().catch(() => null),
    detectFfmpegCapabilities().catch(() => null),
  ]);
  return {
    webcodecs: Boolean(wcCaps?.video?.length),
    ffmpeg: ffmpegCaps ? { available: true, ...ffmpegCaps } : { available: false, hardware: [] },
  };
}

function formatEncoderName(backend, res, settings) {
  if (res?.encoder) return res.encoder;
  if (backend === 'webcodecs') {
    const codec = res?.codec || settings?.codec || 'avc';
    return res?.hardware ? `webcodecs-${codec}-hw` : `webcodecs-${codec}`;
  }
  return backend;
}

const NON_RETRYABLE_CODES = new Set([
  'EACCES',
  'ENOENT',
  'EPERM',
  'EROFS',
  'ENOSPC',
  'EISDIR',
  'ENOTDIR',
  'ENAMETOOLONG',
]);

const NON_RETRYABLE_RE =
  /timeline is empty|offline|decodable audio|Output file path|Disk is full|Unknown format|cannot go in|WAV file can hold|People tools|WebGL2 is unavailable|\b(EACCES|ENOENT|EPERM|EROFS|ENOSPC|EISDIR|ENOTDIR|ENAMETOOLONG)\b|read-only|permission denied|access is denied|no space left|does not exist|no such file or directory/i;

function isFallbackEligible(err, signal, framesDone) {
  if (signal?.aborted || err?.name === 'AbortError') return false;
  if (framesDone > 0) return false;
  if (err?.code && NON_RETRYABLE_CODES.has(String(err.code).toUpperCase())) return false;
  const msg = err?.message || String(err || '');
  return !NON_RETRYABLE_RE.test(msg);
}

function buildFallbackChain(initialBackend, settings, caps) {
  const pref = settings.encoderBackend || 'auto';
  if (pref !== 'auto' && pref !== 'ffmpeg') {
    return [initialBackend];
  }
  const hasFfmpeg = caps.ffmpeg?.available !== false;
  const hasFfmpegHw = Boolean(caps.ffmpeg?.hardware?.length);

  if (initialBackend === 'webcodecs') {
    const chain = ['webcodecs'];
    if (hasFfmpeg && hasFfmpegHw) chain.push('ffmpeg_hw');
    if (hasFfmpeg) chain.push('ffmpeg_sw');
    return chain;
  }
  if (initialBackend === 'ffmpeg_hw') {
    return ['ffmpeg_hw', 'ffmpeg_sw'];
  }
  return [initialBackend];
}

/**
 * Execute an export using the hybrid Export Engine lifecycle:
 * pauses active preview playback, routes Auto exports, falls back on encoder init
 * failure, and propagates AbortSignal immediately.
 */
export async function exportHybrid(
  project,
  library,
  settings = {},
  { kind = 'video', outputPath, player, onProgress, onFallback, signal, capabilities } = {},
) {
  pausePlayerIfPlaying(player);
  try {
    if (signal?.aborted) {
      throw new DOMException('Export canceled', 'AbortError');
    }

    const caps = await resolveCapabilities(capabilities);
    const initialBackend = routeExportBackend(settings, caps);
    const chain = buildFallbackChain(initialBackend, settings, caps);

    let lastError;
    for (let i = 0; i < chain.length; i++) {
      const backend = chain[i];
      let framesDone = 0;
      const wrappedProgress = onProgress
        ? (p) => {
            if (p?.phase === 'video' && p.done > 0) framesDone = p.done;
            onProgress(p);
          }
        : (p) => {
            if (p?.phase === 'video' && p.done > 0) framesDone = p.done;
          };

      try {
        const res = backend === 'webcodecs'
          ? await exportProject(project, library, settings, { kind, outputPath, onProgress: wrappedProgress, signal })
          : await exportWithFfmpeg(project, library, { ...settings, encoderBackend: backend }, { kind, outputPath, onProgress: wrappedProgress, signal });

        if (signal?.aborted) {
          await (res?.discard ? res.discard() : res?.release?.())?.catch?.(() => {});
          throw new DOMException('Export canceled', 'AbortError');
        }

        return {
          ...res,
          backend,
          encoder: formatEncoderName(backend, res, settings),
        };
      } catch (err) {
        lastError = err;
        const nextBackend = chain[i + 1];
        if (!nextBackend || !isFallbackEligible(err, signal, framesDone)) {
          throw err;
        }
        onFallback?.({
          from: backend,
          to: nextBackend,
          reason: err?.message || String(err),
          error: err,
        });
      }
    }
    throw lastError;
  } finally {
    pausePlayerIfPlaying(player);
  }
}
