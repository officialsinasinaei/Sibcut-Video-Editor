/**
 * Thumbnails and waveforms for the timeline and media library, decoded in a
 * worker and cached per file. Views ask for what is visible and redraw when
 * the 'thumb' / 'peaks' events arrive.
 */
import { Emitter } from '../lib/emitter.js';
import * as desktopBridge from '../desktop/bridge.js';

const THUMB_H = 96;
/** Thumbnails kept per video (about 65 KB each at this height). */
const THUMBS_KEPT = 600;
/** Times a file that could not be read is tried again on its own. */
const READ_RETRIES = 4;
/** Sample size for detecting completely black or empty decoded frames. */
const LUM_SAMPLE = 16;

let lumCanvas = null;
let lumCtx = null;

/**
 * True if a decoded bitmap is effectively all black or transparent (common when
 * WebCodecs silently fails on 10-bit HEVC or ProRes streams).
 */
export function isBlackFrame(bitmap) {
  if (!bitmap || typeof document === 'undefined' && typeof OffscreenCanvas === 'undefined') return false;
  try {
    if (!lumCanvas) {
      lumCanvas = typeof OffscreenCanvas !== 'undefined'
        ? new OffscreenCanvas(LUM_SAMPLE, LUM_SAMPLE)
        : document.createElement('canvas');
      lumCanvas.width = LUM_SAMPLE;
      lumCanvas.height = LUM_SAMPLE;
      lumCtx = lumCanvas.getContext?.('2d', { willReadFrequently: true }) || null;
    }
    if (!lumCtx || typeof lumCtx.drawImage !== 'function' || typeof lumCtx.getImageData !== 'function') return false;
    lumCtx.clearRect(0, 0, LUM_SAMPLE, LUM_SAMPLE);
    lumCtx.drawImage(bitmap, 0, 0, LUM_SAMPLE, LUM_SAMPLE);
    const data = lumCtx.getImageData(0, 0, LUM_SAMPLE, LUM_SAMPLE)?.data;
    if (!data?.length) return false;
    let sumLum = 0;
    const pixels = data.length / 4;
    for (let i = 0; i < data.length; i += 4) {
      const a = data[i + 3] / 255;
      sumLum += (0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]) * a;
    }
    return (sumLum / pixels) < 2;
  } catch {
    return false;
  }
}

function scaledThumbSize(asset, height) {
  const aspect = asset?.width > 0 && asset?.height > 0 ? asset.width / asset.height : 16 / 9;
  const w = Math.max(16, Math.round(height * aspect));
  return { width: w, height };
}

export class MediaService extends Emitter {
  constructor(library, { getDesktopThumbnail, checkBlackFrame } = {}) {
    super();
    this.library = library;
    this._getDesktopThumbnail = getDesktopThumbnail ?? ((args) => desktopBridge.getDesktopThumbnail?.(args) ?? Promise.resolve(null));
    this._isBlackFrame = checkBlackFrame ?? isBlackFrame;
    this.worker = null;
    this.workerFailures = 0;
    this.retryTimers = new Set();
    this.seq = 0;
    this.pending = new Map(); // id -> { resolve, reject, onPartial }
    this.strips = new Map(); // hash -> Map(quantKey -> ImageBitmap | 'pending')
    this.peakCache = new Map(); // hash -> Promise<{ rate, data }>
    this.posters = new Map(); // hash -> Promise<ImageBitmap|null>
    this.queue = []; // { asset, times }
    this.busy = 0;
    this.proxies = null; // ProxyManager: thumbnails decode a ready proxy, which is faster
    this.missing = new Set(); // hashes of media whose file is not in storage ('missing' event when it changes)
    this.readFailures = new Map(); // hash -> reads that failed in a row
    this.mediaVersions = new Map(); // invalidates thumbnail jobs and their delayed retries
    this._offAvailable = library?.on?.('media-available', ({ hash }) => {
      const wasMissing = this.missing.delete(hash);
      this.forget(hash);
      if (wasMissing) this.emit('missing');
    });
  }

  /** File to decode pictures from: the proxy when one is ready, else the original. */
  async _pictureBlob(asset) {
    if (this.proxies?.isReady(asset)) {
      const b = await this.proxies.blob(asset).catch(() => null);
      if (b) return b;
    }
    return this._mediaBlob(asset);
  }

