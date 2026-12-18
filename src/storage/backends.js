import { getDesktopBridge } from '../desktop/bridge.js';

/**
 * Storage backends share one small interface:
 *   readJSON(path) -> object | null      (null when missing)
 *   writeJSON(path, value)
 *   readBlob(path) -> Blob | null
 *   writeBlob(path, blob, { onProgress })
 *   remove(path)                         (missing is not an error)
 *   list(dir) -> [{ name, isDir, modified, size }]
 *
 * Projects and media are always stored locally as files: on the Windows
 * filesystem via Electron IPC on desktop, or in OPFS when running in a
 * browser/dev environment (memoryBackend in tests).
 */

const STREAM_CHUNK_BYTES = 1 << 20; // 1 MB

function isMissing(err) {
  const code = String(err?.code || err?.error?.code || '');
  const msg = String(err?.message || err?.error?.message || err || '');
  return code === 'subject_does_not_exist' || code === 'not_found' || code === 'dest_does_not_exist' || err?.status === 404 || err?.name === 'NotFoundError' || /does not exist|not found|no such/i.test(msg);
}

/** Origin private file system backend (browser/dev fallback and optional local media cache). */
export function opfsBackend(root = 'video-studio') {
  const rootDir = async () => {
    const top = await navigator.storage.getDirectory();
    return top.getDirectoryHandle(root, { create: true });
  };
  const resolve = async (path, { create = false, dir = false } = {}) => {
    const parts = path.split('/').filter(Boolean);
    let d = await rootDir();
    const last = dir ? null : parts.pop();
    for (const part of parts) d = await d.getDirectoryHandle(part, { create });
    return dir ? d : { dir: d, name: last };
  };
  const backend = {
    kind: 'local',
    async readBlob(path) {
      try {
        const { dir, name } = await resolve(path);
        const fh = await dir.getFileHandle(name);
        return await fh.getFile();
      } catch (err) {
        if (isMissing(err) || err?.name === 'TypeMismatchError') return null;
        throw err;
      }
    },
    async writeBlob(path, blob) {
      const { dir, name } = await resolve(path, { create: true });
      const existed = await dir.getFileHandle(name).then(() => true, () => false);
      const fh = await dir.getFileHandle(name, { create: true });
      let w = null;
      try {
        w = await fh.createWritable();
        await w.write(blob);
        await w.close();
      } catch (err) {
        // A write that fails (the disk is full) must not leave the empty file made above: it
        // would later be listed, and read, as if the media had been stored.
        await w?.abort?.().catch(() => {});
        if (!existed) await dir.removeEntry(name).catch(() => {});
        throw err;
      }
    },
    async readJSON(path) {
      const blob = await backend.readBlob(path);
      if (!blob) return null;
      const text = await blob.text();
      return text ? JSON.parse(text) : null;
    },
    async writeJSON(path, value) {
      await backend.writeBlob(path, new Blob([JSON.stringify(value)], { type: 'application/json' }));
    },
    async remove(path) {
      try {
        const { dir, name } = await resolve(path);
        await dir.removeEntry(name, { recursive: true });
      } catch (err) {
        if (!isMissing(err)) throw err;
      }
    },
    async list(path) {
      try {
        const d = await resolve(path, { dir: true });
        const out = [];
        for await (const [name, h] of d.entries()) {
          if (h.kind === 'directory') out.push({ name, isDir: true, modified: 0, size: 0 });
          else {
            const f = await h.getFile();
            out.push({ name, isDir: false, modified: f.lastModified, size: f.size });
          }
        }
        return out;
      } catch (err) {
        if (isMissing(err)) return [];
        throw err;
      }
    },
  };
  return backend;
}

export function opfsAvailable() {
  return typeof navigator !== 'undefined' && Boolean(navigator.storage?.getDirectory);
}

