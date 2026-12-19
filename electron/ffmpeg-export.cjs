const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');

const HARDWARE_PROBE_ORDER = [
  'h264_nvenc',
  'hevc_nvenc',
  'h264_amf',
  'hevc_amf',
  'h264_qsv',
  'hevc_qsv',
  'av1_nvenc',
  'av1_amf',
  'av1_qsv',
];

const SOFTWARE_VIDEO_ENCODERS = [
  'libx264',
  'libx265',
  'libvpx-vp9',
  'libsvtav1',
  'libaom-av1',
  'prores_ks',
];

const CODEC_PREFERENCES = {
  avc: ['h264_nvenc', 'h264_amf', 'h264_qsv', 'libx264'],
  hevc: ['hevc_nvenc', 'hevc_amf', 'hevc_qsv', 'libx265'],
  vp9: ['vp9_qsv', 'libvpx-vp9'],
  av1: ['av1_nvenc', 'av1_amf', 'av1_qsv', 'libsvtav1', 'libaom-av1'],
  prores: ['prores_ks'],
  prores_hq: ['prores_ks'],
};

// Alpha-only codecs, kept out of CODEC_PREFERENCES so capability probing (and
// the Export dialog codec list) is unchanged. Used by Render in place.
const ALPHA_CODEC_PREFERENCES = {
  prores_4444: ['prores_ks'],
};

// VP9 alpha (yuva420p) is only produced by software libvpx; vp9_qsv drops alpha.
const VP9_ALPHA_ENCODER = 'libvpx-vp9';

function isProresCodec(codec) {
  return codec === 'prores' || codec === 'prores_hq' || codec === 'prores_4444';
}

const AUDIO_FORMAT_FILTERS = {
  wav: { name: 'WAV Audio', extensions: ['wav'] },
  m4a: { name: 'M4A Audio', extensions: ['m4a'] },
  ogg: { name: 'OGG Audio', extensions: ['ogg'] },
  flac: { name: 'FLAC Audio', extensions: ['flac'] },
};

const VIDEO_FORMAT_FILTERS = {
  mp4: { name: 'MP4 Video', extensions: ['mp4'] },
  mov: { name: 'QuickTime Movie', extensions: ['mov'] },
  webm: { name: 'WebM Video', extensions: ['webm'] },
  mkv: { name: 'Matroska Video', extensions: ['mkv'] },
  gif: { name: 'Animated GIF', extensions: ['gif'] },
};

function isHardwareEncoder(encoder) {
  return /_(nvenc|amf|qsv)$/i.test(String(encoder || ''));
}

function resolveFfmpegPath({ isPackaged = false, resourcesPath = process.resourcesPath } = {}) {
  if (process.env.SIBCUT_FFMPEG_PATH && fs.existsSync(process.env.SIBCUT_FFMPEG_PATH)) {
    return process.env.SIBCUT_FFMPEG_PATH;
  }
  if (isPackaged && resourcesPath) {
    const packagedPath = path.join(resourcesPath, 'ffmpeg', 'ffmpeg.exe');
    if (fs.existsSync(packagedPath)) return packagedPath;
  }
  const devPath = path.resolve(__dirname, '..', 'build', 'ffmpeg', 'ffmpeg.exe');
  if (fs.existsSync(devPath)) return devPath;
  return 'ffmpeg';
}

function selectVideoEncoder(codec, availableEncoders, { bitDepth = 8, tenBitEncoders = null, encoderBackend = 'auto', alpha = false } = {}) {
  const set = availableEncoders ? new Set(availableEncoders) : null;
  if (alpha && codec === 'vp9') {
    if (set && !set.has(VP9_ALPHA_ENCODER)) {
      throw new Error('VP9 with alpha needs the libvpx-vp9 software encoder, which this FFmpeg build lacks');
    }
    return { encoder: VP9_ALPHA_ENCODER, hardware: false };
  }
  const prefs = CODEC_PREFERENCES[codec] || ALPHA_CODEC_PREFERENCES[codec] || CODEC_PREFERENCES.avc;
  let candidates = set ? prefs.filter((enc) => set.has(enc)) : [...prefs];
  if (encoderBackend === 'ffmpeg_hw') {
    candidates = candidates.filter(isHardwareEncoder);
    if (!candidates.length) {
      throw new Error(`No hardware encoder available for ${codec}`);
    }
  } else if (encoderBackend === 'ffmpeg_sw') {
    candidates = candidates.filter((enc) => !isHardwareEncoder(enc));
    if (!candidates.length) {
      throw new Error(`No software encoder available for ${codec}`);
    }
  }
  if (Number(bitDepth) === 10 && Array.isArray(tenBitEncoders)) {
    const tenBitSet = new Set(tenBitEncoders);
    const tenBitMatch = candidates.find((enc) => tenBitSet.has(enc));
    if (tenBitMatch) {
      return { encoder: tenBitMatch, hardware: isHardwareEncoder(tenBitMatch) };
    }
  }
  const encoder = candidates[0] || prefs[prefs.length - 1];
  return { encoder, hardware: isHardwareEncoder(encoder) };
}

