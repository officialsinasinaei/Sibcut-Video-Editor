/**
 * Exact frames decoded with WebCodecs (through Mediabunny) for the preview.
 * Used when a media element cannot show the wanted frame yet, while paused or
 * scrubbing, or as the immutable hardware decode source for cutout clips.
 * Keeps one decoder per file and clones immutable snapshots so pooled
 * CanvasSink buffers are never mutated out from under async inference or GL.
 */
import { Input, BlobSource, ALL_FORMATS, CanvasSink } from 'mediabunny';
import { FRAME_SLACK } from '../lib/time.js';
import { mediaSourceFor } from '../storage/library.js';

function cloneCanvasSnapshot(srcCanvas) {
  if (!srcCanvas) return null;
  const w = srcCanvas.width || 0;
  const h = srcCanvas.height || 0;
  if (!w || !h) return srcCanvas;
  const copy = typeof OffscreenCanvas === 'function'
    ? new OffscreenCanvas(w, h)
    : Object.assign(document.createElement('canvas'), { width: w, height: h });
  const ctx = copy.getContext?.('2d');
  if (!ctx) return srcCanvas;
  ctx.drawImage(srcCanvas, 0, 0, w, h);
  return copy;
}

function releaseSnap(snap) {
  if (snap?.canvas && snap.cloned !== false && !snap.handedOut) {
    try {
      snap.canvas.width = 0;
      snap.canvas.height = 0;
    } catch {}
  }
}

/**
 * Release a Mediabunny CanvasSink's pooled backing canvases.
 * mediabunny@1.61.3 CanvasSink has no `.dispose()` method and retains `_canvasPool`.
 */
function releaseCanvasSink(sink) {
  if (!sink) return;
  try {
    if (typeof sink.dispose === 'function') sink.dispose();
  } catch {}
  const pool = sink._canvasPool;
  if (Array.isArray(pool)) {
    for (let i = 0; i < pool.length; i++) {
      const c = pool[i];
      if (c) {
        try {
          c.width = 0;
          c.height = 0;
        } catch {}
        pool[i] = null;
      }
    }
    pool.length = 0;
  }
}

function takeSnap(snap, fallbackTs) {
  const c = snap?.canvas;
  if (!c || !(c.width > 0 && c.height > 0)) return null;
  if (snap.handedOut) {
    const copy = cloneCanvasSnapshot(c);
    return copy ? { canvas: copy, ts: snap.ts ?? fallbackTs } : null;
  }
  snap.handedOut = true;
  return { canvas: c, ts: snap.ts ?? fallbackTs };
}

export class FrameSource {
  /** sourceFor(asset): Mediabunny Source (default streaming via library.mediaSource). */
  constructor({ library, onFrame, height = 720, blobFor, sourceFor }) {
    this.library = library;
    this.blobFor = blobFor || ((asset) => library.mediaBlob(asset));
    this.sourceFor = sourceFor || (blobFor
      ? async (asset) => new BlobSource(await blobFor(asset))
      : (asset) => mediaSourceFor(library, asset));
    this.onFrame = onFrame;
    this.height = height;
    this.entries = new Map(); // assetId -> { track, sink, exactSink, pairSink, input, ... }
  }

  async _open(asset) {
    let source;
    try {
      source = await this.sourceFor(asset);
    } catch (err) {
      // Reading the file failed (a network error, say): worth trying again later.
      throw Object.assign(new Error(err?.message || 'read failed'), { retry: true });
    }
    const input = new Input({ source, formats: ALL_FORMATS });
    try {
      const track = await input.getPrimaryVideoTrack();
      if (!track || !(await track.canDecode())) throw new Error('cannot decode');
      const h = Math.min(this.height, asset.height || this.height);
      return { input, track, h };
    } catch (err) {
      input.dispose();
      throw err;
    }
  }

  /** Whether container metadata + primary video track for `asset` are already open. */
  isReady(asset) {
    return Boolean(this.entries.get(asset?.id)?.track);
  }