/** In-memory backend for tests. */
export function memoryBackend(seed = {}) {
  const files = new Map(Object.entries(seed));
  const backend = {
    kind: 'memory',
    files,
    writes: 0,
    failNext: 0,
    async tick() {
      if (backend.failNext > 0) {
        backend.failNext--;
        throw new Error('Simulated network failure');
      }
    },
    async readJSON(path) {
      await backend.tick();
      return files.has(path) ? JSON.parse(files.get(path)) : null;
    },
    async writeJSON(path, value) {
      await backend.tick();
      backend.writes++;
      files.set(path, JSON.stringify(value));
    },
    async readBlob(path) {
      await backend.tick();
      return files.has(path) ? files.get(path) : null;
    },
    async writeBlob(path, blob) {
      await backend.tick();
      backend.writes++;
      files.set(path, blob);
    },
    async remove(path) {
      await backend.tick();
      for (const key of [...files.keys()]) if (key === path || key.startsWith(path + '/')) files.delete(key);
    },
    async list(dir) {
      await backend.tick();
      const prefix = dir.endsWith('/') ? dir : dir + '/';
      const names = new Map();
      for (const key of files.keys()) {
        if (!key.startsWith(prefix)) continue;
        const [first, ...more] = key.slice(prefix.length).split('/');
        names.set(first, more.length > 0);
      }
      const sizeOf = (name) => {
        const v = files.get(prefix + name);
        return typeof v === 'string' ? v.length : v?.size || 0;
      };
      return [...names].map(([name, isDir]) => ({ name, isDir, modified: Date.now(), size: isDir ? 0 : sizeOf(name) }));
    },
  };
  return backend;
}

export function desktopStorageAvailable() {
  const bridge = getDesktopBridge();
  return Boolean(bridge?.storage && typeof bridge.storage.readText === 'function');
}

/**
 * Windows Local Filesystem backend over Electron `sibcutDesktop` IPC.
 * `scope` is `'library'` (projects, index, media, LUTs) or `'cache'` (%LocalAppData%\Sibcut\Cache).
 */
export function desktopBackend(bridge = getDesktopBridge(), scope = 'library') {
  if (!bridge?.storage) throw new Error('Desktop storage bridge is unavailable.');
  const { storage } = bridge;
  return {
    kind: 'local',
    scope,
    isDesktop: true,
    async readJSON(path) {
      const text = await storage.readText(scope, path);
      return text ? JSON.parse(text) : null;
    },
    async writeJSON(path, value) {
      await storage.writeText(scope, path, JSON.stringify(value));
    },
    async readBlob(path) {
      const bytes = await storage.readBytes(scope, path);
      if (bytes == null) return null;
      return new Blob([bytes]);
    },
    async writeBlob(path, blob, opts) {
      const canStream = typeof storage.openStream === 'function'
        && typeof storage.writeStream === 'function'
        && typeof storage.closeStream === 'function';
      if (canStream && !(blob instanceof Uint8Array) && !(blob instanceof ArrayBuffer)) {
        const src = typeof blob?.slice === 'function' ? blob : new Blob([blob]);
        const total = Number(src.size) || 0;
        const { streamId } = await storage.openStream(scope, path);
        try {
          if (total === 0) {
            opts?.onProgress?.(1);
          } else {
            let offset = 0;
            while (offset < total) {
              const end = Math.min(total, offset + STREAM_CHUNK_BYTES);
              const chunkBuf = await src.slice(offset, end).arrayBuffer();
              await storage.writeStream(streamId, new Uint8Array(chunkBuf), offset);
              offset = end;
              opts?.onProgress?.(offset / total);
            }
          }
          await storage.closeStream(streamId);
          return;
        } catch (err) {
          await storage.abortStream?.(streamId)?.catch?.(() => {});
          throw err;
        }
      }
      if (canStream && (blob instanceof Uint8Array || blob instanceof ArrayBuffer)) {
        const bytes = blob instanceof Uint8Array ? blob : new Uint8Array(blob);
        const total = bytes.byteLength;
        if (total > STREAM_CHUNK_BYTES) {
          const { streamId } = await storage.openStream(scope, path);
          try {
            let offset = 0;
            while (offset < total) {
              const end = Math.min(total, offset + STREAM_CHUNK_BYTES);
              await storage.writeStream(streamId, bytes.subarray(offset, end), offset);
              offset = end;
              opts?.onProgress?.(offset / total);
            }
            await storage.closeStream(streamId);
            return;
          } catch (err) {
            await storage.abortStream?.(streamId)?.catch?.(() => {});
            throw err;
          }
        }
        await storage.writeBytes(scope, path, bytes);
        opts?.onProgress?.(1);
        return;
      }
      let bytes;
      if (blob instanceof Uint8Array) bytes = blob;
      else if (blob instanceof ArrayBuffer) bytes = new Uint8Array(blob);
      else if (typeof blob?.arrayBuffer === 'function') bytes = new Uint8Array(await blob.arrayBuffer());
      else bytes = new Uint8Array(await new Blob([blob]).arrayBuffer());
      await storage.writeBytes(scope, path, bytes);
      opts?.onProgress?.(1);
    },
    async remove(path) {
      await storage.remove(scope, path);
    },
    async list(dir) {
      const items = await storage.list(scope, dir);
      return Array.isArray(items) ? items : [];
    },
  };
}