const ENCODER_FAMILY_ARGS = {
  x264_x265: {
    lossless: () => ['-crf', '0'],
    crf: (q) => ['-crf', String(q)],
    bitrate: (b) => ['-b:v', String(Math.round(b))],
    preset: {
      fastest: ['-preset', 'veryfast'],
      balanced: ['-preset', 'medium'],
      max: ['-preset', 'slow'],
    },
  },
  svtav1: {
    lossless: () => ['-crf', '0'],
    crf: (q) => ['-crf', String(q)],
    bitrate: (b) => ['-b:v', String(Math.round(b))],
    preset: {
      fastest: ['-preset', '10'],
      balanced: ['-preset', '6'],
      max: ['-preset', '4'],
    },
  },
  aom: {
    lossless: () => ['-crf', '0'],
    crf: (q) => ['-crf', String(q)],
    bitrate: (b) => ['-b:v', String(Math.round(b))],
    preset: {
      fastest: ['-cpu-used', '8'],
      balanced: ['-cpu-used', '4'],
      max: ['-cpu-used', '2'],
    },
  },
  vp9: {
    lossless: () => ['-lossless', '1', '-crf', '0', '-b:v', '0'],
    crf: (q) => ['-crf', String(q), '-b:v', '0'],
    bitrate: (b) => ['-b:v', String(Math.round(b))],
    preset: {
      fastest: ['-deadline', 'realtime', '-cpu-used', '4', '-row-mt', '1'],
      balanced: ['-deadline', 'good', '-cpu-used', '2', '-row-mt', '1'],
      max: ['-deadline', 'good', '-cpu-used', '0', '-row-mt', '1'],
    },
  },
  nvenc: {
    lossless: () => ['-rc', 'constqp', '-qp', '0'],
    crf: (q) => ['-rc', 'vbr', '-cq', String(q), '-b:v', '0'],
    bitrate: (b) => ['-b:v', String(Math.round(b)), '-rc', 'vbr'],
    preset: {
      fastest: ['-preset', 'p1'],
      balanced: ['-preset', 'p4'],
      max: ['-preset', 'p7'],
    },
  },
  qsv: {
    lossless: () => ['-qp', '0'],
    crf: (q) => ['-global_quality', String(q)],
    bitrate: (b) => ['-b:v', String(Math.round(b))],
    preset: {
      fastest: ['-preset', 'veryfast'],
      balanced: ['-preset', 'medium'],
      max: ['-preset', 'veryslow'],
    },
  },
  amf: {
    lossless: () => ['-rc', 'cqp', '-qp_i', '0', '-qp_p', '0'],
    crf: (q) => ['-rc', 'cqp', '-qp_i', String(q), '-qp_p', String(q)],
    bitrate: (b) => ['-b:v', String(Math.round(b))],
    preset: {
      fastest: ['-quality', 'speed'],
      balanced: ['-quality', 'balanced'],
      max: ['-quality', 'quality'],
    },
  },
  default: {
    lossless: () => ['-crf', '0'],
    crf: (q) => ['-crf', String(q)],
    bitrate: (b) => ['-b:v', String(Math.round(b))],
    preset: null,
  },
};

function resolveEncoderFamily(encoder) {
  if (encoder === 'libx264' || encoder === 'libx265') return 'x264_x265';
  if (encoder === 'libsvtav1') return 'svtav1';
  if (encoder === 'libaom-av1') return 'aom';
  if (encoder === 'libvpx-vp9') return 'vp9';
  if (/_nvenc$/i.test(encoder)) return 'nvenc';
  if (/_qsv$/i.test(encoder)) return 'qsv';
  if (/_amf$/i.test(encoder)) return 'amf';
  return 'default';
}