  /** Whether decoding permanently failed for `asset` (no WebCodecs stream available). */
  isFailed(asset) {
    return Boolean(this.entries.get(asset?.id)?.failed);
  }

  /**
   * A decoder that could not start or failed. A file that could not be read
   * is tried again after a pause growing from 2 s to a minute (with a redraw
   * then); one that cannot be decoded is given up on.
   */
  _failed(asset, e, err) {
    if (!this._current(asset, e)) return;
    if (e.track || !err?.retry || this.disposed) {
      e.failed = true;
      return;
    }
    e.opening = null;
    e.tries = (e.tries || 0) + 1;
    const wait = Math.min(60_000, 2000 * 2 ** (e.tries - 1));
    e.retryAt = Date.now() + wait;
    clearTimeout(e.timer);
    e.timer = setTimeout(() => {
      if (this._current(asset, e)) this.onFrame?.();
    }, wait);
  }

  _current(asset, e) {
    return !this.disposed && this.entries.get(asset.id) === e;
  }

  /** Whether the decoder of an entry may be asked for frames now. */
  _usable(e) {
    return !e.failed && !(e.retryAt > Date.now());
  }

  _entry(asset, sec) {
    let e = this.entries.get(asset.id);
    if (!e) {
      e = {
        _sink: null,
        _exactSink: null,
        _pairSink: null,
        exactLock: Promise.resolve(),
        exactIter: null,
        exactCur: null,
        exactNext: null,
        exactLastSec: -Infinity,
        exactEnded: false,
        track: null,
        h: this.height,
        input: null,
        busy: false,
        want: sec,
        frame: null,
        failed: false,
        opening: null,
        pair: null,
        pairWant: null,
        pairBusy: false,
      };
      // Lazy CanvasSink getters keep `e.sink` / `e.exactSink` / `e.pairSink` compatible
      // without allocating unused decoders for assets only accessed via openStream/decodeExact.
      Object.defineProperties(e, {
        sink: {
          configurable: true,
          enumerable: true,
          get() {
            if (!this._sink && this.track) {
              this._sink = new CanvasSink(this.track, { height: this.h, fit: 'contain', poolSize: 2 });
            }
            return this._sink;
          },
          set(v) { this._sink = v; },
        },
        exactSink: {
          configurable: true,
          enumerable: true,
          get() {
            if (!this._exactSink && this.track) {
              this._exactSink = new CanvasSink(this.track, { height: this.h, fit: 'contain', poolSize: 3 });
            }
            return this._exactSink;
          },
          set(v) { this._exactSink = v; },
        },
        pairSink: {
          configurable: true,
          enumerable: true,
          get() {
            if (!this._pairSink && this.track) {
              this._pairSink = new CanvasSink(this.track, { height: this.h, fit: 'contain', poolSize: 4 });
            }
            return this._pairSink;
          },
          set(v) { this._pairSink = v; },
        },
      });
      this.entries.set(asset.id, e);
    }
    return e;
  }

  async _ready(asset, e) {
    if (!e.track) {
      e.opening ||= this._open(asset);
      const { input, track, h } = await e.opening;
      // Forgotten (or the source disposed) while it opened: close what it opened.
      if (!this._current(asset, e)) {
        input.dispose();
        throw new Error('gone');
      }
      if (e.track) return;
      e.input = input;
      e.track = track;
      e.h = h;
    }
  }

  _releaseSnap(snap) {
    releaseSnap(snap);
  }

  async _closeExactIter(e) {
    const it = e?.exactIter;
    if (!e) return;
    e.exactIter = null;
    releaseSnap(e.exactCur);
    releaseSnap(e.exactNext);
    e.exactCur = null;
    e.exactNext = null;
    e.exactLastSec = -Infinity;
    e.exactEnded = false;
    if (it) await it.return?.().catch(() => {});
  }

