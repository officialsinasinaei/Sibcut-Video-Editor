const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { app, dialog, BrowserWindow } = require('electron');
const { isNotFound, windowFrom, atomicWriteFile, toBuffer, writeAll } = require('./ipc-utils.cjs');

function getLocalAppData() {
  if (process.env.LOCALAPPDATA) return process.env.LOCALAPPDATA;
  if (process.platform === 'win32') return path.join(os.homedir(), 'AppData', 'Local');
  return app.getPath('userData');
}

function resolveSibcutPaths(customPaths) {
  if (customPaths?.libraryDir && customPaths?.cacheDir) {
    return {
      libraryDir: path.resolve(customPaths.libraryDir),
      cacheDir: path.resolve(customPaths.cacheDir),
    };
  }
  const sibcutRoot = path.join(getLocalAppData(), 'Sibcut');
  return {
    libraryDir: path.join(sibcutRoot, 'Library'),
    cacheDir: path.join(sibcutRoot, 'Cache'),
  };
}

function resolveScopedPath(baseDir, relPath) {
  const clean = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const baseResolved = path.resolve(baseDir);
  const resolved = clean ? path.resolve(baseResolved, clean) : baseResolved;
  if (resolved !== baseResolved && !resolved.startsWith(baseResolved + path.sep)) {
    throw new Error(`Invalid storage path: ${relPath}`);
  }
  return resolved;
}

