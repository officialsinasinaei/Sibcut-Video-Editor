const path = require('node:path');
const fs = require('node:fs');
const { execFile } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, dialog, ipcMain, protocol, net, shell, session } = require('electron');
const { registerStorageIpc } = require('./storage-ipc.cjs');
const { registerMediaIpc, allowProjectMediaPaths } = require('./media-ipc.cjs');
const { registerFfmpegExportIpc } = require('./ffmpeg-export.cjs');
const { registerExportStreamIpc } = require('./export-stream.cjs');
const { registerUpdaterIpc } = require('./updater.cjs');
const { registerCutoutIpc } = require('./cutout-ipc.cjs');
const { registerFaceParseIpc } = require('./face-parse-ipc.cjs');
const { registerDenoiseIpc } = require('./denoise-ipc.cjs');
const { registerMatteCacheIpc } = require('./matte-cache-ipc.cjs');
const { registerModelsIpc } = require('./models-ipc.cjs');
const { registerThumbnailIpc } = require('./thumbnail-ipc.cjs');
const { registerPeaksIpc } = require('./peaks-ipc.cjs');
const {
  parseLaunchArgs,
  createLaunchCoordinator,
  classifyLaunchPath,
  getMimeTypeForPath,
} = require('./launch-args.cjs');

const { Readable } = require('node:stream');
const APP_SCHEME = 'sibcut';
const MEDIA_SCHEME = 'sibcut-media';
const APP_HOST = 'app';
const ROOT_DIR = path.resolve(__dirname, '..');
const DIST_DIR = path.join(ROOT_DIR, 'dist');
const DEV_URL = process.env.ELECTRON_RENDERER_URL || '';

protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
  {
    scheme: MEDIA_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

function resolveAppIcon() {
  const candidates = [
    path.join(DIST_DIR, 'icon-512.png'),
    path.join(ROOT_DIR, 'public', 'icon-512.png'),
    path.join(ROOT_DIR, 'icon.png'),
  ];
  return candidates.find((p) => fs.existsSync(p));
}

function safeDecodeURIComponent(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function registerAppProtocol() {
  protocol.handle(APP_SCHEME, (request) => {
    let url;
    try {
      url = new URL(request.url);
    } catch {
      return new Response('Bad Request', { status: 400 });
    }
    const decoded = safeDecodeURIComponent(url.pathname || '/');
    if (decoded === null) {
      return new Response('Bad Request', { status: 400 });
    }
    let relPath = decoded.replace(/^\/+/, '');
    if (!relPath) relPath = 'index.html';

    let resolved = path.resolve(DIST_DIR, relPath);
    if (resolved !== DIST_DIR && !resolved.startsWith(DIST_DIR + path.sep)) {
      return new Response('Forbidden', { status: 403 });
    }
    if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
      resolved = path.join(DIST_DIR, 'index.html');
    }
    return net.fetch(pathToFileURL(resolved).toString());
  });
}

function isAllowedNavigation(targetUrl) {
  try {
    const parsed = new URL(targetUrl);
    if (DEV_URL) {
      const devOrigin = new URL(DEV_URL).origin;
      return parsed.origin === devOrigin;
    }
    return parsed.protocol === `${APP_SCHEME}:` && parsed.hostname === APP_HOST;
  } catch {
    return false;
  }
}

let mainWindow = null;
let ffmpegExportManager = null;
let exportStreamManager = null;
let cutoutController = null;
let faceParseController = null;
let storageHandlers = null;
let mediaHandlers = null;
const activeFfmpegSessions = new Set();
const windowCloseStates = new WeakMap();
let nextCloseReqId = 0;
const launchCoordinator = createLaunchCoordinator();

function allowLaunchRequestPaths(request) {
  for (const p of request?.mediaPaths || []) mediaHandlers?.allowPath?.(p);
  if (request?.projectPath) storageHandlers?.allowProjectPath?.(request.projectPath);
  for (const item of request?.items || []) {
    if (item?.kind === 'project' && item.filePath) storageHandlers?.allowProjectPath?.(item.filePath);
    else if (item?.kind === 'media' && item.filePath) mediaHandlers?.allowPath?.(item.filePath);
  }
}

function getCloseState(win) {
  if (!win) return null;
  let state = windowCloseStates.get(win);
  if (!state) {
    state = {
      hasGuard: false,
      allowClose: false,
      promptActive: false,
      rendererGone: false,
      pendingChecks: new Map(),
      pendingSaves: new Map(),
    };
    windowCloseStates.set(win, state);
  }
  return state;
}

function clearPendingReplies(map) {
  for (const entry of map.values()) {
    clearTimeout(entry.timer);
    entry.resolve(null);
  }
  map.clear();
}

function askRenderer(win, channel, pendingMap, timeoutMs) {
  const state = getCloseState(win);
  if (!state || !win || win.isDestroyed() || !win.webContents || win.webContents.isDestroyed() || state.rendererGone) {
    return Promise.resolve(null);
  }
  const requestId = ++nextCloseReqId;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingMap.delete(requestId);
      resolve(null);
    }, timeoutMs);
    pendingMap.set(requestId, { resolve, timer });
    try {
      win.webContents.send(channel, requestId);
    } catch {
      clearTimeout(timer);
      pendingMap.delete(requestId);
      resolve(null);
    }
  });
}

