const path = require('node:path');

const PROJECT_EXT = '.sibcut';

const VIDEO_EXTS = new Set([
  '.mp4', '.m4v', '.mov', '.webm', '.mkv', '.avi',
  '.ogv', '.ts', '.mts', '.m2ts', '.3gp', '.3g2',
]);

const AUDIO_EXTS = new Set([
  '.mp3', '.wav', '.m4a', '.aac', '.ogg', '.oga', '.opus', '.flac', '.weba',
]);

const IMAGE_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.bmp', '.svg',
]);

const MIME_BY_EXT = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.ogv': 'video/ogg',
  '.ts': 'video/mp2t',
  '.mts': 'video/mp2t',
  '.m2ts': 'video/mp2t',
  '.3gp': 'video/3gpp',
  '.3g2': 'video/3gpp2',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/opus',
  '.flac': 'audio/flac',
  '.weba': 'audio/webm',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
};

function stripQuotes(value) {
  const s = String(value || '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

function classifyLaunchPath(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (!ext) return null;
  if (ext === PROJECT_EXT) {
    return { kind: 'project', ext };
  }
  if (VIDEO_EXTS.has(ext)) {
    return { kind: 'media', mediaKind: 'video', ext };
  }
  if (AUDIO_EXTS.has(ext)) {
    return { kind: 'media', mediaKind: 'audio', ext };
  }
  if (IMAGE_EXTS.has(ext)) {
    return { kind: 'media', mediaKind: 'image', ext };
  }
  return null;
}

function getMimeTypeForPath(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return MIME_BY_EXT[ext] || '';
}

function isWindowsPath(p) {
  return /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('\\\\');
}

function resolveLaunchArg(rawArg, cwd) {
  if (isWindowsPath(rawArg)) {
    return path.win32.normalize(rawArg);
  }
  return path.resolve(cwd || process.cwd(), rawArg);
}

/**
 * Parse cold-launch or `second-instance` argv into `.sibcut` Project and
 * supported media open requests.
 */
function parseLaunchArgs(argv, options = {}) {
  const list = Array.isArray(argv) ? argv : [];
  const cwd = options.cwd || process.cwd();
  const skipExe = options.skipExe !== false;
  const startIndex = skipExe ? (options.defaultApp ? 2 : 1) : 0;

  const items = [];
  const seen = new Set();

  for (let i = startIndex; i < list.length; i += 1) {
    const raw = stripQuotes(list[i]);
    if (!raw || raw.startsWith('-') || raw === '.' || raw === '..') continue;

    // In dev mode `second-instance` may still include the entry script or '.' at index 1.
    if (i === 1 && /(?:^|[\\/])main\.cjs$/i.test(raw)) continue;

    const classified = classifyLaunchPath(raw);
    if (!classified) continue;

    const filePath = resolveLaunchArg(raw, cwd);
    const key = filePath.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    items.push({
      kind: classified.kind,
      ...(classified.mediaKind ? { mediaKind: classified.mediaKind } : {}),
      filePath,
    });
  }

  const projectItem = items.find((item) => item.kind === 'project') || null;
  const mediaItems = items.filter((item) => item.kind === 'media');

  return {
    items,
    projectPath: projectItem ? projectItem.filePath : null,
    mediaPaths: mediaItems.map((item) => item.filePath),
  };
}

/**
 * Manage pending cold-launch and `second-instance` requests until the renderer
 * is ready to receive them.
 */
function createLaunchCoordinator() {
  const pending = [];
  let rendererReady = false;

  return {
    enqueue(parsed) {
      if (!parsed || !Array.isArray(parsed.items) || parsed.items.length === 0) {
        return false;
      }
      pending.push(parsed);
      return true;
    },

    dispatchOrQueue(parsed, sendToRenderer) {
      if (!parsed || !Array.isArray(parsed.items) || parsed.items.length === 0) {
        return false;
      }
      if (rendererReady && typeof sendToRenderer === 'function') {
        sendToRenderer(parsed);
        return true;
      }
      pending.push(parsed);
      return true;
    },

    consumePending() {
      rendererReady = true;
      if (pending.length === 0) return null;
      const allItems = pending.splice(0, pending.length).flatMap((entry) => entry.items || []);
      const projectItem = allItems.find((item) => item.kind === 'project') || null;
      const mediaItems = allItems.filter((item) => item.kind === 'media');
      return {
        items: allItems,
        projectPath: projectItem ? projectItem.filePath : null,
        mediaPaths: mediaItems.map((item) => item.filePath),
      };
    },

    resetRenderer() {
      rendererReady = false;
    },

    isRendererReady() {
      return rendererReady;
    },
  };
}

module.exports = {
  PROJECT_EXT,
  VIDEO_EXTS,
  AUDIO_EXTS,
  IMAGE_EXTS,
  classifyLaunchPath,
  getMimeTypeForPath,
  parseLaunchArgs,
  createLaunchCoordinator,
};