function normalizePathKey(filePath, platform = process.platform) {
  const resolved = path.resolve(filePath);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSibcutProjectPath(filePath) {
  return path.extname(String(filePath || '')).toLowerCase() === '.sibcut';
}

function createStorageHandlers(deps = {}) {
  const dlg = deps.dialog || dialog;
  const getWindow = deps.getWindow || ((event) => windowFrom(event, BrowserWindow));
  const onProjectRead = typeof deps.onProjectRead === 'function' ? deps.onProjectRead : null;
  const platform = deps.platform || process.platform;
  const paths = () => resolveSibcutPaths(deps.paths);
  const streams = new Map();
  const allowedProjectPaths = new Set();

  const allowProjectPath = (filePath) => {
    if (!filePath || typeof filePath !== 'string' || !path.isAbsolute(filePath)) return false;
    if (!isSibcutProjectPath(filePath)) return false;
    allowedProjectPaths.add(normalizePathKey(filePath, platform));
    return true;
  };

  const isProjectPathAllowed = (filePath) => {
    if (!filePath || typeof filePath !== 'string' || !path.isAbsolute(filePath)) return false;
    if (!isSibcutProjectPath(filePath)) return false;
    return allowedProjectPaths.has(normalizePathKey(filePath, platform));
  };

  const allowProjectFilePathFromMetadata = (raw) => {
    if (!raw) return;
    let obj = raw;
    if (typeof raw === 'string') {
      try {
        obj = JSON.parse(raw);
      } catch {
        return;
      }
    }
    if (obj && typeof obj === 'object' && typeof obj.filePath === 'string') {
      allowProjectPath(obj.filePath);
    }
  };

  const assertAllowedProjectPath = (filePath) => {
    if (!filePath || typeof filePath !== 'string' || !path.isAbsolute(filePath)) {
      throw new Error('Project file path must be an absolute path.');
    }
    if (!isSibcutProjectPath(filePath)) {
      throw new Error('Project file path must have a .sibcut extension.');
    }
    if (!isProjectPathAllowed(filePath)) {
      throw new Error('Project file path is not allowed.');
    }
  };

  const scopeRoot = (scope) => {
    const p = paths();
    if (scope === 'cache') return p.cacheDir;
    if (!scope || scope === 'library') return p.libraryDir;
    throw new Error(`Unknown storage scope: ${scope}`);
  };

  return {
    getPaths: () => paths(),
    resolveScopedFile: (scope, relPath) => resolveScopedPath(scopeRoot(scope), relPath),
    allowProjectPath,
    isProjectPathAllowed,

    async readText(_event, scope, relPath) {
      const target = resolveScopedPath(scopeRoot(scope), relPath);
      try {
        const text = await fs.promises.readFile(target, 'utf8');
        if ((!scope || scope === 'library') && /^projects\/[^/]+\.json$/i.test(String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, ''))) {
          allowProjectFilePathFromMetadata(text);
          onProjectRead?.(text);
        }
        return text;
      } catch (err) {
        if (isNotFound(err) || err?.code === 'EISDIR') return null;
        throw err;
      }
    },

    async writeText(_event, scope, relPath, text) {
      const target = resolveScopedPath(scopeRoot(scope), relPath);
      await atomicWriteFile(target, String(text ?? ''), 'utf8');
    },

    async readBytes(_event, scope, relPath) {
      const target = resolveScopedPath(scopeRoot(scope), relPath);
      try {
        const buf = await fs.promises.readFile(target);
        return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      } catch (err) {
        if (isNotFound(err) || err?.code === 'EISDIR') return null;
        throw err;
      }
    },

    async writeBytes(_event, scope, relPath, bytes) {
      const target = resolveScopedPath(scopeRoot(scope), relPath);
      const buf = Buffer.isBuffer(bytes)
        ? bytes
        : ArrayBuffer.isView(bytes)
          ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
          : Buffer.from(bytes);
      await atomicWriteFile(target, buf);
    },

    async openStream(_event, scope, relPath) {
      const target = resolveScopedPath(scopeRoot(scope), relPath);
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      const partPath = `${target}.part-${crypto.randomUUID()}`;
      const handle = await fs.promises.open(partPath, 'w');
      const streamId = crypto.randomUUID();
      streams.set(streamId, { target, partPath, handle });
      return { streamId };
    },

    async writeStream(_event, payload = {}) {
      const { streamId, data, position } = payload || {};
      const entry = streams.get(streamId);
      if (!entry) throw new Error(`Storage stream not found: ${streamId}`);
      let pos = null;
      if (position !== undefined && position !== null) {
        pos = Number(position);
        if (!Number.isSafeInteger(pos) || pos < 0) throw new Error(`Invalid write position: ${position}`);
      }
      await writeAll(entry.handle, toBuffer(data), pos);
    },

    async closeStream(_event, payload = {}) {
      const { streamId } = payload || {};
      const entry = streams.get(streamId);
      if (!entry) return null;
      streams.delete(streamId);
      let handleClosed = false;
      try {
        await entry.handle.close();
        handleClosed = true;
        await fs.promises.rename(entry.partPath, entry.target);
      } catch (err) {
        if (!handleClosed) await entry.handle.close().catch(() => {});
        await fs.promises.rm(entry.partPath, { force: true }).catch(() => {});
        throw err;
      }
      const st = await fs.promises.stat(entry.target);
      return { size: st.size };
    },

    async abortStream(_event, payload = {}) {
      const { streamId } = payload || {};
      const entry = streams.get(streamId);
      if (!entry) return;
      streams.delete(streamId);
      await entry.handle.close().catch(() => {});
      await fs.promises.rm(entry.partPath, { force: true }).catch(() => {});
    },

    async abortAllStreams() {
      const entries = [...streams.values()];
      streams.clear();
      await Promise.all(entries.map(async (entry) => {
        await entry.handle.close().catch(() => {});
        await fs.promises.rm(entry.partPath, { force: true }).catch(() => {});
      }));
    },

    async urlFor(_event, scope, relPath) {
      const target = resolveScopedPath(scopeRoot(scope), relPath);
      try {
        const st = await fs.promises.stat(target);
        if (!st.isFile()) return null;
        const clean = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
        return `sibcut-media://storage/${encodeURIComponent(scope || 'library')}/${clean.split('/').map(encodeURIComponent).join('/')}`;
      } catch (err) {
        if (isNotFound(err)) return null;
        throw err;
      }
    },

    async remove(_event, scope, relPath) {
      const target = resolveScopedPath(scopeRoot(scope), relPath);
      if (target === scopeRoot(scope)) throw new Error('Cannot remove storage root');
      await fs.promises.rm(target, { recursive: true, force: true });
    },

    async list(_event, scope, relDir) {
      const target = resolveScopedPath(scopeRoot(scope), relDir);
      let entries;
      try {
        entries = await fs.promises.readdir(target, { withFileTypes: true });
      } catch (err) {
        if (isNotFound(err) || err?.code === 'ENOTDIR') return [];
        throw err;
      }
      const out = [];
      for (const entry of entries) {
        const isDir = entry.isDirectory();
        let modified = 0;
        let size = 0;
        if (!isDir) {
          try {
            const st = await fs.promises.stat(path.join(target, entry.name));
            modified = Math.round(st.mtimeMs);
            size = st.size;
          } catch {
            continue;
          }
        }
        out.push({ name: entry.name, isDir, modified, size });
      }
      return out;
    },

    async openProjectDialog(event) {
      const win = getWindow(event);
      const res = await dlg.showOpenDialog(win, {
        title: 'Open Sibcut Project',
        filters: [
          { name: 'Sibcut Project', extensions: ['sibcut'] },
          { name: 'All Files', extensions: ['*'] },
        ],
        properties: ['openFile'],
      });
      if (res.canceled || !res.filePaths?.length) {
        return { canceled: true };
      }
      const filePath = res.filePaths[0];
      allowProjectPath(filePath);
      const content = await fs.promises.readFile(filePath, 'utf8');
      onProjectRead?.(content);
      return { canceled: false, filePath, content };
    },

    async saveProjectDialog(event, opts = {}) {
      const win = getWindow(event);
      const defaultPath = opts.defaultPath || opts.suggestedName || 'Untitled.sibcut';
      const res = await dlg.showSaveDialog(win, {
        title: 'Save Sibcut Project',
        defaultPath,
        filters: [{ name: 'Sibcut Project', extensions: ['sibcut'] }],
      });
      if (res.canceled || !res.filePath) {
        return { canceled: true };
      }
      let filePath = res.filePath;
      if (!filePath.toLowerCase().endsWith('.sibcut')) {
        filePath = `${filePath}.sibcut`;
      }
      allowProjectPath(filePath);
      return { canceled: false, filePath };
    },

    async writeProjectFile(_event, filePath, content) {
      assertAllowedProjectPath(filePath);
      await atomicWriteFile(path.resolve(filePath), String(content ?? ''), 'utf8');
      return { filePath };
    },

    async readProjectFile(_event, filePath) {
      assertAllowedProjectPath(filePath);
      try {
        const content = await fs.promises.readFile(path.resolve(filePath), 'utf8');
        onProjectRead?.(content);
        return content;
      } catch (err) {
        if (isNotFound(err)) return null;
        throw err;
      }
    },
  };
}

