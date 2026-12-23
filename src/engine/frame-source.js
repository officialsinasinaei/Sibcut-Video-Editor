/**
 * Exact frames decoded with WebCodecs (through Mediabunny) for the preview.
 * Keeps zero-copy `VideoFrame` instances directly when unrotated/unflipped
 * `VideoSampleSink` output is available (calling `.close()` deterministically on
 * release), and recycles a small bounded canvas pool for rotated/CanvasSink frames
 * so playback never churns fresh full-size OffscreenCanvases every frame.
 */
import * as Mediabunny from 'mediabunny';
import { Input, BlobSource, ALL_FORMATS, CanvasSink } from 'mediabunny';
import { FRAME_SLACK } from '../lib/time.js';
import { mediaSourceFor } from '../storage/library.js';
import { isVideoFrame, frameDims, isClosedFrame, releaseFrameSurface } from './frame-cache.js';

const MAX_CANVAS_POOL = 16;

function makeWritableCanvas(w, h) {
  return typeof OffscreenCanvas === 'function'
    ? new OffscreenCanvas(w, h)
    : Object.assign(document.createElement('canvas'), { width: w, height: h });
}

function isPoolableCanvas(src) {
  return Boolean(
    src
    && typeof src === 'object'
    && typeof src.getContext === 'function'
    && typeof src.close !== 'function'
    && !isVideoFrame(src),
  );
}

function zeroCanvas(c) {
  if (!c) return;
  try {
    c.width = 0;
    c.height = 0;
  } catch {}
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
        zeroCanvas(c);
        pool[i] = null;
      }
    }
    pool.length = 0;
  }
}

function closeSample(s) {
  if (!s) return;
  try { s.close?.(); } catch {}
}

