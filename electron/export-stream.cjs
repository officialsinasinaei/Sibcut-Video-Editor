const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_CLOSED_PATHS = 32;

function toBuffer(data) {
  if (Buffer.isBuffer(data)) return data;
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data);
  }
  throw new TypeError('Export stream chunk data must be a Buffer, TypedArray, or ArrayBuffer.');
}

async function writeAll(handle, buf, position) {
  let offset = 0;
  let pos = position;
  while (offset < buf.byteLength) {
    const { bytesWritten } = await handle.write(buf, offset, buf.byteLength - offset, pos);
    if (bytesWritten <= 0) {
      throw new Error('Failed to write bytes to export stream.');
    }
    offset += bytesWritten;
    if (pos != null) pos += bytesWritten;
  }
}

/**
 * Creates IPC-compatible handlers for streaming WebCodecs/Mediabunny export
 * chunks directly to the Local Filesystem without buffering in RAM.
 */
function createExportStreamHandlers(deps = {}) {
  const getWindow = deps.getWindow || ((event) => (
    event?.sender && deps.BrowserWindow?.fromWebContents
      ? deps.BrowserWindow.fromWebContents(event.sender)
      : null
  ));

  const active = new Map();
  const closedPaths = new Map();

  function rememberClosed(streamId, outputPath) {
    closedPaths.set(streamId, outputPath);
    if (closedPaths.size > MAX_CLOSED_PATHS) {
      const oldest = closedPaths.keys().next().value;
      if (oldest !== undefined) closedPaths.delete(oldest);
    }
  }

  return {
    async open(event, options = {}) {
      const outputPath = options?.outputPath;
      if (!outputPath || typeof outputPath !== 'string' || !path.isAbsolute(outputPath)) {
        throw new Error('Export outputPath must be an absolute path.');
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
        windowId: win?.id ?? null,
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

    async abortAllForWindow(win) {
      if (!win) return;
      const targets = [...active.values()].filter((entry) => entry.windowId === win.id);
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
    abortAllForWindow: (win) => handlers.abortAllForWindow(win),
  };
}

module.exports = {
  createExportStreamHandlers,
  registerExportStreamIpc,
};