function resolvePendingReply(map, payload) {
  const requestId = payload?.requestId;
  const entry = map.get(requestId);
  if (!entry) return;
  map.delete(requestId);
  clearTimeout(entry.timer);
  entry.resolve(payload);
}

const MEDIA_STAT_CACHE_TTL_MS = 5000;
const MEDIA_STAT_CACHE_MAX_ENTRIES = 256;
const MEDIA_STREAM_HIGH_WATER_MARK = 256 * 1024;
const mediaStatCache = new Map();

function invalidateMediaStat(filePath) {
  mediaStatCache.delete(filePath);
}

async function getCachedMediaStat(filePath) {
  const now = Date.now();
  const cached = mediaStatCache.get(filePath);
  if (cached && now - cached.ts < MEDIA_STAT_CACHE_TTL_MS) {
    return cached;
  }
  try {
    const st = await fs.promises.stat(filePath);
    const entry = {
      isFile: st.isFile(),
      size: st.size,
      mtimeMs: st.mtimeMs,
      ts: now,
    };
    if (mediaStatCache.has(filePath)) mediaStatCache.delete(filePath);
    mediaStatCache.set(filePath, entry);
    while (mediaStatCache.size > MEDIA_STAT_CACHE_MAX_ENTRIES) {
      const oldest = mediaStatCache.keys().next().value;
      if (oldest === undefined) break;
      mediaStatCache.delete(oldest);
    }
    return entry;
  } catch (err) {
    invalidateMediaStat(filePath);
    throw err;
  }
}

function createManagedReadStream(filePath, options, signal) {
  const nodeStream = fs.createReadStream(filePath, {
    ...options,
    highWaterMark: MEDIA_STREAM_HIGH_WATER_MARK,
  });
  const onAbort = () => {
    if (!nodeStream.destroyed) nodeStream.destroy();
  };
  const cleanup = () => {
    if (signal) signal.removeEventListener('abort', onAbort);
  };
  nodeStream.once('error', () => {
    invalidateMediaStat(filePath);
    cleanup();
  });
  nodeStream.once('close', cleanup);
  if (signal) {
    if (signal.aborted) {
      nodeStream.destroy();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  }
  return Readable.toWeb(nodeStream);
}

async function streamLocalFileResponse(filePath, request) {
  let st;
  try {
    st = await getCachedMediaStat(filePath);
  } catch {
    return new Response('Not Found', { status: 404 });
  }
  if (!st.isFile) {
    invalidateMediaStat(filePath);
    return new Response('Not Found', { status: 404 });
  }
  const total = st.size;
  const mime = getMimeTypeForPath(filePath);
  const rangeHeader = request.headers.get('range');
  if (rangeHeader) {
    const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
    if (!m) {
      return new Response('Range Not Satisfiable', {
        status: 416,
        headers: { 'Content-Range': `bytes */${total}` },
      });
    }
    let start = m[1] ? Number(m[1]) : 0;
    let end = m[2] ? Number(m[2]) : total - 1;
    if (!m[1] && m[2]) {
      start = Math.max(0, total - Number(m[2]));
      end = total - 1;
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || end < start) {
      return new Response('Range Not Satisfiable', {
        status: 416,
        headers: { 'Content-Range': `bytes */${total}` },
      });
    }
    end = Math.min(end, total - 1);
    const stream = createManagedReadStream(filePath, { start, end }, request.signal);
    return new Response(stream, {
      status: 206,
      headers: {
        'Content-Type': mime,
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Content-Length': String(end - start + 1),
      },
    });
  }
  const stream = createManagedReadStream(filePath, {}, request.signal);
  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': mime,
      'Accept-Ranges': 'bytes',
      'Content-Length': String(total),
    },
  });
}