function resolveOutputPixelFormat(codec, encoder, bitDepth, alpha = false) {
  if (codec === 'prores_4444') return 'yuva444p10le';
  if (alpha && encoder === VP9_ALPHA_ENCODER) return 'yuva420p';
  if (codec === 'prores' || codec === 'prores_hq' || encoder === 'prores_ks') {
    return 'yuv422p10le';
  }
  if (Number(bitDepth) === 10) {
    return isHardwareEncoder(encoder) ? 'p010le' : 'yuv420p10le';
  }
  return 'yuv420p';
}

function appendEncoderRateAndPresetArgs(args, { encoder, codec, bitrate, qualityMode, crf, speedPreset, alpha = false }) {
  if (codec === 'prores_4444') {
    args.push('-profile:v', '4444', '-alpha_bits', '16');
    return;
  }
  if (codec === 'prores' || codec === 'prores_hq' || encoder === 'prores_ks') {
    args.push('-profile:v', codec === 'prores_hq' ? '3' : '2');
    return;
  }

  const family = ENCODER_FAMILY_ARGS[resolveEncoderFamily(encoder)] || ENCODER_FAMILY_ARGS.default;
  const presetKey = ['fastest', 'balanced', 'max'].includes(speedPreset) ? speedPreset : 'balanced';
  const q = Number.isFinite(Number(crf)) ? Math.round(Number(crf)) : 20;

  if (qualityMode === 'lossless') {
    args.push(...family.lossless());
  } else if (qualityMode === 'crf') {
    args.push(...family.crf(q));
  } else {
    args.push(...family.bitrate(bitrate));
  }

  const presetArgs = family.preset?.[presetKey];
  if (presetArgs) args.push(...presetArgs);
  // libvpx alt-ref frames break the alpha plane; disable them for alpha output.
  if (alpha && encoder === VP9_ALPHA_ENCODER) args.push('-auto-alt-ref', '0');
}

function buildFfmpegArgs(options) {
  const {
    kind = 'video',
    outputPath,
    width = 1920,
    height = 1080,
    fps = 30,
    codec = 'avc',
    format = 'mp4',
    bitrate = 10_000_000,
    qualityMode = 'bitrate',
    crf = 20,
    speedPreset = 'balanced',
    bitDepth = 8,
    encoderBackend = 'auto',
    pixelFormat = 'rgba',
    flipY = true,
    hasAudio = false,
    audioInput = null,
    audioFormat = 'wav',
    audioBitrate = null,
    audioChannels = null,
    audioSampleRate = null,
    gopSeconds = 2,
    sampleRate = 48000,
    channels = 2,
    availableEncoders = null,
    tenBitEncoders = null,
    encoder: forcedEncoder = null,
    loop = 0,
    title = '',
    alpha: alphaRequested = false,
  } = options || {};
  const alpha = Boolean(alphaRequested) && (codec === 'vp9' || codec === 'prores_4444');

  if (!outputPath) throw new Error('outputPath is required');

  if (kind === 'gif') {
    const gifFps = Math.max(1, Number(fps) || 12);
    const loopVal = loop === false || loop === null || Number(loop) < 0
      ? -1
      : (Number.isFinite(Number(loop)) && Number(loop) > 0 ? Math.round(Number(loop)) : 0);
    const vf = `${flipY ? 'vflip,' : ''}split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle`;
    return [
      '-y',
      '-hide_banner',
      '-loglevel', 'error',
      '-f', 'rawvideo',
      '-pix_fmt', pixelFormat,
      '-s', `${width}x${height}`,
      '-r', String(gifFps),
      '-i', 'pipe:0',
      '-vf', vf,
      '-loop', String(loopVal),
      '-an',
      outputPath,
    ];
  }

  if (kind === 'audio') {
    const args = [
      '-y',
      '-hide_banner',
      '-loglevel', 'error',
      '-f', 's16le',
      '-ar', String(sampleRate),
      '-ac', String(channels),
      '-i', 'pipe:0',
    ];
    if (audioFormat === 'wav') {
      args.push('-c:a', 'pcm_s16le');
    } else if (audioFormat === 'm4a') {
      args.push('-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart');
    } else if (audioFormat === 'ogg') {
      args.push('-c:a', 'libopus', '-b:a', '160k');
    } else if (audioFormat === 'flac') {
      args.push('-c:a', 'flac');
    } else {
      throw new Error(`Unsupported audio format: ${audioFormat}`);
    }
    if (title) args.push('-metadata', `title=${title}`);
    args.push(outputPath);
    return args;
  }

  const selected = forcedEncoder
    ? { encoder: forcedEncoder, hardware: isHardwareEncoder(forcedEncoder) }
    : selectVideoEncoder(codec, availableEncoders, { bitDepth, tenBitEncoders, encoderBackend, alpha });

  const args = [
    '-y',
    '-hide_banner',
    '-loglevel', 'error',
    '-f', 'rawvideo',
    '-pix_fmt', pixelFormat,
    '-s', `${width}x${height}`,
    '-r', String(fps),
    '-i', 'pipe:0',
  ];

  if (hasAudio && audioInput) {
    args.push('-i', audioInput);
  }

  const effectiveBitDepth = (
    Number(bitDepth) === 10 &&
    Array.isArray(tenBitEncoders) &&
    !tenBitEncoders.includes(selected.encoder)
  ) ? 8 : bitDepth;

  const outPixFmt = resolveOutputPixelFormat(codec, selected.encoder, effectiveBitDepth, alpha);
  const alphaOut = /^yuva/.test(outPixFmt);
  if (flipY) {
    args.push('-vf', `vflip,format=${outPixFmt}`);
    // Pin the encoder's pixel format so the alpha plane is never negotiated away.
    if (alphaOut) args.push('-pix_fmt', outPixFmt);
  } else {
    args.push('-pix_fmt', outPixFmt);
  }

  args.push('-c:v', selected.encoder);
  appendEncoderRateAndPresetArgs(args, {
    encoder: selected.encoder,
    codec,
    bitrate,
    qualityMode,
    crf,
    speedPreset,
    alpha: alphaOut,
  });

  if (!isProresCodec(codec)) {
    const gopSec = Number(gopSeconds) > 0 ? Number(gopSeconds) : 2;
    args.push('-g', String(Math.max(1, Math.round(fps * gopSec))));
  }

  if (hasAudio && audioInput) {
    if (audioChannels !== null && audioChannels !== undefined && Number(audioChannels) > 0) {
      args.push('-ac', String(Math.round(Number(audioChannels))));
    }
    if (audioSampleRate !== null && audioSampleRate !== undefined && Number(audioSampleRate) > 0) {
      args.push('-ar', String(Math.round(Number(audioSampleRate))));
    }
    if (isProresCodec(codec)) {
      args.push('-c:a', 'pcm_s24le');
    } else if (format === 'webm') {
      args.push('-c:a', 'libopus', '-b:a', audioBitrate || '160k');
    } else if (format === 'mkv' && qualityMode === 'lossless') {
      args.push('-c:a', 'flac');
    } else {
      args.push('-c:a', 'aac', '-b:a', audioBitrate || '192k');
    }
  } else {
    args.push('-an');
  }

  if (format === 'mp4' || format === 'mov') {
    args.push('-movflags', '+faststart');
  }

  if (title) args.push('-metadata', `title=${title}`);
  args.push(outputPath);
  return args;
}

