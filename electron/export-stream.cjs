const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { windowFrom, toBuffer, writeAll } = require('./ipc-utils.cjs');

const MAX_CLOSED_PATHS = 32;

function resolveWindowId(winOrId) {
  if (typeof winOrId === 'number' && Number.isFinite(winOrId)) return winOrId;
  if (!winOrId) return null;
  try {
    if (typeof winOrId.isDestroyed === 'function' && winOrId.isDestroyed()) return null;
    return typeof winOrId.id === 'number' ? winOrId.id : null;
  } catch {
    return null;
  }
}

function normalizePathKey(filePath, platform = process.platform) {
  const resolved = path.resolve(filePath);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Creates IPC-compatible handlers for streaming WebCodecs/Mediabunny export
 * chunks directly to the Local Filesystem without buffering in RAM.
 */
function createExportStreamHandlers(deps = {}) {
  const getWindow = deps.getWindow || ((event) => windowFrom(event, deps.BrowserWindow));
  const platform = deps.platform || process.platform;

  const active = new Map();
  const closedPaths = new Map();
  const allowedPaths = new Set();

  function allowPath(outputPath) {
    if (!outputPath || typeof outputPath !== 'string' || !path.isAbsolute(outputPath)) return false;
    allowedPaths.add(normalizePathKey(outputPath, platform));
    return true;
  }

  function isPathAllowed(outputPath) {
    if (!outputPath || typeof outputPath !== 'string' || !path.isAbsolute(outputPath)) return false;
    return allowedPaths.has(normalizePathKey(outputPath, platform));
  }

  function rememberClosed(streamId, outputPath) {
    closedPaths.set(streamId, outputPath);
    if (closedPaths.size > MAX_CLOSED_PATHS) {
      const oldest = closedPaths.keys().next().value;
      if (oldest !== undefined) closedPaths.delete(oldest);
    }
  }

  return {
    allowPath,
    isPathAllowed,

    async open(event, options = {}) {
      const outputPath = options?.outputPath;
      if (!outputPath || typeof outputPath !== 'string' || !path.isAbsolute(outputPath)) {
        throw new Error('Export outputPath must be an absolute path.');
      }
      if (!isPathAllowed(outputPath)) {
        throw new Error('Export outputPath is not allowed.');
      }
      const resolved = path.resolve(outputPath);
      await fs.promises.mkdir(path.dirname(resolved), { recursive: true });
      const handle = await fs.promises.open(resolved, 'w');
      const streamId = crypto.randomUUID();
      const win = getWindow(event);
      active.set(streamId, {
        streamId,
        outputPath: resolved,
        handle,
        windowId: resolveWindowId(win),
      });
      return { streamId, outputPath: resolved };
    },

    async write(_event, payload = {}) {
      const { streamId, data, position } = payload || {};
      const entry = active.get(streamId);
      if (!entry) {
        throw new Error(`Export stream not found or already closed: ${streamId}`);
      }
      let pos = null;
      if (position !== undefined && position !== null) {
        pos = Number(position);
        if (!Number.isSafeInteger(pos) || pos < 0) {
          throw new Error(`Invalid write position: ${position}`);
        }
      }
      const buf = toBuffer(data);
      await writeAll(entry.handle, buf, pos);
    },

    async close(_event, payload = {}) {
      const { streamId } = payload || {};
      const entry = active.get(streamId);
      if (!entry) return;
      active.delete(streamId);
      rememberClosed(streamId, entry.outputPath);
      await entry.handle.close();
      const stat = await fs.promises.stat(entry.outputPath);
      return { outputPath: entry.outputPath, size: stat.size };
    },

    async abort(_event, payload = {}) {
      const { streamId } = payload || {};
      const entry = active.get(streamId);
      if (entry) {
        active.delete(streamId);
        await entry.handle.close().catch(() => {});
        await fs.promises.rm(entry.outputPath, { force: true }).catch(() => {});
        return;
      }
      const closedPath = closedPaths.get(streamId);
      if (closedPath) {
        closedPaths.delete(streamId);
        await fs.promises.rm(closedPath, { force: true }).catch(() => {});
      }
    },

    hasActiveForWindow(winOrId) {
      const targetId = resolveWindowId(winOrId);
      if (targetId === null) return false;
      for (const entry of active.values()) {
        if (entry.windowId === targetId) return true;
      }
      return false;
    },

    async abortAllForWindow(winOrId) {
      const targetId = resolveWindowId(winOrId);
      if (targetId === null) return;
      const targets = [...active.values()].filter((entry) => entry.windowId === targetId);
      await Promise.all(targets.map((entry) => this.abort(null, { streamId: entry.streamId })));
    },
  };
}

function registerExportStreamIpc({ ipcMain, BrowserWindow }) {
  const handlers = createExportStreamHandlers({ BrowserWindow });
  ipcMain.handle('sibcut:export-stream-open', (event, options) => handlers.open(event, options));
  ipcMain.handle('sibcut:export-stream-write', (event, payload) => handlers.write(event, payload));
  ipcMain.handle('sibcut:export-stream-close', (event, payload) => handlers.close(event, payload));
  ipcMain.handle('sibcut:export-stream-abort', (event, payload) => handlers.abort(event, payload));
  return {
    allowPath: (outputPath) => handlers.allowPath(outputPath),
    isPathAllowed: (outputPath) => handlers.isPathAllowed(outputPath),
    hasActiveForWindow: (win) => handlers.hasActiveForWindow(win),
    abortAllForWindow: (win) => handlers.abortAllForWindow(win),
  };
}

module.exports = {
  createExportStreamHandlers,
  registerExportStreamIpc,
};