  /** The asset's file. A failed read is marked, to tell it from a file that cannot be decoded. */
  async _mediaBlob(asset) {
    try {
      const blob = await this.library.mediaBlob(asset);
      this.readFailures.delete(asset.hash);
      return blob;
    } catch (err) {
      throw Object.assign(err instanceof Error ? err : new Error(String(err)), { readFailed: asset.hash });
    }
  }

  /**
   * Drop what is remembered about a file that gave nothing (blank thumbnails, no poster, an
   * empty waveform), so it is read again: its file was found again or put back.
   */
  forget(hash) {
    if (this.disposed) return;
    this.readFailures.delete(hash);
    this.mediaVersions.set(hash, (this.mediaVersions.get(hash) || 0) + 1);
    for (const job of this.queue) if (job.asset.hash === hash) {
      job.cancelled = true;
      job.cancel?.();
    }
    this.queue = this.queue.filter(job => job.started || !job.cancelled);
    const strip = this.strips.get(hash);
    if (strip) for (const [key, v] of strip) if (v === 'pending') strip.delete(key);
    if (this.posters.get(hash)?.value === null) this.posters.delete(hash);
    const peaks = this.peakCache.get(hash);
    if (peaks && (!peaks.settled || !peaks.value?.data?.length)) this.peakCache.delete(hash);
    for (const type of ['thumb', 'poster', 'peaks']) this.emit(type, { hash });
  }

  _worker() {
    if (this.worker) return this.worker;
    const worker = this.worker = new Worker(new URL('../workers/media-worker.js', import.meta.url), { type: 'module' });
    const fail = (event) => {
      if (this.worker !== worker) return;
      event.preventDefault?.();
      worker.terminate();
      this.worker = null;
      this.workerFailures++;
      const error = Object.assign(new Error(event.message || 'Media worker failed'), { workerFailed: true });
      for (const { reject } of this.pending.values()) reject(error);
      this.pending.clear();
    };
    worker.onerror = fail;
    worker.onmessageerror = fail;
    worker.onmessage = (e) => {
      const { id, ok, result, error, partial } = e.data;
      const p = this.pending.get(id);
      if (!p) {
        partial?.bitmap?.close?.();
        return;
      }
      if (partial) {
        p.onPartial?.(partial);
        return;
      }
      this.pending.delete(id);
      this.workerFailures = 0;
      if (ok) p.resolve(result);
      else p.reject(new Error(error));
    };
    return this.worker;
  }