function defaultExecFile(file, args, timeoutMs = 5000) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true }, (error, stdout, stderr) => {
      resolve({
        ok: !error,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
      });
    });
  });
}

const ENCODER_CACHE_VERSION = 1;

function getBinaryCacheKey(ffmpegPath) {
  if (!ffmpegPath || ffmpegPath === 'ffmpeg') return null;
  try {
    const stat = fs.statSync(ffmpegPath);
    if (!stat.isFile()) return null;
    return { ffmpegPath, size: stat.size, mtimeMs: stat.mtimeMs };
  } catch {
    return null;
  }
}

function cacheKeyMatches(entryKey, currentKey) {
  if (!entryKey || !currentKey) return false;
  return (
    entryKey.ffmpegPath === currentKey.ffmpegPath &&
    entryKey.size === currentKey.size &&
    entryKey.mtimeMs === currentKey.mtimeMs
  );
}

function isValidCachedCaps(caps) {
  return Boolean(
    caps &&
    typeof caps === 'object' &&
    caps.available === true &&
    Array.isArray(caps.encoders) &&
    Array.isArray(caps.hardware) &&
    Array.isArray(caps.software) &&
    Array.isArray(caps.codecs) &&
    Array.isArray(caps.tenBitEncoders) &&
    Array.isArray(caps.tenBitCodecs) &&
    Array.isArray(caps.audio) &&
    Array.isArray(caps.audioFormats) &&
    caps.encoderBitDepths &&
    typeof caps.encoderBitDepths === 'object',
  );
}

async function readEncoderCache(cacheFile, currentKey) {
  if (!cacheFile || !currentKey) return null;
  try {
    const raw = await fs.promises.readFile(cacheFile, 'utf8');
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      parsed.version !== ENCODER_CACHE_VERSION ||
      !cacheKeyMatches(parsed.key, currentKey) ||
      !isValidCachedCaps(parsed.caps)
    ) {
      return null;
    }
    return parsed.caps;
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      console.warn('[ffmpeg-export] Ignoring invalid encoder probe cache:', err?.message || err);
    }
    return null;
  }
}

