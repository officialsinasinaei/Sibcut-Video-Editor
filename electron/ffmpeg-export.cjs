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
];

const CODEC_PREFERENCES = {
  avc: ['h264_nvenc', 'h264_amf', 'h264_qsv', 'libx264'],
  hevc: ['hevc_nvenc', 'hevc_amf', 'hevc_qsv', 'libx265'],
  vp9: ['vp9_qsv', 'libvpx-vp9'],
  av1: ['av1_nvenc', 'av1_amf', 'av1_qsv', 'libsvtav1', 'libaom-av1'],
};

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

function selectVideoEncoder(codec, availableEncoders) {
  const prefs = CODEC_PREFERENCES[codec] || CODEC_PREFERENCES.avc;
  const set = availableEncoders ? new Set(availableEncoders) : null;
  const chosen = set ? prefs.find((enc) => set.has(enc)) : prefs[prefs.length - 1];
  const encoder = chosen || prefs[prefs.length - 1];
  return { encoder, hardware: isHardwareEncoder(encoder) };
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
    pixelFormat = 'rgba',
    flipY = true,
    hasAudio = false,
    audioInput = null,
    audioFormat = 'wav',
    sampleRate = 48000,
    channels = 2,
    availableEncoders = null,
    encoder: forcedEncoder = null,
    title = '',
  } = options || {};

  if (!outputPath) throw new Error('outputPath is required');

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
    : selectVideoEncoder(codec, availableEncoders);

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

  if (flipY) {
    args.push('-vf', 'vflip,format=yuv420p');
  } else {
    args.push('-pix_fmt', 'yuv420p');
  }

  args.push('-c:v', selected.encoder, '-b:v', String(Math.round(bitrate)));

  if (selected.encoder === 'libx264' || selected.encoder === 'libx265') {
    args.push('-preset', 'medium');
  } else if (/_nvenc$/i.test(selected.encoder)) {
    args.push('-preset', 'p4', '-rc', 'vbr');
  } else if (selected.encoder === 'libvpx-vp9') {
    args.push('-row-mt', '1');
  }

  args.push('-g', String(Math.max(1, Math.round(fps * 2))));

  if (hasAudio && audioInput) {
    if (format === 'webm') {
      args.push('-c:a', 'libopus', '-b:a', '160k');
    } else {
      args.push('-c:a', 'aac', '-b:a', '192k');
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

async function probeEncoders(ffmpegPath, execFn = defaultExecFile) {
  const listRes = await execFn(ffmpegPath, ['-hide_banner', '-encoders'], 5000);
  if (!listRes.ok) {
    return {
      available: false,
      ffmpegPath,
      hardware: [],
      software: [],
      encoders: [],
      codecs: [],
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
  const codecs = Object.keys(CODEC_PREFERENCES).filter((c) =>
    CODEC_PREFERENCES[c].some((enc) => encoders.includes(enc)),
  );

  const audio = [];
  if (listed.has('aac')) audio.push('aac');
  if (listed.has('libopus')) audio.push('opus');
  if (listed.has('flac')) audio.push('flac');

  const audioFormats = ['wav'];
  if (audio.includes('aac')) audioFormats.push('m4a');
  if (audio.includes('opus')) audioFormats.push('ogg');
  if (audio.includes('flac')) audioFormats.push('flac');

  return {
    available: true,
    ffmpegPath,
    hardware,
    software,
    encoders,
    codecs,
    audio,
    audioFormats,
  };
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

function createExportManager({ app, dialog, BrowserWindow, spawnFn = spawn, execFn = defaultExecFile } = {}) {
  const sessions = new Map();
  let cachedCaps = null;
  let seq = 0;

  const getFfmpegPath = () => resolveFfmpegPath({
    isPackaged: Boolean(app?.isPackaged),
    resourcesPath: process.resourcesPath,
  });

  async function getCapabilities(forceRefresh = false) {
    if (cachedCaps && !forceRefresh) return cachedCaps;
    cachedCaps = await probeEncoders(getFfmpegPath(), execFn);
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
      : (VIDEO_FORMAT_FILTERS[format] || VIDEO_FORMAT_FILTERS.mp4);
    const ext = filter.extensions[0];
    const baseDir = app?.getPath ? app.getPath('videos') : process.cwd();
    const defaultPath = path.join(baseDir, `${defaultName}.${ext}`);
    const result = await dialog.showSaveDialog(win || undefined, {
      title: kind === 'audio' ? 'Save Audio Export' : 'Save Video Export',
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
    const hasTempWav = options.kind !== 'audio' && Boolean(options.hasAudio);
    const sampleRate = options.sampleRate || 48000;
    const channels = options.channels || 2;
    const selected = options.kind === 'audio'
      ? { encoder: options.audioFormat || 'wav', hardware: false }
      : selectVideoEncoder(options.codec || 'avc', caps.encoders);

    let tempWavPath = null;
    let tempWavFd = null;
    if (hasTempWav) {
      tempWavPath = path.join(os.tmpdir(), `sibcut-audio-${process.pid}-${sessionId}.wav`);
      tempWavFd = fs.openSync(tempWavPath, 'w');
      fs.writeSync(tempWavFd, buildWavHeader(0, sampleRate, channels));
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
      tempWavFd,
      audioBytesWritten: 0,
      child: null,
      exitPromise: null,
      stderr: '',
      canceled: false,
    };

    if (!hasTempWav) {
      spawnSessionProcess(session);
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
    if (session.child) return;
    if (session.tempWavFd !== null) {
      fs.writeSync(
        session.tempWavFd,
        buildWavHeader(session.audioBytesWritten, session.sampleRate, session.channels),
        0,
        44,
        0,
      );
      fs.closeSync(session.tempWavFd);
      session.tempWavFd = null;
    }

    const args = buildFfmpegArgs({
      ...session.options,
      audioInput: session.tempWavPath,
      availableEncoders: session.caps.encoders,
      encoder: session.options.kind === 'audio' ? undefined : session.selected.encoder,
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
  }

  function cleanupTempWav(session) {
    if (session.tempWavFd !== null) {
      try { fs.closeSync(session.tempWavFd); } catch {}
      session.tempWavFd = null;
    }
    if (session.tempWavPath) {
      try {
        if (fs.existsSync(session.tempWavPath)) fs.unlinkSync(session.tempWavPath);
      } catch {}
    }
  }

  async function writeVideo(sessionId, chunk, progress) {
    const session = sessions.get(sessionId);
    if (!session) throw new Error(`Unknown export session ${sessionId}`);
    if (session.canceled) throw new Error('Export canceled');
    if (!session.child) {
      spawnSessionProcess(session);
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
      if (session.child || session.tempWavFd === null) {
        throw new Error('Audio must be written before video frames');
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      fs.writeSync(session.tempWavFd, buf);
      session.audioBytesWritten += buf.length;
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
        spawnSessionProcess(session);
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
      cleanupTempWav(session);
      safeSetProgress(session.win, -1);
      sessions.delete(sessionId);
    }
  }

  async function cancelSession(sessionId) {
    const session = sessions.get(sessionId);
    if (!session) return;
    session.canceled = true;
    if (session.child) {
      try { session.child.stdin?.destroy(); } catch {}
      try { session.child.kill('SIGKILL'); } catch {}
      await session.exitPromise?.catch(() => {});
    }
    cleanupTempWav(session);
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
  isHardwareEncoder,
  resolveFfmpegPath,
  selectVideoEncoder,
  buildFfmpegArgs,
  probeEncoders,
  createExportManager,
  registerFfmpegExportIpc,
};