  /**
   * Decode a single exact frame at `sec` and return an owned immutable
   * `{ canvas, ts }` snapshot (safe across async ONNX inference & seeks).
   * Reuses a sequential iterator across small forward scrub deltas instead of
   * re-seeking to an earlier keyframe on every pointer move.
   */
  async decodeExact(asset, sec, checkActive = null) {
    if (this.disposed) return null;
    const e = this._entry(asset, sec);
    if (!this._usable(e)) return null;
    const targetSec = Math.max(0, sec);
    const task = async () => {
      if (checkActive && !checkActive()) return null;
      await this._ready(asset, e);
      const exactSink = e.exactSink;
      if (!this._current(asset, e) || !exactSink || (checkActive && !checkActive())) return null;

      // Fast path: reuse warm sequential iterator if scrubbing forward within ~0.45s.
      const refTs = e.exactCur?.ts ?? e.exactLastSec;
      const forwardSmall = e.exactIter && !e.exactEnded && targetSec >= refTs - 1e-4 && (targetSec - refTs) <= 0.45;
      if (forwardSmall && typeof exactSink.canvases === 'function') {
        if (e.exactNext && e.exactNext.ts <= targetSec + FRAME_SLACK) {
          releaseSnap(e.exactCur);
          e.exactCur = e.exactNext;
          e.exactNext = null;
        }
        const needAdvance = !e.exactNext && (!e.exactCur || targetSec > e.exactCur.ts + 1e-4);
        if (needAdvance) {
          while (!e.exactEnded) {
            const nxt = await e.exactIter.next();
            if (!this._current(asset, e) || (checkActive && !checkActive())) {
              await this._closeExactIter(e);
              return null;
            }
            if (nxt.done) {
              e.exactEnded = true;
              break;
            }
            const snap = { canvas: cloneCanvasSnapshot(nxt.value.canvas), ts: nxt.value.timestamp, handedOut: false };
            if (!e.exactCur || snap.ts <= targetSec + FRAME_SLACK) {
              releaseSnap(e.exactCur);
              e.exactCur = snap;
            } else {
              e.exactNext = snap;
              break;
            }
          }
        }
        e.exactLastSec = targetSec;
        const hit = e.exactCur || e.exactNext;
        if (hit?.canvas) {
          const out = takeSnap(hit, targetSec);
          if (out) return out;
          if (hit === e.exactCur) e.exactCur = null;
          else e.exactNext = null;
        }
      }

      // Open sequential cursor for forward continuity when `canvases` is available.
      // Return the first decoded frame immediately without blocking on a 2nd frame read.
      await this._closeExactIter(e);
      if (typeof exactSink.canvases === 'function') {
        const it = exactSink.canvases(targetSec + FRAME_SLACK);
        let kept = false;
        try {
          const r1 = await it.next();
          if (!this._current(asset, e) || (checkActive && !checkActive())) {
            return null;
          }
          if (!r1.done && r1.value?.canvas) {
            e.exactIter = it;
            e.exactCur = { canvas: cloneCanvasSnapshot(r1.value.canvas), ts: r1.value.timestamp, handedOut: false };
            e.exactEnded = false;
            e.exactNext = null;
            e.exactLastSec = targetSec;
            kept = true;
            return takeSnap(e.exactCur, targetSec);
          }
        } finally {
          if (!kept) await it.return?.().catch(() => {});
        }
      }

      const f = await exactSink.getCanvas(targetSec + FRAME_SLACK);
      if (!this._current(asset, e) || !f?.canvas || (checkActive && !checkActive())) return null;
      const canvas = cloneCanvasSnapshot(f.canvas);
      return canvas ? { canvas, ts: f.timestamp ?? targetSec } : null;
    };
    const next = e.exactLock.then(task, task);
    e.exactLock = next.catch(() => {});
    try {
      return await next;
    } catch {
      return null;
    }
  }