async function writeEncoderCache(cacheFile, currentKey, caps) {
  if (!cacheFile || !currentKey || !isValidCachedCaps(caps)) return;
  const dir = path.dirname(cacheFile);
  const tmpFile = `${cacheFile}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.promises.mkdir(dir, { recursive: true });
    const payload = JSON.stringify({ version: ENCODER_CACHE_VERSION, key: currentKey, caps });
    await fs.promises.writeFile(tmpFile, payload, 'utf8');
    await fs.promises.rename(tmpFile, cacheFile);
  } catch (err) {
    await fs.promises.unlink(tmpFile).catch(() => {});
    console.warn('[ffmpeg-export] Failed to write encoder probe cache:', err?.message || err);
  }
}

async function probeEncoders(ffmpegPath, execFn = defaultExecFile, { cacheFile = null, forceRefresh = false } = {}) {
  const cacheKey = cacheFile ? getBinaryCacheKey(ffmpegPath) : null;
  if (cacheFile && cacheKey && !forceRefresh) {
    const hit = await readEncoderCache(cacheFile, cacheKey);
    if (hit) return hit;
  }

  const listRes = await execFn(ffmpegPath, ['-hide_banner', '-encoders'], 5000);
  if (!listRes.ok) {
    return {
      available: false,
      ffmpegPath,
      hardware: [],
      software: [],
      encoders: [],
      codecs: [],
      tenBitEncoders: [],
      tenBitCodecs: [],
      encoderBitDepths: {},
      audio: [],
      audioFormats: ['wav'],
    };
  }

  const encoderText = listRes.stdout;
  const listed = new Set();
  for (const name of [...HARDWARE_PROBE_ORDER, ...SOFTWARE_VIDEO_ENCODERS, 'aac', 'libopus', 'flac']) {
    if (new RegExp(`\\b${name}\\b`).test(encoderText)) {
      listed.add(name);
    }
  }

  const hardwareResults = await Promise.all(
    HARDWARE_PROBE_ORDER.filter((hw) => listed.has(hw)).map(async (hw) => {
      const testRes = await execFn(ffmpegPath, [
        '-hide_banner',
        '-loglevel', 'error',
        '-f', 'lavfi',
        '-i', 'color=c=black:s=256x256:d=0.04',
        '-frames:v', '1',
        '-c:v', hw,
        '-f', 'null',
        '-',
      ], 5000);
      return testRes.ok ? hw : null;
    }),
  );
  const hardware = hardwareResults.filter(Boolean);

  const software = SOFTWARE_VIDEO_ENCODERS.filter((sw) => listed.has(sw));
  const encoders = [...hardware, ...software];

  const tenBitResults = await Promise.all(
    encoders.map(async (enc) => {
      const tenBitPixFmt = enc === 'prores_ks'
        ? 'yuv422p10le'
        : isHardwareEncoder(enc) ? 'p010le' : 'yuv420p10le';
      const helpRes = await execFn(ffmpegPath, ['-hide_banner', '-h', `encoder=${enc}`], 5000);
      if (helpRes.ok) {
        const match = /Supported pixel formats:\s*([^\r\n]+)/i.exec(helpRes.stdout || '');
        if (match && !/\b(p010le|yuv420p10le|yuv422p10le)\b/.test(match[1])) {
          return null;
        }
      }
      const testRes = await execFn(ffmpegPath, [
        '-hide_banner',
        '-loglevel', 'error',
        '-f', 'lavfi',
        '-i', 'color=c=black:s=256x256:d=0.04',
        '-frames:v', '1',
        '-pix_fmt', tenBitPixFmt,
        '-c:v', enc,
        '-f', 'null',
        '-',
      ], 5000);
      return testRes.ok ? enc : null;
    }),
  );
  const tenBitEncoders = tenBitResults.filter(Boolean);
  const tenBitSet = new Set(tenBitEncoders);
  const encoderBitDepths = {};
  for (const enc of encoders) {
    if (enc === 'prores_ks') {
      encoderBitDepths[enc] = tenBitSet.has(enc) ? [10] : [];
    } else {
      encoderBitDepths[enc] = tenBitSet.has(enc) ? [8, 10] : [8];
    }
  }

  const codecs = Object.keys(CODEC_PREFERENCES).filter((c) =>
    CODEC_PREFERENCES[c].some((enc) => encoders.includes(enc)),
  );
  const tenBitCodecs = Object.keys(CODEC_PREFERENCES).filter((c) =>
    CODEC_PREFERENCES[c].some((enc) => tenBitSet.has(enc)),
  );

  const audio = [];
  if (listed.has('aac')) audio.push('aac');
  if (listed.has('libopus')) audio.push('opus');
  if (listed.has('flac')) audio.push('flac');

  const audioFormats = ['wav'];
  if (audio.includes('aac')) audioFormats.push('m4a');
  if (audio.includes('opus')) audioFormats.push('ogg');
  if (audio.includes('flac')) audioFormats.push('flac');

  const caps = {
    available: true,
    ffmpegPath,
    hardware,
    software,
    encoders,
    codecs,
    tenBitEncoders,
    tenBitCodecs,
    encoderBitDepths,
    audio,
    audioFormats,
  };
  if (cacheFile && cacheKey) {
    await writeEncoderCache(cacheFile, cacheKey, caps);
  }
  return caps;
}

function writeWithBackpressure(stream, chunk) {
  return new Promise((resolve, reject) => {
    if (!stream || stream.destroyed || stream.writableEnded) {
      reject(new Error('FFmpeg pipe is closed'));
      return;
    }
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const cleanup = () => {
      stream.removeListener('error', onError);
      stream.removeListener('drain', onDrain);
    };
    stream.once('error', onError);
    const ok = stream.write(buf);
    if (ok) {
      cleanup();
      resolve();
    } else {
      stream.once('drain', onDrain);
    }
  });
}

function buildWavHeader(dataBytes, sampleRate = 48000, channels = 2) {
  const buf = Buffer.alloc(44);
  const blockAlign = channels * 2;
  const byteRate = sampleRate * blockAlign;
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVEfmt ', 8, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

function endStream(stream) {
  return new Promise((resolve) => {
    if (!stream || stream.destroyed || stream.writableEnded) {
      resolve();
      return;
    }
    stream.end(() => resolve());
  });
}

function createExportManager({
  app,
  dialog,
  BrowserWindow,
  spawnFn = spawn,
  execFn = defaultExecFile,
  cacheFile,
} = {}) {
  const sessions = new Map();
  let cachedCaps = null;
  let seq = 0;

  const resolvedCacheFile = cacheFile !== undefined
    ? cacheFile
    : (app?.getPath ? path.join(app.getPath('userData'), 'cache', 'ffmpeg-encoders.json') : null);

  const getFfmpegPath = () => resolveFfmpegPath({
    isPackaged: Boolean(app?.isPackaged),
    resourcesPath: process.resourcesPath,
  });

  async function getCapabilities(forceRefresh = false) {
    if (cachedCaps && !forceRefresh) return cachedCaps;
    cachedCaps = await probeEncoders(getFfmpegPath(), execFn, {
      cacheFile: resolvedCacheFile,
      forceRefresh,
    });
    return cachedCaps;
  }

  function safeSetProgress(win, value) {
    if (win && !win.isDestroyed() && typeof win.setProgressBar === 'function') {
      win.setProgressBar(value);
    }
  }

  async function showSaveDialog(win, options = {}) {
    const { kind = 'video', format = 'mp4', audioFormat = 'wav', defaultName = 'Untitled' } = options;
    const filter = kind === 'audio'
      ? (AUDIO_FORMAT_FILTERS[audioFormat] || AUDIO_FORMAT_FILTERS.wav)
      : kind === 'gif'
        ? VIDEO_FORMAT_FILTERS.gif
        : (VIDEO_FORMAT_FILTERS[format] || VIDEO_FORMAT_FILTERS.mp4);
    const ext = filter.extensions[0];
    const baseDir = app?.getPath ? app.getPath('videos') : process.cwd();
    const defaultPath = path.join(baseDir, `${defaultName}.${ext}`);
    const result = await dialog.showSaveDialog(win || undefined, {
      title: kind === 'audio' ? 'Save Audio Export' : kind === 'gif' ? 'Save GIF Export' : 'Save Video Export',
      defaultPath,
      filters: [filter, { name: 'All Files', extensions: ['*'] }],
    });
    return { canceled: Boolean(result.canceled), filePath: result.filePath || null };
  }

  async function startSession(win, options = {}) {
    const caps = await getCapabilities();
    if (!caps.available) {
      throw new Error(`FFmpeg binary not found or failed to run (${caps.ffmpegPath})`);
    }
    const sessionId = `ff-${++seq}-${Date.now()}`;
    const hasTempWav = options.kind !== 'audio' && options.kind !== 'gif' && Boolean(options.hasAudio);
    const sampleRate = options.sampleRate || 48000;
    const channels = options.channels || 2;
    const selected = options.kind === 'audio'
      ? { encoder: options.audioFormat || 'wav', hardware: false }
      : options.kind === 'gif'
        ? { encoder: 'gif', hardware: false }
        : selectVideoEncoder(options.codec || 'avc', caps.encoders, {
          bitDepth: options.bitDepth,
          tenBitEncoders: caps.tenBitEncoders,
          encoderBackend: options.encoderBackend,
          alpha: Boolean(options.alpha),
        });

    let tempWavPath = null;
    let tempWavFh = null;
    if (hasTempWav) {
      tempWavPath = path.join(os.tmpdir(), `sibcut-audio-${process.pid}-${sessionId}.wav`);
      tempWavFh = await fs.promises.open(tempWavPath, 'w');
      try {
        await tempWavFh.write(buildWavHeader(0, sampleRate, channels), 0, 44, 0);
      } catch (err) {
        await tempWavFh.close().catch(() => {});
        await fs.promises.unlink(tempWavPath).catch(() => {});
        throw err;
      }
    }

    const session = {
      id: sessionId,
      win,
      options,
      caps,
      selected,
      outputPath: options.outputPath,
      sampleRate,
      channels,
      tempWavPath,
      tempWavFh,
      audioBytesWritten: 0,
      wavWriteQueue: Promise.resolve(),
      spawning: false,
      spawnPromise: null,
      child: null,
      exitPromise: null,
      stderr: '',
      canceled: false,
    };

    if (!hasTempWav) {
      await spawnSessionProcess(session);
    }

    sessions.set(sessionId, session);
    safeSetProgress(win, 0);

    return {
      sessionId,
      encoder: selected.encoder,
      hardware: selected.hardware,
    };
  }

  function spawnSessionProcess(session) {
    if (session.child) return Promise.resolve();
    if (session.spawnPromise) return session.spawnPromise;
    session.spawning = true;
    session.spawnPromise = (async () => {
      if (session.tempWavFh !== null) {
        await session.wavWriteQueue;
        if (session.canceled) throw new Error('Export canceled');
        const fh = session.tempWavFh;
        session.tempWavFh = null;
        try {
          const header = buildWavHeader(session.audioBytesWritten, session.sampleRate, session.channels);
          await fh.write(header, 0, 44, 0);
        } finally {
          await fh.close().catch(() => {});
        }
      }
      if (session.canceled) throw new Error('Export canceled');

      const args = buildFfmpegArgs({
        ...session.options,
        audioInput: session.tempWavPath,
        availableEncoders: session.caps.encoders,
        tenBitEncoders: session.caps.tenBitEncoders,
        encoder: (session.options.kind === 'audio' || session.options.kind === 'gif') ? undefined : session.selected.encoder,
      });

      const child = spawnFn(session.caps.ffmpegPath, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });

      child.stderr?.on('data', (d) => {
        if (session.stderr.length < 16_384) session.stderr += d.toString();
      });

      session.exitPromise = new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (code, signal) => resolve({ code, signal }));
      });
      session.child = child;
    })().finally(() => {
      session.spawning = false;
    });
    return session.spawnPromise;
  }

  async function cleanupTempWav(session) {
    await session.wavWriteQueue?.catch(() => {});
    if (session.tempWavFh !== null) {
      const fh = session.tempWavFh;
      session.tempWavFh = null;
      await fh.close().catch(() => {});
    }
    if (session.tempWavPath) {
      const wavPath = session.tempWavPath;
      session.tempWavPath = null;
      await fs.promises.unlink(wavPath).catch(() => {});
    }
  }

  async function writeVideo(sessionId, chunk, progress) {
    const session = sessions.get(sessionId);
    if (!session) throw new Error(`Unknown export session ${sessionId}`);
    if (session.canceled) throw new Error('Export canceled');
    if (!session.child) {
      await spawnSessionProcess(session);
    }
    await writeWithBackpressure(session.child.stdin, chunk);
    if (typeof progress === 'number' && Number.isFinite(progress)) {
      safeSetProgress(session.win, Math.max(0, Math.min(1, progress)));
    }
  }

  async function writeAudio(sessionId, chunk, progress) {
    const session = sessions.get(sessionId);
    if (!session) throw new Error(`Unknown export session ${sessionId}`);
    if (session.canceled) throw new Error('Export canceled');
    if (session.tempWavPath) {
      if (session.child || session.spawning || session.tempWavFh === null) {
        throw new Error('Audio must be written before video frames');
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      const runWrite = async () => {
        if (session.canceled || !session.tempWavFh) throw new Error('Export canceled');
        let written = 0;
        while (written < buf.length) {
          const res = await session.tempWavFh.write(buf, written, buf.length - written, 44 + session.audioBytesWritten);
          written += res.bytesWritten;
          session.audioBytesWritten += res.bytesWritten;
        }
      };
      const next = session.wavWriteQueue.then(runWrite);
      session.wavWriteQueue = next.catch(() => {});
      await next;
    } else {
      await writeWithBackpressure(session.child.stdin, chunk);
    }
    if (typeof progress === 'number' && Number.isFinite(progress)) {
      safeSetProgress(session.win, Math.max(0, Math.min(1, progress)));
    }
  }

  async function finishSession(sessionId) {
    const session = sessions.get(sessionId);
    if (!session) throw new Error(`Unknown export session ${sessionId}`);
    try {
      if (!session.child) {
        await spawnSessionProcess(session);
      }
      await endStream(session.child.stdin);
      const { code, signal } = await session.exitPromise;
      if (session.canceled) {
        throw new Error('Export canceled');
      }
      if (code !== 0) {
        try { fs.unlinkSync(session.outputPath); } catch {}
        throw new Error(`FFmpeg exited with code ${code ?? signal}: ${session.stderr.trim() || 'unknown error'}`);
      }
      const stat = fs.statSync(session.outputPath);
      return { outputPath: session.outputPath, size: stat.size };
    } finally {
      await cleanupTempWav(session);
      safeSetProgress(session.win, -1);
      sessions.delete(sessionId);
    }
  }

  async function cancelSession(sessionId) {
    const session = sessions.get(sessionId);
    if (!session) return;
    session.canceled = true;
    await session.spawnPromise?.catch(() => {});
    if (session.child) {
      try { session.child.stdin?.destroy(); } catch {}
      try { session.child.kill('SIGKILL'); } catch {}
      await session.exitPromise?.catch(() => {});
    }
    await cleanupTempWav(session);
    try {
      if (session.outputPath && fs.existsSync(session.outputPath)) {
        fs.unlinkSync(session.outputPath);
      }
    } catch {}
    safeSetProgress(session.win, -1);
    sessions.delete(sessionId);
  }

  async function cancelAllForWindow(win) {
    for (const [id, session] of sessions) {
      if (session.win === win) {
        await cancelSession(id);
      }
    }
  }

  return {
    getCapabilities,
    showSaveDialog,
    startSession,
    writeVideo,
    writeAudio,
    finishSession,
    cancelSession,
    cancelAllForWindow,
  };
}

function registerFfmpegExportIpc({ ipcMain, app, dialog, BrowserWindow }) {
  const manager = createExportManager({ app, dialog, BrowserWindow });
  const winFrom = (event) => BrowserWindow.fromWebContents(event.sender);

  ipcMain.handle('sibcut:ffmpeg-capabilities', () => manager.getCapabilities());
  ipcMain.handle('sibcut:ffmpeg-save-dialog', (event, options) => manager.showSaveDialog(winFrom(event), options));
  ipcMain.handle('sibcut:ffmpeg-start', (event, options) => manager.startSession(winFrom(event), options));
  ipcMain.handle('sibcut:ffmpeg-write-video', (_event, { sessionId, chunk, progress }) => manager.writeVideo(sessionId, chunk, progress));
  ipcMain.handle('sibcut:ffmpeg-write-audio', (_event, { sessionId, chunk, progress }) => manager.writeAudio(sessionId, chunk, progress));
  ipcMain.handle('sibcut:ffmpeg-finish', (_event, { sessionId }) => manager.finishSession(sessionId));
  ipcMain.handle('sibcut:ffmpeg-cancel', (_event, { sessionId }) => manager.cancelSession(sessionId));

  return manager;
}

module.exports = {
  HARDWARE_PROBE_ORDER,
  SOFTWARE_VIDEO_ENCODERS,
  CODEC_PREFERENCES,
  ALPHA_CODEC_PREFERENCES,
  VIDEO_FORMAT_FILTERS,
  isHardwareEncoder,
  resolveFfmpegPath,
  selectVideoEncoder,
  buildFfmpegArgs,
  probeEncoders,
  createExportManager,
  registerFfmpegExportIpc,
};