  _call(msg, onPartial) {
    if (this.disposed) return Promise.reject(new DOMException('Media service closed', 'AbortError'));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, onPartial });
      try {
        this._worker().postMessage({ ...msg, id });
      } catch (err) {
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  /** Retry only a worker failure, with backoff; unsupported media stays cached as unavailable. */
  _retryWorkerFailure(error, retry) {
    if (this.disposed) return;
    let delay;
    if (error?.readFailed) {
      // The file could not be read (offline, a storage hiccup): tried again a few times, further
      // apart each time. A file that is not in storage at all waits to be found (forget()).
      const hash = error.readFailed;
      const tries = (this.readFailures.get(hash) || 0) + 1;
      if (this.missing.has(hash) || tries > READ_RETRIES) return;
      this.readFailures.set(hash, tries);
      delay = Math.min(60_000, 3000 * 2 ** (tries - 1));
    } else if (error?.workerFailed) delay = Math.min(60_000, 2000 * 2 ** Math.min(5, Math.max(0, this.workerFailures - 1)));
    else return;
    const timer = setTimeout(() => {
      this.retryTimers.delete(timer);
      if (!this.disposed) retry();
    }, delay);
    this.retryTimers.add(timer);
  }

  /**
   * Keep a video's thumbnails to a bounded number: scrolling a long clip at a close zoom made
   * thousands (each zoom level its own set), none let go until the editor closed. The ones
   * drawn longest ago go first; one that is needed again is made again.
   */
  _trimStrip(strip) {
    if (strip.size <= THUMBS_KEPT) return;
    for (const [key, bitmap] of strip) {
      if (strip.size <= THUMBS_KEPT) break;
      if (bitmap === 'pending') continue;
      bitmap.close?.();
      strip.delete(key);
    }
  }

  /** Quantization step (seconds) for a timeline zoom in px per second. */
  static stepFor(pxPerSec, thumbW) {
    const raw = thumbW / Math.max(1e-6, pxPerSec);
    const steps = [1 / 30, 1 / 15, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60, 120, 300];
    return steps.find((s) => s >= raw) || 600;
  }

  /**
   * Best available thumbnail near source time sec, requesting it if needed.
   * Returns an ImageBitmap or null.
   */
  thumb(asset, sec, step) {
    if (this.disposed) return null;
    if (asset.kind === 'image') return this.poster(asset, true);
    if (asset.kind !== 'video') return null;
    let strip = this.strips.get(asset.hash);
    if (!strip) {
      strip = new Map();
      this.strips.set(asset.hash, strip);
    }
    const q = Math.max(0, Math.round(sec / step) * step);
    const key = q.toFixed(3);
    const have = strip.get(key);
    if (have && have !== 'pending') {
      // Used again: last in line to be let go (see _trimStrip).
      strip.delete(key);
      strip.set(key, have);
      return have;
    }
    if (!have) {
      strip.set(key, 'pending');
      this._enqueue(asset, q, key);
    }
    // Fall back to the nearest frame we already have.
    let best = null;
    let bestD = Infinity;
    for (const [k, v] of strip) {
      if (v === 'pending') continue;
      const d = Math.abs(Number(k) - sec);
      if (d < bestD) {
        best = v;
        bestD = d;
      }
    }
    return best;
  }

  _enqueue(asset, sec, key) {
    let job = this.queue.find((j) => j.asset.hash === asset.hash && !j.started);
    if (!job) {
      job = { asset, items: [], started: false, version: this.mediaVersions.get(asset.hash) || 0 };
      this.queue.push(job);
    }
    job.items.push({ sec, key });
    clearTimeout(this._flushTimer);
    this._flushTimer = setTimeout(() => this._pump(), 16);
  }

  /** FFmpeg desktop fallback for unsupported codecs (10-bit HEVC, ProRes) or black decodes. */
  async _ffmpegThumb(asset, timeSec, height) {
    if (this.disposed || !asset?.sourcePath) return null;
    const { width } = scaledThumbSize(asset, height);
    try {
      const bytes = await this._getDesktopThumbnail({
        sourcePath: asset.sourcePath,
        timeSec: Math.max(0, Number(timeSec) || 0),
        width,
        height,
      });
      if (this.disposed || !bytes || !bytes.byteLength) return null;
      const blob = new Blob([bytes], { type: 'image/jpeg' });
      const bmp = await createImageBitmap(blob);
      if (this.disposed) {
        bmp?.close?.();
        return null;
      }
      return bmp;
    } catch {
      return null;
    }
  }

  /** Candidate timestamps for black-frame fallback (handles fade-ins at t=0). */
  _fallbackTimes(asset, primaryTime) {
    const start = Math.max(0, Number(primaryTime) || 0);
    const durSec = (Number(asset?.duration) || 0) / 1e6;
    const raw = durSec > 0
      ? [start, Math.min(2, durSec * 0.05), Math.min(5, durSec * 0.1)]
      : [start, 0.5, 1, 2];
    const out = [];
    for (const t of raw) {
      const clamped = durSec > 0 ? Math.min(Math.max(0, t), durSec) : Math.max(0, t);
      if (!out.some((prev) => Math.abs(prev - clamped) < 0.05)) out.push(clamped);
    }
    return out;
  }

  /** Try FFmpeg thumbnail extraction, retrying later timestamps if the frame is black. */
  async _ffmpegThumbNonBlack(asset, primaryTime, height) {
    let best = null;
    for (const t of this._fallbackTimes(asset, primaryTime)) {
      if (this.disposed) { best?.close?.(); return null; }
      const bmp = await this._ffmpegThumb(asset, t, height);
      if (!bmp) continue;
      if (!this._isBlackFrame(bmp)) {
        best?.close?.();
        return bmp;
      }
      if (!best) best = bmp;
      else bmp.close?.();
    }
    return best;
  }

  async _pump() {
    if (this.disposed || this.busy >= 2) return;
    const job = this.queue.find((j) => !j.started);
    if (!job) return;
    job.started = true;
    this.busy++;
    const current = () => !this.disposed && !job.cancelled && job.version === (this.mediaVersions.get(job.asset.hash) || 0);
    const cancelled = new Promise(resolve => { job.cancel = resolve; });
    try {
      // A replaced read may never answer. Release its slot immediately while
      // safely discarding any late decode result from the old job.
      await Promise.race([cancelled, (async () => {
        const items = job.items.sort((a, b) => a.sec - b.sec);
        const strip = this.strips.get(job.asset.hash);
        const received = new Set();
        const blackSlots = [];
        const fillMissingWithFfmpeg = async (targets) => {
          let any = false;
          for (const item of targets) {
            if (!current()) return any;
            const fb = await this._ffmpegThumb(job.asset, item.sec, THUMB_H);
            if (!current()) { fb?.close?.(); return any; }
            if (fb) {
              any = true;
              strip.set(item.key, fb);
              this._trimStrip(strip);
              this.emit('thumb', { hash: job.asset.hash });
            }
          }
          return any;
        };
        let blob;
        try {
          blob = await this._pictureBlob(job.asset);
        } catch (err) {
          if (!current()) return;
          if (job.asset.sourcePath && (await fillMissingWithFfmpeg(items))) return;
          throw err;
        }
        if (!current()) return;
        try {
          await this._call({ op: 'thumbs', blob, times: items.map((i) => i.sec), height: THUMB_H }, ({ index, bitmap }) => {
            if (!current()) { bitmap?.close?.(); return; }
            const item = items[index];
            if (!item) { bitmap?.close?.(); return; }
            received.add(item.key);
            if (job.asset.sourcePath && this._isBlackFrame(bitmap)) {
              blackSlots.push({ item, bitmap });
              return;
            }
            strip.set(item.key, bitmap);
            this._trimStrip(strip);
            this.emit('thumb', { hash: job.asset.hash });
          });
          // Replace any black/empty WebCodecs frames via FFmpeg fallback.
          for (const { item, bitmap } of blackSlots) {
            if (!current()) { bitmap?.close?.(); continue; }
            const fb = await this._ffmpegThumb(job.asset, item.sec, THUMB_H);
            if (!current()) { fb?.close?.(); bitmap?.close?.(); continue; }
            if (fb) {
              bitmap?.close?.();
              strip.set(item.key, fb);
            } else {
              strip.set(item.key, bitmap);
            }
            this._trimStrip(strip);
            this.emit('thumb', { hash: job.asset.hash });
          }
          // Fill any frames WebCodecs silently skipped without throwing.
          if (job.asset.sourcePath) {
            const missing = items.filter((item) => !received.has(item.key));
            if (missing.length) await fillMissingWithFfmpeg(missing);
          }
        } catch (err) {
          for (const { bitmap } of blackSlots) bitmap?.close?.();
          if (err?.readFailed || err?.workerFailed || !job.asset.sourcePath) throw err;
          // Codec unsupported by WebCodecs (e.g. 10-bit HEVC / ProRes): extract via FFmpeg.
          const remaining = items.filter((item) => !received.has(item.key) || strip.get(item.key) === 'pending');
          const any = await fillMissingWithFfmpeg(remaining);
          if (!any) throw err;
        }
      })()]);
    } catch (error) {
      if (!current()) return;
      this._retryWorkerFailure(error, () => {
        if (!current()) return;
        const strip = this.strips.get(job.asset.hash);
        for (const { key } of job.items) if (strip?.get(key) === 'pending') strip.delete(key);
        this.emit('thumb', { hash: job.asset.hash });
      });
      // Leave 'pending' markers for files that cannot be decoded.
    } finally {
      this.busy--;
      const index = this.queue.indexOf(job);
      if (index >= 0) this.queue.splice(index, 1);
      if (this.queue.some((j) => !j.started)) this._pump();
    }
  }

  /** First frame (video) or the image itself, scaled for the media library. */
  poster(asset, sync = false) {
    if (this.disposed) return sync ? null : Promise.resolve(null);
    let entry = this.posters.get(asset.hash);
    if (!entry) {
      entry = { value: null, promise: null };
      entry.promise = (async () => {
        if (asset.kind === 'audio') return null;
        const t = Math.min(1, (asset.duration || 0) / 2e6);
        let blob;
        try {
          blob = asset.kind === 'video' ? await this._pictureBlob(asset) : await this._mediaBlob(asset);
        } catch (err) {
          if (this.disposed || this.posters.get(asset.hash) !== entry) return null;
          if (asset.kind === 'video' && asset.sourcePath) {
            const fb = await this._ffmpegThumbNonBlack(asset, t, 240);
            if (fb) return fb;
          }
          throw err;
        }
        if (this.disposed || this.posters.get(asset.hash) !== entry) return null;
        if (asset.kind === 'image') {
          const bmp = await createImageBitmap(blob, { resizeHeight: 240, resizeQuality: 'medium' });
          return bmp;
        }
        if (asset.kind !== 'video') return null;
        let first = null;
        let workerErr = null;
        try {
          await this._call({ op: 'thumbs', blob, times: [t], height: 240 }, ({ bitmap }) => (first = bitmap));
        } catch (err) {
          first?.close?.();
          first = null;
          workerErr = err;
        }
        const needFallback = Boolean(asset.sourcePath) && (!first || this._isBlackFrame(first));
        if (needFallback && !workerErr?.readFailed && !workerErr?.workerFailed) {
          const fb = await this._ffmpegThumbNonBlack(asset, t, 240);
          if (fb) {
            first?.close?.();
            return fb;
          }
        }
        if (workerErr && !first) throw workerErr;
        return first;
      })()
        .catch((error) => {
          if (this.posters.get(asset.hash) === entry) this._retryWorkerFailure(error, () => {
            if (this.posters.get(asset.hash) !== entry) return;
            this.posters.delete(asset.hash);
            this.emit('poster', { hash: asset.hash });
            if (asset.kind === 'image') this.emit('thumb', { hash: asset.hash });
          });
          return null;
        })
        .then((v) => {
          if (this.disposed || this.posters.get(asset.hash) !== entry) {
            v?.close?.();
            return null;
          }
          entry.value = v;
          this.emit('poster', { hash: asset.hash });
          // Image thumbnails use the poster cache; timeline consumers listen
          // for thumbnail changes, including retries that need a fresh read.
          if (asset.kind === 'image') this.emit('thumb', { hash: asset.hash });
          return v;
        });
      this.posters.set(asset.hash, entry);
    }
    return sync ? entry.value : entry.promise;
  }

  /** Waveform peaks { rate, data (min,max pairs), duration } for an asset with audio. */
  peaks(asset) {
    if (this.disposed) return Promise.resolve({ rate: 100, data: new Float32Array(0), duration: 0 });
    let p = this.peakCache.get(asset.hash);
    if (!p) {
      p = this._mediaBlob(asset)
        .then((blob) => this.peakCache.get(asset.hash) === p && !this.disposed
          ? this._call({ op: 'peaks', blob, rate: 100 })
          : { rate: 100, data: new Float32Array(0), duration: 0 })
        .catch((error) => {
          if (this.peakCache.get(asset.hash) === p) this._retryWorkerFailure(error, () => {
            if (this.peakCache.get(asset.hash) !== p) return;
            this.peakCache.delete(asset.hash);
            this.emit('peaks', { hash: asset.hash });
          });
          return { rate: 100, data: new Float32Array(0), duration: 0 };
        })
        .then((r) => {
          p.settled = true;
          p.value = r;
          if (!this.disposed && this.peakCache.get(asset.hash) === p) this.emit('peaks', { hash: asset.hash });
          return r;
        });
      this.peakCache.set(asset.hash, p);
    }
    return p;
  }

  /** Synchronous access once peaks are loaded (null while loading). */
  peaksNow(asset) {
    const p = this.peakCache.get(asset.hash);
    if (!p) {
      this.peaks(asset);
      return null;
    }
    return p.settled ? p.value : null;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this._offAvailable?.();
    clearTimeout(this._flushTimer);
    for (const timer of this.retryTimers) clearTimeout(timer);
    this.retryTimers.clear();
    this.queue.length = 0;
    this.worker?.terminate();
    this.worker = null;
    // Termination sends no reply: explicitly settle every request waiting on the worker.
    for (const { reject } of this.pending.values()) reject(new DOMException('Media service closed', 'AbortError'));
    this.pending.clear();
    for (const strip of this.strips.values()) for (const v of strip.values()) v?.close?.();
    this.strips.clear();
    // Completed posters close now; pending requests return null after disposing their bitmap.
    for (const entry of this.posters.values()) {
      entry.value?.close?.();
      if (!entry.value) entry.promise?.then((v) => v?.close?.());
    }
    this.posters.clear();
    this.peakCache.clear();
  }
}
