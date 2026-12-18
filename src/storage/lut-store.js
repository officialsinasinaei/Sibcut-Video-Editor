import { fingerprint } from '../lib/ids.js';
import { parseCube, lutName } from '../model/cube.js';

/** Color LUT store shared across projects inside a storage backend. */
export class LutStore {
  constructor(backend, { onChange } = {}) {
    this.backend = backend;
    this.onChange = onChange || (() => {});
    this.luts = null; // LUT list, read on first use
    this._lutQueue = null;
  }

  /** Imported LUTs, newest first. */
  async list() {
    if (this.luts) return this.luts;
    // Shown as empty while it can't be read; read again next time.
    return this._read(false).catch(() => []);
  }

  /** The stored LUT list. Rejects when it can't be read, so a change never replaces it with a shorter one. */
  async _read(fresh = false) {
    if (this.luts && !fresh) return this.luts;
    const list = await this.backend.readJSON('luts/index.json').catch((err) => {
      if (err instanceof SyntaxError) return null;
      throw err;
    });
    const normalized = (Array.isArray(list) ? list : [])
      .filter((x) => x && typeof x.id === 'string' && /^[a-z0-9_-]{1,128}$/i.test(x.id))
      .map((x) => ({
        id: x.id,
        name: String(x.name || 'LUT').slice(0, 120),
        kind: x.kind === '1d' ? '1d' : '3d',
        size: Number(x.size) || 0,
        added: Number(x.added) || 0,
      }));
    // A cached-list read may finish after a mutation committed a newer list.
    if (fresh || !this.luts) this.luts = normalized;
    return this.luts;
  }

  /** Serialize the read/modify/write, including file removal, within and across tabs. */
  _change(fn) {
    const run = () => {
      const locks = typeof navigator !== 'undefined' ? navigator.locks : null;
      return locks?.request ? locks.request('video-studio:luts', fn) : fn();
    };
    const job = (this._lutQueue || Promise.resolve()).then(run);
    this._lutQueue = job.catch(() => {});
    return job;
  }

  /**
   * Import a .cube file: validate it, store it under its content hash and
   * add it to the LUT list. Returns { entry, lut } (lut is the parsed table).
   * Throws a readable error for files that are not valid LUTs.
   */
  async import(file) {
    const text = await file.text();
    const lut = parseCube(text);
    const id = await fingerprint(file);
    const entry = { id, name: lutName(lut, file.name), kind: lut.kind, size: lut.size, added: Date.now() };
    return this._change(async () => {
      const list = await this._read(true);
      await this.backend.writeBlob(`luts/${id}.cube`, new Blob([text], { type: 'text/plain' }));
      const next = [entry, ...list.filter((x) => x.id !== id)];
      await this.backend.writeJSON('luts/index.json', next);
      this.luts = next;
      this.onChange(this.luts);
      return { entry, lut };
    });
  }

  /** The text of a stored LUT and its display name. */
  async read(id) {
    const blob = await this.backend.readBlob(`luts/${id}.cube`);
    if (!blob) throw new Error('LUT file missing');
    const entry = (await this.list()).find((x) => x.id === id);
    return { text: await blob.text(), name: entry?.name || 'LUT' };
  }

  /** Forget a LUT (clips that use it render without it). */
  async remove(id) {
    return this._change(async () => {
      const list = await this._read(true);
      const next = list.filter((x) => x.id !== id);
      // The list changes only once the index is saved, so a failed write keeps them in step.
      await this.backend.writeJSON('luts/index.json', next);
      this.luts = next;
      await this.backend.remove(`luts/${id}.cube`).catch(() => {});
      this.onChange(this.luts);
    });
  }
}