function registerMediaProtocol() {
  protocol.handle(MEDIA_SCHEME, (request) => {
    let url;
    try {
      url = new URL(request.url);
    } catch {
      return new Response('Bad Request', { status: 400 });
    }
    if (url.hostname === 'local') {
      const filePath = url.searchParams.get('p');
      if (!filePath || !mediaHandlers?.isPathAllowed?.(filePath)) {
        return new Response('Forbidden', { status: 403 });
      }
      return streamLocalFileResponse(path.resolve(filePath), request);
    }
    if (url.hostname === 'storage') {
      const decoded = safeDecodeURIComponent(url.pathname || '');
      if (decoded === null) {
        return new Response('Bad Request', { status: 400 });
      }
      const parts = decoded.replace(/^\/+/, '').split('/');
      const scope = parts.shift() || 'library';
      const relPath = parts.join('/');
      if (!relPath || !storageHandlers?.resolveScopedFile) {
        return new Response('Forbidden', { status: 403 });
      }
      try {
        const resolved = storageHandlers.resolveScopedFile(scope, relPath);
        return streamLocalFileResponse(resolved, request);
      } catch {
        return new Response('Forbidden', { status: 403 });
      }
    }
    return new Response('Not Found', { status: 404 });
  });
}

function createMainWindow() {
  const win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 960,
    minHeight: 600,
    title: 'Sibcut',
    icon: resolveAppIcon(),
    frame: false,
    backgroundColor: '#121212',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  const winId = win.id;
  const wcId = win.webContents.id;

  win.once('ready-to-show', () => {
    if (process.env.SIBCUT_SMOKE_CHECK !== '1') {
      win.show();
    }
  });

  if (process.env.SIBCUT_SMOKE_CHECK === '1') {
    win.webContents.on('did-finish-load', async () => {
      try {
        await new Promise((r) => setTimeout(r, 1200));
        const report = await win.webContents.executeJavaScript(`(() => {
          const canvas = document.createElement('canvas');
          const gl = canvas.getContext('webgl2');
          const resources = performance.getEntriesByType('resource').map((r) => r.name);
          return {
            title: document.title,
            hasBridge: Boolean(window.sibcutDesktop && window.sibcutDesktop.isDesktop),
            platform: window.sibcutDesktop?.platform,
            arch: window.sibcutDesktop?.arch,
            noNodeIntegration: typeof window.require === 'undefined' && typeof window.process === 'undefined',
            webgl2: Boolean(gl),
            webcodecs: typeof VideoDecoder === 'function' && typeof VideoEncoder === 'function',
            moduleWorker: typeof Worker === 'function',
            hasTitlebar: Boolean(document.querySelector('.desktop-titlebar')),
            hasDspWasm: resources.some((n) => /dsp.*\\.wasm/i.test(n)),
            homeMounted: Boolean(document.querySelector('.home')),
          };
        })()`);
        console.log('SIBCUT_SMOKE_REPORT=' + JSON.stringify(report));
        const ok = report.title === 'Sibcut'
          && report.hasBridge
          && report.noNodeIntegration
          && report.webgl2
          && report.webcodecs
          && report.moduleWorker
          && report.hasTitlebar
          && report.hasDspWasm
          && report.homeMounted;
        app.exit(ok ? 0 : 1);
      } catch (err) {
        console.error('SIBCUT_SMOKE_ERROR=', err);
        app.exit(1);
      }
    });
  }

  win.on('maximize', () => {
    if (!win.isDestroyed()) win.webContents.send('sibcut:window-maximized', true);
  });

  win.on('unmaximize', () => {
    if (!win.isDestroyed()) win.webContents.send('sibcut:window-maximized', false);
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url).catch(() => {});
    }
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedNavigation(url)) {
      event.preventDefault();
    }
  });

  const closeState = getCloseState(win);

  win.webContents.on('render-process-gone', () => {
    closeState.rendererGone = true;
    clearPendingReplies(closeState.pendingChecks);
    clearPendingReplies(closeState.pendingSaves);
  });

  win.webContents.on('will-prevent-unload', (event) => {
    if (closeState.allowClose || closeState.rendererGone) {
      event.preventDefault();
      return;
    }
    const response = dialog.showMessageBoxSync(win, {
      type: 'warning',
      title: 'Unsaved Changes',
      message: 'You may have unsaved changes.',
      detail: 'Are you sure you want to leave? Unsaved changes may be lost.',
      buttons: ['Leave', 'Stay'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    });
    if (response === 0) {
      event.preventDefault();
    }
  });

  win.on('close', (event) => {
    if (closeState.allowClose || closeState.rendererGone || process.env.SIBCUT_SMOKE_CHECK === '1') {
      return;
    }
    const mainExportActive = activeFfmpegSessions.size > 0 || Boolean(exportStreamManager?.hasActiveForWindow?.(win));
    if (!closeState.hasGuard && !mainExportActive) {
      return;
    }
    event.preventDefault();
    if (closeState.promptActive) return;
    closeState.promptActive = true;

    (async () => {
      try {
        const rendererState = closeState.hasGuard
          ? await askRenderer(win, 'sibcut:window-close-check', closeState.pendingChecks, 1500)
          : null;
        if (win.isDestroyed()) return;

        const hasUnsaved = Boolean(
          rendererState?.dirty || rendererState?.unsavedMedia > 0 || rendererState?.importing,
        );
        const activeWork = rendererState?.activeWork || (mainExportActive ? 'export' : null);
        if (!hasUnsaved && !activeWork) {
          closeState.allowClose = true;
          win.close();
          return;
        }

        if (hasUnsaved) {
          const { response } = await dialog.showMessageBox(win, {
            type: 'warning',
            title: 'Unsaved Changes',
            message: activeWork
              ? `You have unsaved changes and an active ${activeWork}.`
              : 'Do you want to save your changes before closing?',
            detail: activeWork
              ? `Closing now will stop the active ${activeWork}. Save your project first, close without saving, or cancel.`
              : "Your changes will be lost if you don't save them.",
            buttons: ['Save', "Don't Save", 'Cancel'],
            defaultId: 0,
            cancelId: 2,
            noLink: true,
          });
          if (win.isDestroyed()) return;
          if (response === 0) {
            const saved = await askRenderer(win, 'sibcut:window-save-before-close', closeState.pendingSaves, 30_000);
            if (win.isDestroyed()) return;
            if (saved?.ok) {
              closeState.allowClose = true;
              win.close();
              return;
            }
            const failRes = await dialog.showMessageBox(win, {
              type: 'error',
              title: "Couldn't Save Changes",
              message: saved?.error || "Your changes couldn't be saved.",
              detail: 'Close anyway and lose unsaved changes, or cancel to keep working.',
              buttons: ['Cancel', 'Close Anyway'],
              defaultId: 0,
              cancelId: 0,
              noLink: true,
            });
            if (failRes.response === 1 && !win.isDestroyed()) {
              closeState.allowClose = true;
              win.close();
            }
          } else if (response === 1) {
            closeState.allowClose = true;
            win.close();
          }
          return;
        }

        const article = /^[aeiou]/i.test(activeWork) ? 'An' : 'A';
        const { response } = await dialog.showMessageBox(win, {
          type: 'warning',
          title: 'Work in Progress',
          message: `${article} ${activeWork} is currently in progress.`,
          detail: 'Closing Sibcut now will stop it.',
          buttons: ['Cancel', 'Close Anyway'],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        });
        if (response === 1 && !win.isDestroyed()) {
          closeState.allowClose = true;
          win.close();
        }
      } catch {
        if (!win.isDestroyed()) {
          closeState.allowClose = true;
          win.close();
        }
      } finally {
        closeState.promptActive = false;
      }
    })();
  });

  if (DEV_URL) {
    win.loadURL(DEV_URL);
  } else {
    win.loadURL(`${APP_SCHEME}://${APP_HOST}/index.html`);
  }

  win.on('closed', () => {
    clearPendingReplies(closeState.pendingChecks);
    clearPendingReplies(closeState.pendingSaves);
    activeFfmpegSessions.clear();
    faceParseController?.cancelForWindow?.(wcId);
    ffmpegExportManager?.cancelAllForWindow(win).catch(() => {});
    exportStreamManager?.abortAllForWindow(winId).catch(() => {});
    storageHandlers?.abortAllStreams?.().catch(() => {});
    if (mainWindow === win) {
      mainWindow = null;
      launchCoordinator.resetRenderer();
    }
  });

  mainWindow = win;
  return win;
}