  /**
   * Open a fast sequential hardware-decode stream starting at `startSec` for
   * forward playback lookahead. Automatically signals `{ jump: true }` on
   * reverse playback or large seeks so callers can fall back to `decodeExact`.
   */
  async openStream(asset, startSec) {
    if (this.disposed) return null;
    const e = this._entry(asset, startSec);
    if (!this._usable(e)) return null;
    let streamSink = null;
    let iter = null;
    let cur = null;
    let next = null;
    let ended = false;
    let closed = false;
    let lastAsked = Math.max(0, startSec);

    const teardown = async () => {
      if (closed) return;
      closed = true;
      releaseSnap(cur);
      releaseSnap(next);
      cur = null;
      next = null;
      try {
        await iter?.return?.();
      } catch {}
      iter = null;
      releaseCanvasSink(streamSink);
      streamSink = null;
    };

    try {
      await this._ready(asset, e);
      if (!this._current(asset, e) || !e.track) return null;
      streamSink = new CanvasSink(e.track, { height: e.h, fit: 'contain', poolSize: 3 });
      iter = streamSink.canvases(Math.max(0, startSec + FRAME_SLACK));
      const pull = async () => {
        if (ended || closed || !this._current(asset, e)) return null;
        const r = await iter.next();
        if (closed || !this._current(asset, e)) return null;
        if (r.done) {
          ended = true;
          return null;
        }
        const snap = { canvas: cloneCanvasSnapshot(r.value.canvas), ts: r.value.timestamp, cloned: true, handedOut: false };
        if (closed || !this._current(asset, e)) {
          releaseSnap(snap);
          return null;
        }
        return snap;
      };
      cur = await pull();
      next = await pull();
      if (closed || !this._current(asset, e)) {
        await teardown();
        return null;
      }
      return {
        async at(targetSec) {
          if (closed || !e.input || e.failed) return { jump: true };
          const sec = Math.max(0, targetSec);
          if (sec < lastAsked - 1e-4) return { jump: true };
          const refTs = cur?.ts ?? lastAsked;
          if (sec - refTs > 0.35) return { jump: true };
          lastAsked = sec;
          let bestRaw = null;
          try {
            if (next && next.ts <= sec + FRAME_SLACK) {
              releaseSnap(cur);
              cur = null;
              bestRaw = next;
              next = null;
              while (!ended && !closed && !e.failed) {
                const r = await iter.next();
                if (closed || !e.input || e.failed) {
                  if (bestRaw?.cloned) releaseSnap(bestRaw);
                  bestRaw = null;
                  return null;
                }
                if (r.done) {
                  ended = true;
                  break;
                }
                const ts = r.value.timestamp;
                if (ts <= sec + FRAME_SLACK) {
                  // Skip intermediate frames without cloning their canvas backing store.
                  if (bestRaw?.cloned) releaseSnap(bestRaw);
                  bestRaw = { canvas: r.value.canvas, ts, cloned: false, handedOut: false };
                } else {
                  if (bestRaw) {
                    cur = bestRaw.cloned
                      ? bestRaw
                      : { canvas: cloneCanvasSnapshot(bestRaw.canvas), ts: bestRaw.ts, cloned: true, handedOut: false };
                    bestRaw = null;
                  }
                  next = { canvas: cloneCanvasSnapshot(r.value.canvas), ts, cloned: true, handedOut: false };
                  break;
                }
              }
              if (bestRaw) {
                cur = bestRaw.cloned
                  ? bestRaw
                  : { canvas: cloneCanvasSnapshot(bestRaw.canvas), ts: bestRaw.ts, cloned: true, handedOut: false };
                bestRaw = null;
              }
              if (closed) {
                releaseSnap(cur);
                releaseSnap(next);
                cur = next = null;
                return null;
              }
            }
          } catch {
            if (bestRaw?.cloned) releaseSnap(bestRaw);
            await teardown();
            return { jump: true };
          }
          const hit = cur || next;
          if (!hit?.canvas) return null;
          return takeSnap(hit, sec) || { jump: true };
        },
        close: teardown,
      };
    } catch {
      await teardown();
      return null;
    }
  }

  /** Last decoded frame for the asset if it is within tolerance of sec. */
  get(asset, sec, tolerance) {
    const e = this.entries.get(asset.id);
    if (!e?.frame) return null;
    return Math.abs(e.frame.sec - sec) <= tolerance ? e.frame : null;
  }