function getSampleSinkClass() {
  try {
    const cls = Mediabunny.VideoSampleSink;
    return typeof cls === 'function' ? cls : null;
  } catch {
    return null;
  }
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
    this._canvasPool = [];
  }

  _acquireCanvas(w, h) {
    for (let i = this._canvasPool.length - 1; i >= 0; i--) {
      const c = this._canvasPool[i];
      if (c && c.width === w && c.height === h) {
        this._canvasPool.splice(i, 1);
        return c;
      }
    }
    if (this._canvasPool.length > 0) {
      const c = this._canvasPool.pop();
      try {
        c.width = w;
        c.height = h;
        return c;
      } catch {
        zeroCanvas(c);
      }
    }
    return makeWritableCanvas(w, h);
  }

  /** Return an evicted writable canvas to the small reuse pool (returns true if recycled). */
  recycleCanvas(canvas) {
    if (this.disposed || !isPoolableCanvas(canvas)) return false;
    if (this._canvasPool.length >= MAX_CANVAS_POOL) return false;
    if (this._canvasPool.includes(canvas)) return true;
    const { w, h } = frameDims(canvas);
    if (!(w > 0 && h > 0)) return false;
    this._canvasPool.push(canvas);
    return true;
  }

  _clearCanvasPool() {
    while (this._canvasPool.length) zeroCanvas(this._canvasPool.pop());
  }

  _cloneSnapshot(src) {
    if (!src) return null;
    if (isVideoFrame(src)) {
      if (isClosedFrame(src)) return null;
      if (typeof src.clone === 'function') {
        try { return src.clone(); } catch { return null; }
      }
      return null;
    }
    const { w, h } = frameDims(src);
    if (!w || !h) return src;
    const copy = this._acquireCanvas(w, h);
    const ctx = copy.getContext?.('2d');
    if (!ctx) {
      this.recycleCanvas(copy);
      return src;
    }
    ctx.drawImage(src, 0, 0, w, h);
    return copy;
  }

  /**
   * Convert a Mediabunny VideoSample into a zero-copy VideoFrame when unrotated
   * & unflipped, or draw it upright & scaled into a pooled canvas otherwise.
   * Always closes the VideoSample so decoder buffers never leak.
   */
  _sampleToFrame(sample, maxH) {
    if (!sample) return null;
    try {
      const hasRotation = Boolean(sample.rotation || sample.flip);
      if (!hasRotation && typeof sample.toVideoFrame === 'function' && typeof VideoFrame === 'function') {
        try {
          const vf = sample.toVideoFrame();
          if (vf && !isClosedFrame(vf)) return vf;
          vf?.close?.();
        } catch {
          // Fall through to upright canvas draw.
        }
      }
      const dw = sample.displayWidth || sample.codedWidth || 0;
      const dh = sample.displayHeight || sample.codedHeight || 0;
      if (!(dw > 0 && dh > 0)) return null;
      const scale = (maxH > 0 && dh > maxH) ? (maxH / dh) : 1;
      const tw = Math.max(2, Math.round(dw * scale));
      const th = Math.max(2, Math.round(dh * scale));
      const canvas = this._acquireCanvas(tw, th);
      const ctx = canvas.getContext?.('2d');
      if (!ctx || typeof sample.draw !== 'function') {
        this.recycleCanvas(canvas);
        return null;
      }
      sample.draw(ctx, 0, 0, tw, th);
      return canvas;
    } finally {
      closeSample(sample);
    }
  }

  _releaseSnap(snap) {
    const c = snap?.canvas;
    if (!c || snap.handedOut) return;
    if (isVideoFrame(c) || typeof c.close === 'function') {
      releaseFrameSurface(c);
      return;
    }
    if (snap.cloned !== false && !this.recycleCanvas(c)) {
      zeroCanvas(c);
    }
  }

  _takeSnap(snap, fallbackTs) {
    const c = snap?.canvas;
    if (!c || isClosedFrame(c)) return null;
    if (snap.handedOut) {
      const copy = this._cloneSnapshot(c);
      return copy ? { canvas: copy, ts: snap.ts ?? fallbackTs } : null;
    }
    snap.handedOut = true;
    return { canvas: c, ts: snap.ts ?? fallbackTs };
  }

  _canUseSampleSink() {
    return getSampleSinkClass() !== null;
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
        _exactSampleSink: null,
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

  async _closeExactIter(e) {
    const it = e?.exactIter;
    if (!e) return;
    e.exactIter = null;
    this._releaseSnap(e.exactCur);
    this._releaseSnap(e.exactNext);
    e.exactCur = null;
    e.exactNext = null;
    e.exactLastSec = -Infinity;
    e.exactEnded = false;
    e.exactUsesSamples = false;
    if (it) await it.return?.().catch(() => {});
  }

  /**
   * Decode a single exact frame at `sec` and return an owned immutable
   * `{ canvas, ts }` snapshot (zero-copy `VideoFrame` when available, otherwise
   * pooled upright canvas). Reuses a sequential iterator across small forward
   * scrub deltas instead of re-seeking to an earlier keyframe on every move.
   */
  async decodeExact(asset, sec, checkActive = null) {
    if (this.disposed) return null;
    const e = this._entry(asset, sec);
    if (!this._usable(e)) return null;
    const targetSec = Math.max(0, sec);
    const task = async () => {
      if (checkActive && !checkActive()) return null;
      await this._ready(asset, e);
      if (!this._current(asset, e) || !e.track || (checkActive && !checkActive())) return null;

      // Prefer zero-copy VideoSampleSink unless a caller explicitly injected a custom CanvasSink (`e._exactSink`).
      const SampleSink = !e._exactSink ? getSampleSinkClass() : null;
      if (SampleSink) {
        if (!e._exactSampleSink) e._exactSampleSink = new SampleSink(e.track);
        const sampleSink = e._exactSampleSink;
        if (typeof sampleSink.samples === 'function') {
          const refTs = e.exactCur?.ts ?? e.exactLastSec;
          const forwardSmall = e.exactIter && e.exactUsesSamples && !e.exactEnded && targetSec >= refTs - 1e-4 && (targetSec - refTs) <= 0.45;
          if (forwardSmall) {
            if (e.exactNext && e.exactNext.ts <= targetSec + FRAME_SLACK) {
              this._releaseSnap(e.exactCur);
              e.exactCur = e.exactNext;
              e.exactNext = null;
            }
            const needAdvance = !e.exactNext && (!e.exactCur || targetSec > e.exactCur.ts + 1e-4);
            if (needAdvance) {
              let bestSample = null;
              try {
                while (!e.exactEnded) {
                  const nxt = await e.exactIter.next();
                  if (!this._current(asset, e) || (checkActive && !checkActive())) {
                    closeSample(nxt?.value);
                    closeSample(bestSample);
                    bestSample = null;
                    await this._closeExactIter(e);
                    return null;
                  }
                  if (nxt.done) {
                    e.exactEnded = true;
                    break;
                  }
                  const s = nxt.value;
                  if (s.timestamp <= targetSec + FRAME_SLACK) {
                    closeSample(bestSample);
                    bestSample = s;
                  } else {
                    if (bestSample) {
                      const bts = bestSample.timestamp;
                      const f = this._sampleToFrame(bestSample, e.h);
                      bestSample = null;
                      if (f) {
                        this._releaseSnap(e.exactCur);
                        e.exactCur = { canvas: f, ts: bts, cloned: true, handedOut: false };
                      }
                    }
                    const nextTs = s.timestamp;
                    const nf = this._sampleToFrame(s, e.h);
                    if (nf) e.exactNext = { canvas: nf, ts: nextTs, cloned: true, handedOut: false };
                    break;
                  }
                }
                if (bestSample) {
                  const bts = bestSample.timestamp;
                  const f = this._sampleToFrame(bestSample, e.h);
                  bestSample = null;
                  if (f) {
                    this._releaseSnap(e.exactCur);
                    e.exactCur = { canvas: f, ts: bts, cloned: true, handedOut: false };
                  }
                }
              } finally {
                closeSample(bestSample);
              }
            }
            e.exactLastSec = targetSec;
            const hit = e.exactCur || e.exactNext;
            if (hit?.canvas) {
              const out = this._takeSnap(hit, targetSec);
              if (out) return out;
              if (hit === e.exactCur) e.exactCur = null;
              else e.exactNext = null;
            }
          }

          await this._closeExactIter(e);
          const it = sampleSink.samples(targetSec + FRAME_SLACK);
          let kept = false;
          try {
            const r1 = await it.next();
            if (!this._current(asset, e) || (checkActive && !checkActive())) {
              closeSample(r1?.value);
              return null;
            }
            if (!r1.done && r1.value) {
              const ts = r1.value.timestamp;
              const f = this._sampleToFrame(r1.value, e.h);
              if (f) {
                e.exactIter = it;
                e.exactUsesSamples = true;
                e.exactCur = { canvas: f, ts, cloned: true, handedOut: false };
                e.exactEnded = false;
                e.exactNext = null;
                e.exactLastSec = targetSec;
                kept = true;
                return this._takeSnap(e.exactCur, targetSec);
              }
            }
          } finally {
            if (!kept) await it.return?.().catch(() => {});
          }
          if (typeof sampleSink.getSample === 'function') {
            const s = await sampleSink.getSample(targetSec + FRAME_SLACK);
            if (!this._current(asset, e) || !s || (checkActive && !checkActive())) {
              closeSample(s);
              return null;
            }
            const ts = s.timestamp ?? targetSec;
            const f = this._sampleToFrame(s, e.h);
            return f ? { canvas: f, ts } : null;
          }
          return null;
        }
      }

      // Fallback / CanvasSink path (pooled canvas clones instead of fresh allocations).
      const exactSink = e.exactSink;
      if (!exactSink) return null;

      // Fast path: reuse warm sequential iterator if scrubbing forward within ~0.45s.
      const refTs = e.exactCur?.ts ?? e.exactLastSec;
      const forwardSmall = e.exactIter && !e.exactUsesSamples && !e.exactEnded && targetSec >= refTs - 1e-4 && (targetSec - refTs) <= 0.45;
      if (forwardSmall && typeof exactSink.canvases === 'function') {
        if (e.exactNext && e.exactNext.ts <= targetSec + FRAME_SLACK) {
          this._releaseSnap(e.exactCur);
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
            const snap = { canvas: this._cloneSnapshot(nxt.value.canvas), ts: nxt.value.timestamp, cloned: true, handedOut: false };
            if (!e.exactCur || snap.ts <= targetSec + FRAME_SLACK) {
              this._releaseSnap(e.exactCur);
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
          const out = this._takeSnap(hit, targetSec);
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
            e.exactUsesSamples = false;
            e.exactCur = { canvas: this._cloneSnapshot(r1.value.canvas), ts: r1.value.timestamp, cloned: true, handedOut: false };
            e.exactEnded = false;
            e.exactNext = null;
            e.exactLastSec = targetSec;
            kept = true;
            return this._takeSnap(e.exactCur, targetSec);
          }
        } finally {
          if (!kept) await it.return?.().catch(() => {});
        }
      }

      const f = await exactSink.getCanvas(targetSec + FRAME_SLACK);
      if (!this._current(asset, e) || !f?.canvas || (checkActive && !checkActive())) return null;
      const canvas = this._cloneSnapshot(f.canvas);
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
    let useSamples = false;
    let lastAsked = Math.max(0, startSec);

    const teardown = async () => {
      if (closed) return;
      closed = true;
      this._releaseSnap(cur);
      this._releaseSnap(next);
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
      const SampleSink = getSampleSinkClass();
      useSamples = SampleSink !== null;
      if (useSamples) {
        streamSink = new SampleSink(e.track);
        iter = streamSink.samples(Math.max(0, startSec + FRAME_SLACK));
      } else {
        streamSink = new CanvasSink(e.track, { height: e.h, fit: 'contain', poolSize: 3 });
        iter = streamSink.canvases(Math.max(0, startSec + FRAME_SLACK));
      }
      const pull = async () => {
        if (ended || closed || !this._current(asset, e)) return null;
        const r = await iter.next();
        if (closed || !this._current(asset, e)) {
          if (useSamples) closeSample(r?.value);
          return null;
        }
        if (r.done) {
          ended = true;
          return null;
        }
        const ts = r.value.timestamp;
        const frameObj = useSamples
          ? this._sampleToFrame(r.value, e.h)
          : this._cloneSnapshot(r.value.canvas);
        if (!frameObj) return null;
        const snap = { canvas: frameObj, ts, cloned: true, handedOut: false };
        if (closed || !this._current(asset, e)) {
          this._releaseSnap(snap);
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
        at: async (targetSec) => {
          if (closed || !e.input || e.failed) return { jump: true };
          const sec = Math.max(0, targetSec);
          if (sec < lastAsked - 1e-4) return { jump: true };
          const refTs = cur?.ts ?? lastAsked;
          if (sec - refTs > 0.35) return { jump: true };
          lastAsked = sec;
          let bestRaw = null;
          let bestSample = null;
          try {
            if (next && next.ts <= sec + FRAME_SLACK) {
              this._releaseSnap(cur);
              cur = null;
              if (useSamples) {
                bestRaw = next;
                next = null;
                while (!ended && !closed && !e.failed) {
                  const r = await iter.next();
                  if (closed || !e.input || e.failed) {
                    closeSample(r?.value);
                    closeSample(bestSample);
                    bestSample = null;
                    this._releaseSnap(bestRaw);
                    bestRaw = null;
                    return null;
                  }
                  if (r.done) {
                    ended = true;
                    break;
                  }
                  const s = r.value;
                  const ts = s.timestamp;
                  if (ts <= sec + FRAME_SLACK) {
                    // Close skipped intermediate samples immediately without allocating frames/canvases.
                    if (bestRaw) {
                      this._releaseSnap(bestRaw);
                      bestRaw = null;
                    }
                    closeSample(bestSample);
                    bestSample = s;
                  } else {
                    if (bestSample) {
                      const bts = bestSample.timestamp;
                      const f = this._sampleToFrame(bestSample, e.h);
                      bestSample = null;
                      if (f) cur = { canvas: f, ts: bts, cloned: true, handedOut: false };
                    } else if (bestRaw) {
                      cur = bestRaw;
                      bestRaw = null;
                    }
                    const nf = this._sampleToFrame(s, e.h);
                    if (nf) next = { canvas: nf, ts, cloned: true, handedOut: false };
                    break;
                  }
                }
                if (bestSample) {
                  const bts = bestSample.timestamp;
                  const f = this._sampleToFrame(bestSample, e.h);
                  bestSample = null;
                  if (f) cur = { canvas: f, ts: bts, cloned: true, handedOut: false };
                } else if (bestRaw) {
                  cur = bestRaw;
                  bestRaw = null;
                }
              } else {
                bestRaw = next;
                next = null;
                while (!ended && !closed && !e.failed) {
                  const r = await iter.next();
                  if (closed || !e.input || e.failed) {
                    if (bestRaw?.cloned) this._releaseSnap(bestRaw);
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
                    if (bestRaw?.cloned) this._releaseSnap(bestRaw);
                    bestRaw = { canvas: r.value.canvas, ts, cloned: false, handedOut: false };
                  } else {
                    if (bestRaw) {
                      cur = bestRaw.cloned
                        ? bestRaw
                        : { canvas: this._cloneSnapshot(bestRaw.canvas), ts: bestRaw.ts, cloned: true, handedOut: false };
                      bestRaw = null;
                    }
                    next = { canvas: this._cloneSnapshot(r.value.canvas), ts, cloned: true, handedOut: false };
                    break;
                  }
                }
                if (bestRaw) {
                  cur = bestRaw.cloned
                    ? bestRaw
                    : { canvas: this._cloneSnapshot(bestRaw.canvas), ts: bestRaw.ts, cloned: true, handedOut: false };
                  bestRaw = null;
                }
              }
              if (closed) {
                this._releaseSnap(cur);
                this._releaseSnap(next);
                cur = next = null;
                return null;
              }
            }
          } catch {
            closeSample(bestSample);
            if (bestRaw?.cloned) this._releaseSnap(bestRaw);
            await teardown();
            return { jump: true };
          } finally {
            closeSample(bestSample);
          }
          const hit = cur || next;
          if (!hit?.canvas) return null;
          return this._takeSnap(hit, sec) || { jump: true };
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
    e._exactSampleSink = null;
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
      e._exactSampleSink = null;
      e.input?.dispose();
    }
    this.entries.clear();
    this._clearCanvasPool();
  }
}

/** Whether a decoded pair holds the frame shown at sec (and the one after it). */
function covers(pair, sec) {
  if (!pair) return false;
  return pair.a.ts <= sec + FRAME_SLACK && (!pair.b || sec + FRAME_SLACK < pair.b.ts);
}