const ALLOWED_SHELL_OPEN_EXTS = new Set([
  '.mp4', '.mov', '.webm', '.mkv', '.m4v', '.avi',
  '.wav', '.m4a', '.mp3', '.ogg', '.flac', '.aac',
  '.gif', '.png', '.jpg', '.jpeg', '.webp',
  '.srt', '.vtt', '.ass', '.sibcut',
]);

async function validateExistingAbsoluteFile(filePath) {
  if (typeof filePath !== 'string' || !filePath || filePath.includes('\0') || !path.isAbsolute(filePath)) {
    return { ok: false, error: 'Path must be a valid absolute file path.' };
  }
  const resolved = path.resolve(filePath);
  try {
    const st = await fs.promises.stat(resolved);
    if (!st.isFile()) return { ok: false, error: 'Target path is not a file.' };
    return { ok: true, resolved };
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return { ok: false, error: 'File does not exist.' };
    }
    return { ok: false, error: err?.message || 'Unable to access file.' };
  }
}

function registerIpcHandlers() {
  const windowFrom = (event) => BrowserWindow.fromWebContents(event.sender);

  ipcMain.handle('sibcut:shell-show-item-in-folder', async (_event, filePath) => {
    const check = await validateExistingAbsoluteFile(filePath);
    if (!check.ok) return { ok: false, error: check.error };
    try {
      shell.showItemInFolder(check.resolved);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  });

  ipcMain.handle('sibcut:shell-open-path', async (_event, filePath) => {
    const check = await validateExistingAbsoluteFile(filePath);
    if (!check.ok) return { ok: false, error: check.error };
    const ext = path.extname(check.resolved).toLowerCase();
    if (!ALLOWED_SHELL_OPEN_EXTS.has(ext)) {
      return { ok: false, error: `Opening ${ext || 'this file type'} files is not allowed.` };
    }
    try {
      const openError = await shell.openPath(check.resolved);
      if (openError) return { ok: false, error: openError };
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  });

  ipcMain.handle('sibcut:window-minimize', (event) => {
    windowFrom(event)?.minimize();
  });

  ipcMain.handle('sibcut:window-toggle-maximize', (event) => {
    const win = windowFrom(event);
    if (!win) return false;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
    return win.isMaximized();
  });

  ipcMain.handle('sibcut:window-close', (event) => {
    windowFrom(event)?.close();
  });

  ipcMain.handle('sibcut:window-is-maximized', (event) => {
    return Boolean(windowFrom(event)?.isMaximized());
  });

  ipcMain.handle('sibcut:window-set-close-guard', (event, active) => {
    const win = windowFrom(event);
    const state = getCloseState(win);
    if (state) state.hasGuard = Boolean(active);
  });

  ipcMain.on('sibcut:window-close-check-reply', (event, payload) => {
    const state = getCloseState(windowFrom(event));
    if (state) resolvePendingReply(state.pendingChecks, payload);
  });

  ipcMain.on('sibcut:window-save-before-close-reply', (event, payload) => {
    const state = getCloseState(windowFrom(event));
    if (state) resolvePendingReply(state.pendingSaves, payload);
  });

  ipcMain.handle('sibcut:app-info', () => ({
    name: 'Sibcut',
    version: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
  }));

  ipcMain.handle('sibcut:clipboard-copy-file', async (_event, payload = {}) => {
    const safeName = path.basename(String(payload?.fileName || 'audio.wav')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') || 'audio.wav';
    const dir = path.join(app.getPath('temp'), 'sibcut-clipboard');
    await fs.promises.mkdir(dir, { recursive: true });
    const filePath = path.join(dir, safeName);

    if (typeof payload?.sourcePath === 'string' && payload.sourcePath) {
      const proxyRoot = path.resolve(app.getPath('temp'), 'sibcut-proxy');
      const resolvedSrc = path.resolve(payload.sourcePath);
      if (!resolvedSrc.startsWith(proxyRoot + path.sep)) {
        throw new Error('Clipboard source file must reside in the proxy temp directory.');
      }
      try {
        await fs.promises.rename(resolvedSrc, filePath);
      } catch (err) {
        if (err?.code !== 'EXDEV' && err?.code !== 'EPERM') throw err;
        await fs.promises.copyFile(resolvedSrc, filePath);
        await fs.promises.unlink(resolvedSrc).catch(() => {});
      }
    } else {
      const raw = payload?.bytes;
      const bytes = raw instanceof Uint8Array ? raw : ArrayBuffer.isView(raw) ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength) : raw instanceof ArrayBuffer ? new Uint8Array(raw) : null;
      if (!bytes || !bytes.byteLength) throw new Error('Audio bytes are required.');
      await fs.promises.writeFile(filePath, bytes);
    }

    if (process.platform === 'win32') {
      await new Promise((resolve, reject) => {
        execFile(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', 'Set-Clipboard -LiteralPath $env:SIBCUT_CLIPBOARD_FILE'],
          { env: { ...process.env, SIBCUT_CLIPBOARD_FILE: filePath }, windowsHide: true },
          (err) => (err ? reject(err) : resolve()),
        );
      });
      return { ok: true, filePath };
    }
    return { ok: false, filePath };
  });

  ipcMain.handle('sibcut:ffmpeg-proxy-temp-path', async (_event, fileName) => {
    const safeName = path.basename(String(fileName || 'captions-proxy.mp4')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') || 'captions-proxy.mp4';
    const proxyDir = path.join(app.getPath('temp'), 'sibcut-proxy');
    await fs.promises.mkdir(proxyDir, { recursive: true });
    return path.join(proxyDir, `${Date.now()}-${safeName}`);
  });

  mediaHandlers = registerMediaIpc(ipcMain);
  storageHandlers = registerStorageIpc(ipcMain, {
    onProjectRead: (content) => allowProjectMediaPaths(mediaHandlers, content),
  });
  exportStreamManager = registerExportStreamIpc({ ipcMain, BrowserWindow });
  const ffmpegIpc = {
    handle(channel, listener) {
      return ipcMain.handle(channel, async (event, ...args) => {
        try {
          const res = await listener(event, ...args);
          if (channel === 'sibcut:ffmpeg-save-dialog' && res && !res.canceled && res.filePath) {
            exportStreamManager?.allowPath?.(res.filePath);
          } else if (channel === 'sibcut:ffmpeg-start' && res?.sessionId) {
            activeFfmpegSessions.add(res.sessionId);
          }
          return res;
        } finally {
          if ((channel === 'sibcut:ffmpeg-finish' || channel === 'sibcut:ffmpeg-cancel') && args[0]?.sessionId) {
            activeFfmpegSessions.delete(args[0].sessionId);
          }
        }
      });
    },
  };
  ffmpegExportManager = registerFfmpegExportIpc({ ipcMain: ffmpegIpc, app, dialog, BrowserWindow });
  registerUpdaterIpc({ ipcMain, app, dialog, getMainWindow: () => mainWindow });
  cutoutController = registerCutoutIpc({ ipcMain, app });
  ipcMain.handle('sibcut:cutout-warmup', async () => {
    if (cutoutController?.warmUp) {
      await cutoutController.warmUp().catch((err) => {
        console.warn('[main] deferred cutout warmup failed:', err?.message || String(err));
      });
    }
  });
  registerDenoiseIpc({ ipcMain, app });
  faceParseController = registerFaceParseIpc({ ipcMain, app });
  registerMatteCacheIpc({ ipcMain, app });
  registerModelsIpc({ ipcMain, app });
  const getCacheDir = () => storageHandlers?.getPaths?.().cacheDir;
  const getAllowedRoots = () => {
    const p = storageHandlers?.getPaths?.();
    return [p?.cacheDir, p?.libraryDir, app.getPath('userData'), app.getPath('temp')].filter(Boolean);
  };
  const isPathAllowed = (filePath) => Boolean(mediaHandlers?.isPathAllowed?.(filePath));

  registerThumbnailIpc({
    ipcMain,
    app,
    getCacheDir,
    getAllowedRoots,
    isPathAllowed,
  });

  registerPeaksIpc({
    ipcMain,
    app,
    isPathAllowed,
  });

  ipcMain.handle('sibcut:launch-consume-pending', () => {
    const pending = launchCoordinator.consumePending();
    allowLaunchRequestPaths(pending);
    return pending;
  });

  ipcMain.handle('sibcut:launch-read-media', async (_event, filePath) => {
    if (!filePath || typeof filePath !== 'string' || !path.isAbsolute(filePath)) {
      throw new Error('Media file path must be an absolute path.');
    }
    const classified = classifyLaunchPath(filePath);
    if (!classified || classified.kind !== 'media') {
      throw new Error(`Unsupported media file: ${path.basename(filePath)}`);
    }
    const resolved = path.resolve(filePath);
    try {
      const st = await fs.promises.stat(resolved);
      if (!st.isFile()) return null;
      mediaHandlers?.allowPath?.(resolved);
      return {
        name: path.basename(resolved),
        filePath: resolved,
        size: st.size,
        mimeType: getMimeTypeForPath(resolved),
      };
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return null;
      throw err;
    }
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  launchCoordinator.enqueue(
    parseLaunchArgs(process.argv, { defaultApp: process.defaultApp, cwd: process.cwd() }),
  );

  app.on('second-instance', (_event, commandLine, workingDirectory) => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      if (!mainWindow.isVisible()) mainWindow.show();
      mainWindow.focus();
    } else if (app.isReady()) {
      createMainWindow();
    }
    const parsed = parseLaunchArgs(commandLine, {
      defaultApp: process.defaultApp,
      cwd: workingDirectory || process.cwd(),
    });
    launchCoordinator.dispatchOrQueue(parsed, (request) => {
      allowLaunchRequestPaths(request);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('sibcut:launch-open', request);
      }
    });
  });

  const ALLOWED_PERMISSIONS = new Set(['local-fonts', 'media', 'display-capture', 'clipboard-read', 'clipboard-sanitized-write', 'fullscreen']);

  function isTrustedOrigin(url) {
    if (!url) return false;
    try {
      const parsed = new URL(url);
      if (parsed.protocol === `${APP_SCHEME}:`) return true;
      if (DEV_URL && parsed.origin === new URL(DEV_URL).origin) return true;
    } catch {
      return false;
    }
    return false;
  }

  function configurePermissions() {
    const ses = session.defaultSession;
    ses.setPermissionCheckHandler((webContents, permission, requestingOrigin) => {
      if (!ALLOWED_PERMISSIONS.has(permission)) return false;
      return isTrustedOrigin(requestingOrigin || webContents?.getURL?.());
    });
    ses.setPermissionRequestHandler((webContents, permission, callback, details) => {
      const allowed = ALLOWED_PERMISSIONS.has(permission) && isTrustedOrigin(details?.requestingUrl || webContents?.getURL?.());
      callback(allowed);
    });
  }

  app.whenReady().then(() => {
    app.setName('Sibcut');
    configurePermissions();
    if (!DEV_URL) registerAppProtocol();
    registerMediaProtocol();
    registerIpcHandlers();
    createMainWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
    });
  });

  app.on('before-quit', () => {
    void mediaHandlers?.closeAllHandles?.();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
