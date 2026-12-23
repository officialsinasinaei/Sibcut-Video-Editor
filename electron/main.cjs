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
const { registerDenoiseIpc } = require('./denoise-ipc.cjs');
const { registerMatteCacheIpc } = require('./matte-cache-ipc.cjs');
const { registerModelsIpc } = require('./models-ipc.cjs');
const { registerThumbnailIpc } = require('./thumbnail-ipc.cjs');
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

function registerAppProtocol() {
  protocol.handle(APP_SCHEME, (request) => {
    const url = new URL(request.url);
    let relPath = decodeURIComponent(url.pathname || '/').replace(/^\/+/, '');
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
let storageHandlers = null;
let mediaHandlers = null;
const launchCoordinator = createLaunchCoordinator();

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
    const url = new URL(request.url);
    if (url.hostname === 'local') {
      const filePath = url.searchParams.get('p');
      if (!filePath || !mediaHandlers?.isPathAllowed?.(filePath)) {
        return new Response('Forbidden', { status: 403 });
      }
      return streamLocalFileResponse(path.resolve(filePath), request);
    }
    if (url.hostname === 'storage') {
      const parts = decodeURIComponent(url.pathname || '').replace(/^\/+/, '').split('/');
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

  if (DEV_URL) {
    win.loadURL(DEV_URL);
  } else {
    win.loadURL(`${APP_SCHEME}://${APP_HOST}/index.html`);
  }

  win.on('closed', () => {
    ffmpegExportManager?.cancelAllForWindow(win).catch(() => {});
    exportStreamManager?.abortAllForWindow(win).catch(() => {});
    if (mainWindow === win) {
      mainWindow = null;
      launchCoordinator.resetRenderer();
    }
  });

  mainWindow = win;
  return win;
}

function registerIpcHandlers() {
  const windowFrom = (event) => BrowserWindow.fromWebContents(event.sender);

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
  ffmpegExportManager = registerFfmpegExportIpc({ ipcMain, app, dialog, BrowserWindow });
  exportStreamManager = registerExportStreamIpc({ ipcMain, BrowserWindow });
  registerUpdaterIpc({ ipcMain, app, dialog, getMainWindow: () => mainWindow });
  cutoutController = registerCutoutIpc({ ipcMain, app });
  let cutoutWarmUpPromise = null;
  ipcMain.handle('sibcut:cutout-warmup', async () => {
    if (!cutoutWarmUpPromise) {
      cutoutWarmUpPromise = cutoutController?.warmUp
        ? Promise.resolve(cutoutController.warmUp()).catch((err) => {
            cutoutWarmUpPromise = null;
            console.warn('[main] deferred cutout warmup failed:', err?.message || String(err));
          })
        : Promise.resolve();
    }
    await cutoutWarmUpPromise;
  });
  registerDenoiseIpc({ ipcMain, app });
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

  ipcMain.handle('sibcut:launch-consume-pending', () => {
    const pending = launchCoordinator.consumePending();
    for (const p of pending?.mediaPaths || []) mediaHandlers?.allowPath?.(p);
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
      for (const p of request?.mediaPaths || []) mediaHandlers?.allowPath?.(p);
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