  /** Nearest decoded frame regardless of time (better than a black frame). */
  any(asset) {
    return this.entries.get(asset.id)?.frame || null;
  }

  request(asset, sec) {
    if (this.disposed) return;
    const e = this._entry(asset, sec);
    if (!this._usable(e)) return;
    e.want = sec;
    if (!e.busy) this._run(asset, e);
  }

  async _run(asset, e) {
    e.busy = true;
    try {
      await this._ready(asset, e);
      const sink = e.sink;
      while (this._current(asset, e) && sink && e.want !== null) {
        const sec = e.want;
        e.want = null;
        if (e.frame && Math.abs(e.frame.sec - sec) < 1e-4) continue;
        // A frame stamped a hair after sec (millisecond timestamps) is the one meant, as in exports.
        const wrapped = await sink.getCanvas(sec + FRAME_SLACK);
        if (!this._current(asset, e)) return;
        if (wrapped) {
          // Remember the time asked for so tolerance checks match the request.
          e.frame = { sec, canvas: wrapped.canvas, ts: wrapped.timestamp, version: (e.frame?.version || 0) + 1 };
          this.onFrame?.();
        }
      }
    } catch (err) {
      this._failed(asset, e, err);
    } finally {
      e.busy = false;
    }
  }

  /**
   * The two consecutive frames around sec: { a, b, version } with a and b
   * as { canvas, ts } (b null at the end of the file). Returns the decoded
   * pair when it covers sec, else null and decodes it (onFrame follows).
   */
  pair(asset, sec) {
    if (this.disposed) return null;
    const e = this._entry(asset, sec);
    if (covers(e.pair, sec)) return e.pair;
    if (!this._usable(e)) return null;
    e.pairWant = sec;
    if (!e.pairBusy) this._runPair(asset, e);
    return null;
  }

  async _runPair(asset, e) {
    e.pairBusy = true;
    try {
      await this._ready(asset, e);
      const pairSink = e.pairSink;
      while (this._current(asset, e) && pairSink && e.pairWant !== null) {
        const sec = e.pairWant;
        e.pairWant = null;
        if (covers(e.pair, sec)) continue;
        const it = pairSink.canvases(sec + FRAME_SLACK);
        try {
          const first = await it.next();
          if (!this._current(asset, e)) return;
          if (first.done) continue;
          const second = await it.next();
          if (!this._current(asset, e)) return;
          const b = second.done ? null : { canvas: second.value.canvas, ts: second.value.timestamp };
          e.pair = { a: { canvas: first.value.canvas, ts: first.value.timestamp }, b, version: (e.pair?.version || 0) + 1 };
        } finally {
          await it.return?.();
        }
        if (!this._current(asset, e)) return;
        this.onFrame?.();
      }
    } catch (err) {
      this._failed(asset, e, err);
    } finally {
      e.pairBusy = false;
    }
  }

  /** Drop the decoder of an asset (its file went away, e.g. a deleted proxy). */
  forget(assetId) {
    const e = this.entries.get(assetId);
    if (!e) return;
    this.entries.delete(assetId);
    clearTimeout(e.timer);
    e.track = null;
    void this._closeExactIter(e);
    releaseCanvasSink(e._sink);
    releaseCanvasSink(e._exactSink);
    releaseCanvasSink(e._pairSink);
    // A decoder still opening is closed by _ready once it is open.
    e.input?.dispose();
  }

  dispose() {
    this.disposed = true;
    for (const e of this.entries.values()) {
      clearTimeout(e.timer);
      e.track = null;
      void this._closeExactIter(e);
      releaseCanvasSink(e._sink);
      releaseCanvasSink(e._exactSink);
      releaseCanvasSink(e._pairSink);
      e.input?.dispose();
    }
    this.entries.clear();
  }
}

/** Whether a decoded pair holds the frame shown at sec (and the one after it). */
function covers(pair, sec) {
  if (!pair) return false;
  return pair.a.ts <= sec + FRAME_SLACK && (!pair.b || sec + FRAME_SLACK < pair.b.ts);
}