function registerStorageIpc(ipcMain, deps = {}) {
  const h = createStorageHandlers(deps);
  ipcMain.handle('sibcut:storage-paths', () => h.getPaths());
  ipcMain.handle('sibcut:storage-read-text', h.readText);
  ipcMain.handle('sibcut:storage-write-text', h.writeText);
  ipcMain.handle('sibcut:storage-read-bytes', h.readBytes);
  ipcMain.handle('sibcut:storage-write-bytes', h.writeBytes);
  ipcMain.handle('sibcut:storage-stream-open', h.openStream);
  ipcMain.handle('sibcut:storage-stream-write', h.writeStream);
  ipcMain.handle('sibcut:storage-stream-close', h.closeStream);
  ipcMain.handle('sibcut:storage-stream-abort', h.abortStream);
  ipcMain.handle('sibcut:storage-url', h.urlFor);
  ipcMain.handle('sibcut:storage-remove', h.remove);
  ipcMain.handle('sibcut:storage-list', h.list);
  ipcMain.handle('sibcut:project-open-dialog', h.openProjectDialog);
  ipcMain.handle('sibcut:project-save-dialog', h.saveProjectDialog);
  ipcMain.handle('sibcut:project-write-file', h.writeProjectFile);
  ipcMain.handle('sibcut:project-read-file', h.readProjectFile);
  return h;
}

module.exports = {
  resolveSibcutPaths,
  resolveScopedPath,
  createStorageHandlers,
  registerStorageIpc,
};
