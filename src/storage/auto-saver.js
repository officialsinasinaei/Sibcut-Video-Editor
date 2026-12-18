import { Emitter } from '../lib/emitter.js';

/**
 * A project write that hasn't answered after this long counts as failed for
 * the status and for leaving; it is still waited for before the next write
 * starts, so it can't land after a newer one.
 */
export const STALL_MS = 45_000;

/** Autosave: debounced writes after edits, with retry and status events. */
export class AutoSaver extends Emitter {
  constructor(library, store, { delay = 1200 } = {}) {
    super();
    this.library = library;
    this.store = store;
    this.delay = delay;
    this.timer = null;
    this.saving = null;
    this.status = 'saved';
    this.lastSaved = Date.now();
    this.off = store.on('change', () => this.schedule());
  }

  schedule() {
    if (this.disposed) return;
    // A write that doesn't answer still blocks the next one: keep saying so.
    if (this.stalled) this._set('error', this.error);
    else this._set('pending');
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.save(), this.delay);
  }

  _set(status, error) {
    this.status = status;
    this.emit('status', { status, error, at: this.lastSaved });
  }

  async save() {
    if (this.disposed) return;
    clearTimeout(this.timer);
    this.timer = null;
    if (this.saving) {
      // Several callers may be waiting (the timer, Save now, leaving): one goes next, the
      // others wait for it too. Two writes in flight could land out of order.
      while (this.saving) {
        await this._waitForSave();
        if (this.disposed) return;
        // Stalled: no new write beside it. It saves again when that write answers.
        if (this.stalled) {
          this._set('error', this.error);
          return;
        }
      }
      if (!this.store.dirty) return;
    }
    const revision = this.store.revision;
    const snapshot = this.store.projectForSave ? this.store.projectForSave() : structuredClone(this.store.project);
    this._set('saving');
    let wake;
    this._stallWake = new Promise((r) => (wake = r));
    const stall = setTimeout(() => {
      if (!this.saving) return;
      this.stalled = true;
      this.error = new Error('Saving is taking too long. Check disk availability.');
      this._set('error', this.error);
      wake();
    }, STALL_MS);
    this.saving = this.library
      .saveProject(snapshot)
      .then(() => {
        this.store.savedRevision = Math.max(this.store.savedRevision, revision);
        this.lastSaved = Date.now();
        this._set(this.store.dirty ? 'pending' : 'saved');
        if (this.store.dirty) this.schedule();
      })
      .catch((err) => {
        console.error(err);
        this.error = err;
        this._set('error', err);
        clearTimeout(this.timer);
        if (!this.disposed) this.timer = setTimeout(() => this.save(), 8000);
      })
      .finally(() => {
        clearTimeout(stall);
        this.saving = null;
        this.stalled = false;
        wake();
      });
    return this._waitForSave();
  }

  /** The write in flight settling, or it being declared stalled, whichever comes first. */
  _waitForSave() {
    if (!this.saving || this.stalled) return Promise.resolve();
    return Promise.race([this.saving, this._stallWake]);
  }

  /**
   * Save pending edits now. Rejects when they could not be saved, so callers
   * leaving the editor can warn first (the retry keeps going meanwhile).
   */
  async flush() {
    if (this.timer || this.store.dirty) await this.save();
    else if (this.saving) await this._waitForSave();
    if ((this.status === 'error' || this.stalled) && this.store.dirty) throw this.error || new Error("Couldn't save your changes.");
  }

  dispose() {
    // A write already in flight must settle, but cannot restart this editor's saves.
    this.disposed = true;
    clearTimeout(this.timer);
    this.timer = null;
    this.off();
  }
}
