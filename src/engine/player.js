/**
 * Live preview: owns the compositor, media pool, deterministic transport state
 * machine (idle | paused | buffering | playing | scrubbing), and the playback clock.
 *
 * Cutout video clips render exclusively from immutable CutoutFramePackets produced
 * by FrameSource + MatteCache so video frames and alpha mattes are strictly 1:1 locked
 * across cold open, playback, pause, and forward/reverse scrubbing.
 */
import { Emitter } from '../lib/emitter.js';
import { US, FRAME_SLACK, frameStartAt } from '../lib/time.js';
import { Compositor } from './compositor.js';
import { MediaPool } from './media-pool.js';
import { AudioGraph } from './audio-graph.js';
import { TextCache } from './text.js';
import { FrameSource } from './frame-source.js';
import { FrameCache } from './frame-cache.js';
import { TimelineClock } from './timeline-clock.js';
import { evaluate, audibleClips, gainAt, upcomingVideoStarts } from './scene.js';
import { sourceTimeAt, clipEnd } from '../model/timeline.js';
import { hasCurve, speedAt } from '../model/speed-curve.js';
import { framePosition, needsBetween, FRAME_SNAP } from '../model/slow-motion.js';
import { ensureLuts, onLutLoaded } from './luts.js';
import { onCutoutReady, MatteCache, clipNeedsPersonMatte, usesPersonMatte } from './cutout.js';
import { segmenterState, warmSegmenter, ready as segmenterReady } from '../media/segmenter.js';
import { proxyMode, previewSource } from '../model/proxy.js';

/** Suffix of the pool and decoder ids of proxy files (one per asset). */
const PROXY_ID = '~proxy';
const PREFETCH_AHEAD_FRAMES = 10;
const BUFFER_LEAD_FRAMES = 3;

/**
 * Whether clip b plays on from where clip a leaves its file, so the element
 * playing a can simply play into b (a clip split in two, nothing cut out).
 */
function continuesInto(a, b) {
  if (a.assetId !== b.assetId || a.freeze || b.freeze || a.transition || hasCurve(a) || hasCurve(b)) return false;
  if ((a.speed || 1) !== (b.speed || 1) || (a.keepPitch !== false) !== (b.keepPitch !== false)) return false;
  return Math.abs(b.start - clipEnd(a)) <= 2000 && Math.abs(sourceTimeAt(a, clipEnd(a)) - b.in) <= 40_000;
}

function sourceFrameIdx(asset, sec, fallbackFps) {
  const fps = Math.max(1, asset?.fps || fallbackFps || 30);
  return Math.max(0, Math.floor((Math.max(0, sec) + FRAME_SLACK) * fps));
}

function collectCutoutVideoLayers(layers) {
  const out = [];
  for (const layer of layers || []) {
    if (!layer) continue;
    const items = layer.kind === 'transition' ? [layer.from, layer.to] : [layer];
    for (const item of items) {
      if (item && item.kind === 'media' && item.clip?.type === 'video' && clipNeedsPersonMatte(item.clip) && item.asset) {
        out.push(item);
      }
    }
  }
  return out;
}

function collectVideoLayers(layers) {
  const out = [];
  for (const layer of layers || []) {
    if (!layer) continue;
    const items = layer.kind === 'transition' ? [layer.from, layer.to] : [layer];
    for (const item of items) {
      if (item && item.kind === 'media' && item.clip?.type === 'video' && item.asset) {
        out.push(item);
      }
    }
  }
  return out;
}

/** Synchronously grab an upright canvas snapshot from an already-decoded `<video>` element. */
function snapshotVideoElement(el, maxHeight = 720) {
  const vw = el?.videoWidth || 0;
  const vh = el?.videoHeight || 0;
  if (!vw || !vh) return null;
  const h = Math.min(maxHeight, vh);
  const w = Math.max(1, Math.round((vw * h) / vh));
  const copy = typeof OffscreenCanvas === 'function'
    ? new OffscreenCanvas(w, h)
    : (typeof document !== 'undefined' ? Object.assign(document.createElement('canvas'), { width: w, height: h }) : null);
  const ctx = copy?.getContext?.('2d');
  if (!ctx) return null;
  ctx.drawImage(el, 0, 0, w, h);
  return copy;
}

/**
 * Multi-track sequential WebCodecs stream pool keyed by `(assetId, cursor)`.
 * Keeps up to `maxPerAsset` concurrent forward cursors open per asset so simultaneous
 * PIP tracks, transitions, and contiguous split cuts never destroy/re-seek each other.
 */
function createStreamPool(frames, maxPerAsset = 4) {
  const byAsset = new Map();
  let useTick = 0;

  const removeEntry = async (assetId, entry) => {
    const list = byAsset.get(assetId);
    if (list) {
      const idx = list.indexOf(entry);
      if (idx >= 0) list.splice(idx, 1);
      if (!list.length) byAsset.delete(assetId);
    }
    await entry.stream?.close?.().catch(() => {});
  };

  return {
    async acquire(asset, sec, checkActive, { canStream = true } = {}) {
      let list = byAsset.get(asset.id);
      if (list?.length) {
        let best = null;
        let bestDelta = Infinity;
        for (const entry of list) {
          const delta = sec - entry.lastSec;
          if (delta >= -1e-4 && delta <= 0.35 && delta < bestDelta) {
            best = entry;
            bestDelta = delta;
          }
        }
        if (best) {
          best.used = ++useTick;
          const res = await best.stream.at(sec);
          if (res && !res.jump) {
            best.lastSec = sec;
            return res;
          }
          await removeEntry(asset.id, best);
        }
      }
      if (canStream) {
        list = byAsset.get(asset.id);
        if (list && list.length >= maxPerAsset) {
          let oldest = list[0];
          for (let i = 1; i < list.length; i++) {
            if (list[i].used < oldest.used) oldest = list[i];
          }
          await removeEntry(asset.id, oldest);
        }
        const opened = await frames.openStream(asset, sec);
        if (opened) {
          if (checkActive && !checkActive()) {
            await opened.close().catch(() => {});
            return null;
          }
          const res = await opened.at(sec);
          if (res && !res.jump) {
            const entry = { stream: opened, lastSec: sec, used: ++useTick };
            let curList = byAsset.get(asset.id);
            if (!curList) {
              curList = [];
              byAsset.set(asset.id, curList);
            }
            curList.push(entry);
            return res;
          }
          await opened.close().catch(() => {});
        }
      }
      return frames.decodeExact(asset, sec, checkActive);
    },
    async closeAll() {
      for (const list of byAsset.values()) {
        for (const entry of list) await entry.stream?.close?.().catch(() => {});
      }
      byAsset.clear();
    },
  };
}

/** Lightweight structural signature for timeline/cache invalidation (ignores shader-only slider edits). */
function projectStructSig(project) {
  if (!project) return '';
  const s = project.settings;
  let sig = `${s?.width || 0}x${s?.height || 0}@${s?.fps || 30};`;
  const assets = project.assets || {};
  for (const id of Object.keys(assets).sort()) {
    const a = assets[id];
    sig += `A:${id}:${a?.hash || ''}:${a?.sourcePath || ''}:${a?.duration || 0};`;
  }
  for (const t of project.tracks || []) {
    sig += `T:${t.kind}:${t.hidden ? 1 : 0}:`;
    for (const c of t.clips || []) {
      const fx = c.effects?.length ? c.effects.map((e) => e.id).join(',') : '';
      sig += `${c.id},${c.type},${c.disabled ? 1 : 0},${c.assetId || ''},${c.start},${c.duration},${c.in || 0},${c.speed || 1},${c.freeze ? 1 : 0},${clipNeedsPersonMatte(c) ? 1 : 0},${c.effect || ''},${c.filter || ''},${c.blend || ''},${c.transition?.id || ''},${fx};`;
    }
  }
  return sig;
}

export class Player extends Emitter {
  /** proxies: optional ProxyManager; ready proxies stand in for heavy media in the preview. */
  constructor({ store, library, canvas, proxies = null }) {
    super();
    this.store = store;
    this.library = library;
    this.proxies = proxies;
    this.showOriginal = false; // compare: show the original media even where a proxy is ready
    this._views = new WeakMap(); // asset -> its proxy stand-in
    this._sources = new Map(); // assetId -> 'proxy' | 'original', held steady while playing
    this._decode = new Map(); // assetId -> { frames, stalls } while playing, to notice slow decoding
    this.canvas = canvas;
    this.state = 'idle'; // 'idle' | 'paused' | 'buffering' | 'playing' | 'scrubbing'
    this._epoch = 0;
    this._bgGen = 0;
    this._bgTimer = 0;
    this._urgentSeq = 0;
    this._urgentInFlight = 0;
    this._urgentVideoInFlight = 0;
    this._plainRendered = new Set();
    this._cutoutJobs = new Map(); // clipId -> { inFlight, latest, active }
    this._videoJobs = new Map(); // assetId -> { inFlight, latest, active }
    this._producerWake = null;
    this.clock = new TimelineClock();
    this.timeStart = 0;
    this.clockStart = 0;
    this.previewTime = null; // hover preview position, or null
    this.renderScale = 1;
    this.raf = 0;
    this.dirty = true;
    const urlFor = (a) => (a.proxyOf ? proxies.url(a.proxyOf) : library.mediaURL(a));
    const blobFor = (a) => (a.proxyOf ? proxies.blob(a.proxyOf).then((b) => b || Promise.reject(new Error('Proxy missing'))) : library.mediaBlob(a));
    this.pool = new MediaPool({ library, onReady: () => this.invalidate(), urlFor });
    this.audioGraph = new AudioGraph(this.pool, { onReady: () => this.invalidate() });
    this.text = new TextCache({ onFontLoaded: () => this.invalidate() });
    this.frames = new FrameSource({ library, onFrame: () => this.invalidate(), blobFor });
    this.frameCache = new FrameCache();
    try {
      this.compositor = new Compositor(canvas, { resolve: (layer) => this._resolve(layer) });
    } catch (err) {
      this.compositor = null;
      this.error = err;
    }
    this._syncDynamicBudget();
    this._lastStructSig = projectStructSig(this.store.project);
    this.offs = [
      store.on('change', () => {
        const sig = projectStructSig(this.store.project);
        const structural = sig !== this._lastStructSig;
        if (structural) {
          this._lastStructSig = sig;
          this._bgGen++;
          this._syncDynamicBudget();
          this.frameCache.reconcile(this.store.project, { proxySuffix: PROXY_ID });
          this.compositor?._matteCache?.reconcile?.(this.store.project, { proxySuffix: PROXY_ID });
          this.compositor?.warmProjectPrograms?.(this.store.project);
        }
        this.invalidate();
        if (!this.playing) {
          if (structural) {
            this._warmFrameAt(this.time);
            this._warmCutoutAt(this.time);
            this._scheduleBgPreanalyze();
          } else if (usesPersonMatte(this.store.project)) {
            this._warmCutoutAt(this.time);
          }
        }
      }),
      store.on('time', ({ time }) => {
        if (!this.playing) {
          this._plainRendered.clear();
          if (this.state === 'scrubbing') this._bgGen++;
          else {
            this._warmFrameAt(time);
            this._warmCutoutAt(time);
            this._scheduleBgPreanalyze();
          }
          this.invalidate();
        } else if (!this._ownSeek) {
          // A jump made elsewhere while playing (Home, End, next edit): play on from there.
          this._restartClock(time);
        }
      }),
      // Color LUTs load in the background and redraw when ready.
      store.on('change', () => this._loadLuts()),
      onLutLoaded(() => this.invalidate()),
      onCutoutReady(() => {
        this.invalidate();
        if (!this.playing && this.state !== 'scrubbing') {
          this._warmCutoutAt(this.time);
          this._scheduleBgPreanalyze();
        }
      }),
    ];
    // The GPU can drop the context (sleep, driver reset); once the compositor has rebuilt its
    // resources, draw again, or a paused preview stays black until something changes.
    const onRestored = () => this.invalidate();
    canvas.addEventListener?.('webglcontextrestored', onRestored);
    this.offs.push(() => canvas.removeEventListener?.('webglcontextrestored', onRestored));
    if (proxies) {
      this.offs.push(proxies.on('change', ({ hash, removed } = {}) => {
        if (removed) this._forgetProxies(hash);
        this.invalidate();
      }));
    }
    this._loadLuts();
    this._tick = this._tick.bind(this);
    // Eagerly warm frame 0, project FX shaders & DirectML cutout runtime on startup without blocking UI layout.
    void warmSegmenter();
    queueMicrotask(() => {
      if (!this.disposed) this.compositor?.warmProjectPrograms?.(this.store.project);
      if (!this.disposed && !this.playing) {
        this._warmFrameAt(this.time);
        this._warmCutoutAt(this.time);
        this._scheduleBgPreanalyze();
      }
    });
  }

  _useUnifiedVideoDecoder() {
    return typeof VideoDecoder === 'function' && typeof this.library?.mediaBlob === 'function';
  }

  _syncDynamicBudget() {
    const s = this.store.project?.settings;
    this.frameCache?.configureBudget?.();
    if (this.compositor?._matteCache?.configureBudget && s) {
      this.compositor._matteCache.configureBudget({ width: s.width, height: s.height });
    }
  }

  get playing() {
    return this.state === 'playing' || this.state === 'buffering';
  }

  set playing(v) {
    this.state = v ? 'playing' : 'paused';
  }

  /**
   * The asset the preview plays for a project asset: a stand-in that reads
   * the proxy file when proxies are on and the proxy is ready, else the
   * asset itself. The choice holds while playing so a proxy finishing
   * mid-play does not swap files under a running clip.
   */
  previewAsset(asset) {
    if (!asset || !this.proxies) return asset;
    let use = this.playing ? this._sources.get(asset.id) : undefined;
    if (!use) {
      const state = this.proxies.isReady(asset) ? 'ready' : 'none';
      use = previewSource({ mode: proxyMode(this.store.project), state, original: this.showOriginal });
      this._sources.set(asset.id, use);
    }
    if (use !== 'proxy') return asset;
    let view = this._views.get(asset);
    if (!view) {
      view = { ...asset, id: asset.id + PROXY_ID, proxyOf: asset };
      this._views.set(asset, view);
    }
    return view;
  }

  /** Whether any media on screen right now plays from a proxy. */
  usingProxies() {
    for (const v of this._sources.values()) if (v === 'proxy') return true;
    return false;
  }

  /** Show originals instead of proxies (true) or go back to proxies (false). */
  setShowOriginal(on) {
    this.showOriginal = Boolean(on);
    this._sources.clear();
    this.invalidate();
    this.emit('proxy', { original: this.showOriginal });
  }

  /** Forget decoders, cached mattes, and pools for an asset (and its proxy) after relink/deletion. */
  forgetAsset(assetId) {
    if (!assetId) return;
    this._bgGen++;
    for (const id of [assetId, assetId + PROXY_ID]) {
      this.pool.forgetAsset(id);
      this.frames.forget(id);
      this.frameCache?.invalidateSource?.(id);
      this.compositor?._matteCache?.invalidateAsset?.(id);
    }
    this._sources.delete(assetId);
    this._decode.delete(assetId);
    this.invalidate();
  }

  /** Close elements and decoders of deleted proxies (all of them when hash is not given). */
  _forgetProxies(hash) {
    for (const a of Object.values(this.store.project.assets)) {
      if (hash && a.hash !== hash) continue;
      const proxyId = a.id + PROXY_ID;
      this.pool.forgetAsset(proxyId);
      this.frames.forget(proxyId);
      this.frameCache?.invalidateSource?.(proxyId);
      this.compositor?._matteCache?.invalidateAsset?.(proxyId);
      this._sources.delete(a.id);
    }
  }

  /**
   * While playing, count frames where an original's element could not show
   * the wanted frame. A file that misses more than a quarter of its frames
   * over a few seconds is reported to the proxy manager as slow to decode.
   */
  _noteDecode(asset, missed) {
    if (!this.proxies || asset.proxyOf || performance.now() - this.clockStart < 1000) return;
    let d = this._decode.get(asset.id);
    if (!d) this._decode.set(asset.id, (d = { frames: 0, stalls: 0 }));
    d.frames++;
    if (missed) d.stalls++;
    if (d.frames >= 120 && d.stalls / d.frames > 0.25) {
      this.proxies.markSlow(asset);
      this._decode.set(asset.id, { frames: -Infinity, stalls: 0 });
    }
  }

  _loadLuts() {
    ensureLuts(this.store.project, this.library).catch(() => {});
  }

  get supported() {
    return Boolean(this.compositor);
  }

  /** Fit the project frame in a CSS box; returns the CSS size of the frame. */
  layout(boxW, boxH, dpr = globalThis.devicePixelRatio || 1) {
    const { width: W, height: H } = this.store.project.settings;
    const fit = Math.min(boxW / W, boxH / H);
    const cssW = Math.max(1, Math.floor(W * fit));
    const cssH = Math.max(1, Math.floor(H * fit));
    // Render at the size shown (Full: the project's own size), never larger
    // than the project and at most ~2.2 MP so 4K projects stay smooth.
    let px = Math.min(1, (cssW * dpr) / W);
    if (this.quality === 'half') px *= 0.5;
    else if (this.quality === 'full') px = 1;
    const maxPx = 2_200_000;
    if (W * H * px * px > maxPx) px = Math.sqrt(maxPx / (W * H));
    this.renderScale = px;
    this.compositor?.resize(W * px, H * px, W, H);
    this.invalidate();
    return { cssW, cssH };
  }

  invalidate() {
    // Late results (a decoded frame, a loaded font or worklet) arrive after the editor is left.
    if (this.disposed) return;
    this.dirty = true;
    if (!this.raf) this.raf = requestAnimationFrame(this._tick);
  }

  get time() {
    return this.previewTime ?? this.store.time;
  }

  setPreview(t) {
    if (this.playing) return;
    this.previewTime = t;
    this.invalidate();
  }

  /** Enter interactive scrubbing mode: halts playback immediately and coalesces seeks. */
  beginScrub() {
    if (this.disposed) return;
    if (this.playing) this.pause();
    this._plainRendered.clear();
    this._epoch++;
    this._bgGen++;
    clearTimeout(this._bgTimer);
    this.state = 'scrubbing';
  }

  /** Exit interactive scrubbing mode and ensure the final settled frame renders cleanly. */
  endScrub() {
    if (this.disposed || this.state !== 'scrubbing') return;
    this.state = 'paused';
    this._warmFrameAt(this.time);
    this._warmCutoutAt(this.time);
    this._scheduleBgPreanalyze();
    this.invalidate();
  }

  /** Where playback stops (or loops): the out point when playing the range, else the end. */
  _stopAt() {
    const end = this.store.duration;
    const r = this.store.project.range;
    return this.playRange && r ? Math.min(r.out, end) : end;
  }

  _startAt() {
    const r = this.store.project.range;
    return this.playRange && r ? r.in : 0;
  }

  _wakeProducer() {
    const fn = this._producerWake;
    this._producerWake = null;
    fn?.();
  }

  /** Transition from BUFFERING to PLAYING and lock audio/TimelineClock at the exact transition timestamp. */
  _enterPlaying(epoch) {
    if (this.disposed || this._epoch !== epoch || this.state === 'playing') return;
    this.state = 'playing';
    const now = performance.now();
    this.timeStart = this.store.time;
    this.clockStart = now;
    this.clock.start(this.timeStart, now, this.pool.audioCtx);
    this._startWait = null;
    this.renderFrame(this.store.time);
    if (!this.raf && this.state === 'playing') this.raf = requestAnimationFrame(this._tick);
  }

  /** loop overrides the preference for this playback only (for one-shot previews). */
  play({ range, loop } = {}) {
    if (this.playing || this.disposed) return;
    if (range !== undefined) this.playRange = Boolean(range);
    this._loopOverride = loop == null ? null : Boolean(loop);
    const end = this._stopAt();
    if (end <= 0) return;
    const t = this.store.time;
    const frameUs = Math.round(US / Math.max(1, this.store.fps || 30));
    const eofTol = Math.max(1000, Math.round(frameUs * 0.6));
    if (t >= end - eofTol || (this.playRange && t < this._startAt())) this.store.seek(this._startAt());
    this.previewTime = null;
    this._decode.clear();
    this._sources.clear();
    this._epoch++;
    this._bgGen++;
    clearTimeout(this._bgTimer);
    const epoch = this._epoch;
    this.compositor?.warmProjectPrograms?.(this.store.project);
    this.pool.ensureAudio();
    this.audioGraph.prepare();

    const startTime = this.store.time;
    const hasCutout = Boolean(this.compositor && usesPersonMatte(this.store.project));
    const unified = Boolean(this.compositor && this._useUnifiedVideoDecoder());
    const hasVideoAtStart = collectVideoLayers(evaluate(this.store.project, startTime)).length > 0;

    if (!unified && !hasCutout) {
      this.state = 'playing';
      const now = performance.now();
      this.clockStart = now;
      this.timeStart = startTime;
      this.clock.start(startTime, now, this.pool.audioCtx);
      this._holdClock();
      this.emit('play', { playing: true });
      this.invalidate();
      return;
    }

    const lead = unified ? (hasVideoAtStart || hasCutout ? BUFFER_LEAD_FRAMES : 0) : BUFFER_LEAD_FRAMES;
    const readyNow = unified
      ? (lead === 0 || this._allVideoFramesReady(startTime, lead))
      : this._cutoutFramesReady(startTime, BUFFER_LEAD_FRAMES);
    this.state = readyNow ? 'playing' : 'buffering';
    if (this.state === 'buffering') {
      // Keep audio and clock paused during BUFFERING until lead frames are cached in FrameCache.
      this.pool.pauseAll();
      this.clock.stop();
      this._startWait = null;
      this.emit('play', { playing: true });
      this._startVideoProducer(epoch);
      return;
    }
    const now = performance.now();
    this.clockStart = now;
    this.timeStart = startTime;
    this.clock.start(startTime, now, this.pool.audioCtx);
    if (!unified) this._holdClock();
    else this._startWait = null;
    this.emit('play', { playing: true });
    if (unified || hasCutout) this._startVideoProducer(epoch);
    this.invalidate();
  }

  pause() {
    if (!this.playing && this.state !== 'scrubbing') return;
    const end = this._stopAt();
    this._epoch++;
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.dirty = false;
    this.state = 'paused';
    this.playRange = false;
    this._loopOverride = null;
    this._startWait = null;
    this.clock.stop();
    this._wakeProducer();
    this.pool.pauseAll();
    // Stop at the start of the frame on screen, so the timecode shows that frame too. At the
    // end it stays put, so Play starts over.
    if (this.store.time < end - 1000) this.store.seek(frameStartAt(this.store.time, this.store.fps));
    this.emit('play', { playing: false });
    this._warmFrameAt(this.time);
    this.renderFrame(this.time);
    this._scheduleBgPreanalyze();
  }

  toggle() {
    if (this.playing) this.pause();
    else this.play();
  }

  /** Legacy startup hold helper retained for non-WebCodecs fallback/unit tests. */
  _holdClock() {
    this._startWait = { until: performance.now() + 800, ref: null, synced: false, last: this.timeStart };
  }

  /** Legacy clock hold query retained for non-WebCodecs fallback/unit tests. */
  _heldTime(now) {
    const w = this._startWait;
    if (!w) return null;
    const ref = w.ref;
    const el = ref?.entry.el;
    if (now >= w.until || (w.synced && (!ref || el.paused))) {
      this._startWait = null;
      return null;
    }
    let t = this.timeStart + (now - this.clockStart) * 1000;
    const moved = el && !el.seeking ? el.currentTime - ref.sec : NaN;
    if (moved > -0.001 && moved < 1) {
      const videoAt = ref.t + (Math.max(0, moved) * US) / ref.speed;
      if (t > videoAt + US / this.store.fps / 2) {
        t = Math.max(w.last, videoAt);
        this.timeStart = t;
        this.clockStart = now;
      }
    }
    w.last = t;
    return t;
  }

  /** Seek the store as the playback clock moves (not a jump made by the user). */
  _clockSeek(t) {
    this._ownSeek = true;
    try {
      this.store.seek(t);
    } finally {
      this._ownSeek = false;
    }
  }

  /** Run the playback clock on from time t. */
  _restartClock(t) {
    this._epoch++;
    const now = performance.now();
    this.timeStart = t;
    this.clockStart = now;
    this.clock.start(t, now, this.pool.audioCtx);
    if (!this._useUnifiedVideoDecoder()) this._holdClock();
    this._wakeProducer();
    if (this.playing && (this._useUnifiedVideoDecoder() || (this.compositor && usesPersonMatte(this.store.project)))) {
      this._startVideoProducer(this._epoch);
    }
    this.invalidate();
  }

  _tick() {
    this.raf = 0;
    if (this.disposed) return;
    if (this.state === 'buffering') return;

    if (this.state === 'playing') {
      const now = performance.now();
      const end = this._stopAt();
      const fps = Math.max(1, this.store.fps || 30);
      const unified = this._useUnifiedVideoDecoder();
      this.clock.syncExternalAnchors(this.timeStart, this.clockStart);
      const held = (!unified && this._startWait) ? this._heldTime(now) : null;
      const tRaw = held ?? this.clock.currentUs(now, this.pool.audioCtx);
      const t = (unified && tRaw < end)
        ? Math.min(end, Math.max(this.timeStart, this.clock.quantize(tRaw, fps).timeUs))
        : tRaw;
      const shouldLoop = (this._loopOverride ?? this.loop) && end - this._startAt() > 50_000;

      // Never allow buffering checks on the EOF boundary to trap playback in a buffering<->playing livelock.
      if (tRaw >= end && !shouldLoop) {
        this._clockSeek(end);
        this.pause();
        return;
      }

      const targetT = tRaw >= end ? this._startAt() : t;
      const nearEnd = !shouldLoop && tRaw >= end - Math.round((US / fps) * 0.25);
      const checkReady = unified
        ? this._allVideoFramesReady(targetT, 1)
        : (!usesPersonMatte(this.store.project) || this._cutoutFramesReady(targetT, 1));
      if (!nearEnd && this.compositor && !checkReady) {
        // Buffer ran dry: pause audio and clock cleanly until BUFFER_LEAD_FRAMES are back.
        this.state = 'buffering';
        this.clock.stop();
        this.pool.pauseAll();
        this._startWait = null;
        this._wakeProducer();
        return;
      }

      if (tRaw >= end && shouldLoop) {
        const startAt = this._startAt();
        this.timeStart = startAt;
        this.clockStart = now;
        this.clock.start(startAt, now, this.pool.audioCtx);
        if (!unified) this._holdClock();
        this._clockSeek(startAt);
      } else {
        this._clockSeek(t);
      }
      this._wakeProducer();
    }

    if (this.dirty || this.state === 'playing') {
      this.dirty = false;
      this.renderFrame(this.time);
    }
    if (this.state === 'playing') this.raf = requestAnimationFrame(this._tick);
  }

  _resolve(layer) {
    if (layer.kind === 'text' || layer.kind === 'sticker' || layer.kind === 'avatar') return this.text.get(layer, this.renderScale);
    if (layer.kind !== 'media' || !layer.asset) return null;
    if (layer.clip.type === 'image') {
      const bmp = this.pool.image(layer.asset);
      return bmp ? { key: `img:${layer.asset.id}`, source: bmp, width: bmp.width, height: bmp.height, fps: this.store.fps, version: 1 } : null;
    }

    const asset = this.previewAsset(layer.asset);
    const sec = (layer.sourceTime || 0) / US;
    const fps = Math.max(1, this.store.fps || 30);

    // Locked Cutout / Person-Matte pipeline: Video and Matte ALWAYS come from the same exact (assetId, frameIdx).
    if (clipNeedsPersonMatte(layer.clip)) {
      const mc = this.compositor ? (this.compositor._matteCache ||= new MatteCache()) : null;
      const idx = sourceFrameIdx(asset, sec, fps);
      mc?.setPlayhead?.(asset.id, idx);
      const unified = this._useUnifiedVideoDecoder();
      if (unified) this.frameCache.setPlayhead(asset.id, idx);
      const pktOpts = { width: asset.width, height: asset.height, scrubPreview: this.state === 'scrubbing' };
      const fcExact = unified ? this.frameCache.getExact(asset.id, idx) : null;
      const exact = unified
        ? (fcExact?.canvas ? mc?.getAlphaPacket(layer.clip.id, asset.id, idx, layer, { ...pktOpts, sourceCanvas: fcExact.canvas, sec: fcExact.sec }) : null)
        : mc?.getExactPacket(layer.clip.id, asset.id, idx, layer, pktOpts);
      if (exact?.sourceCanvas) {
        this._plainRendered.delete(layer.clip.id);
        return {
          key: `vid:${layer.clip.id}`,
          source: exact.sourceCanvas,
          mediaTime: exact.sec,
          fps,
          width: (asset.proxyOf && asset.width) || exact.sourceCanvas.width,
          height: (asset.proxyOf && asset.height) || exact.sourceCanvas.height,
          version: unified ? fcExact.version : exact.version,
          _cutoutPacket: exact,
        };
      }
      if (!this.playing) this._requestCutoutFrame(layer, asset, idx, sec);
      const coherent = (this.state === 'scrubbing' || this.state === 'paused' || this.state === 'buffering')
        ? (unified
            ? mc?.getCoherentAlphaPacket(layer.clip.id, asset.id, (aid, fidx) => this.frameCache.getExact(aid, fidx), layer, pktOpts)
            : mc?.getLastCoherentPacket(layer.clip.id, asset.id, layer, pktOpts))
        : null;
      if (coherent?.sourceCanvas) {
        return {
          key: `vid:${layer.clip.id}`,
          source: coherent.sourceCanvas,
          mediaTime: coherent.sec,
          fps,
          width: (asset.proxyOf && asset.width) || coherent.sourceCanvas.width,
          height: (asset.proxyOf && asset.height) || coherent.sourceCanvas.height,
          version: unified ? coherent._fcVersion : coherent.version,
          _cutoutPacket: coherent,
        };
      }
      // Avoid a 1-2 frame black screen flash during the brief instant when toggling Remove background ON
      // over an already-visible paused/idle frame; never used for cold open, seeks, scrubbing, or playback.
      if ((this.state === 'paused' || this.state === 'idle') && this._plainRendered.has(layer.clip.id)) {
        const entry = this._frameElements?.get(layer.clip.id);
        const el = entry?.el;
        const tol = 0.5 / fps + 0.01;
        if (el && el.readyState >= 2 && !el.seeking && Math.abs(el.currentTime - sec) <= tol) {
          return { key: `vid:${entry.id}`, source: el, fps, width: (asset.proxyOf && asset.width) || el.videoWidth, height: (asset.proxyOf && asset.height) || el.videoHeight, dynamic: true, _holdUnmattedToggle: true };
        }
      }
      return null;
    }

    if (layer.smoothSlow && !this.playing) {
      const info = this._betweenFrames(layer, sec, asset);
      if (info) return info;
    }

    if (this._useUnifiedVideoDecoder()) {
      const idx = sourceFrameIdx(asset, sec, fps);
      const clipKey = layer.clip?.id || `${asset.id}:${layer.trackIndex ?? 0}`;
      const texKey = `fc:${clipKey}`;
      this.frameCache.setPlayhead(asset.id, idx);
      const exact = this.frameCache.getExact(asset.id, idx);
      if (exact?.canvas) {
        if (this.state === 'paused' || this.state === 'idle') this._plainRendered.add(layer.clip.id);
        const w = (asset.proxyOf && asset.width) || exact.canvas.width;
        const h = (asset.proxyOf && asset.height) || exact.canvas.height;
        const info = { key: texKey, source: exact.canvas, fps, width: w, height: h, version: exact.version };
        if (layer.smoothSlow) {
          const next = this.frameCache.getExact(asset.id, idx + 1);
          if (next?.canvas && next.ts > exact.ts) {
            const frac = framePosition(sec, exact.ts, next.ts);
            const nw = (asset.proxyOf && asset.width) || next.canvas.width;
            const nh = (asset.proxyOf && asset.height) || next.canvas.height;
            const nextInfo = { key: `${texKey}:next`, source: next.canvas, fps, width: nw, height: nh, version: next.version };
            if (frac >= 1 - FRAME_SNAP) return nextInfo;
            if (needsBetween(frac)) info.between = { mode: layer.smoothSlow, frac, next: nextInfo };
          }
        }
        return info;
      }
      if (!this.playing) this._requestVideoFrame(clipKey, asset, idx, sec);
      const coherent = (this.state !== 'playing' || !this.playing) ? this.frameCache.getLastCoherent(asset.id) : null;
      if (coherent?.canvas) {
        return {
          key: texKey,
          source: coherent.canvas,
          fps,
          width: (asset.proxyOf && asset.width) || coherent.canvas.width,
          height: (asset.proxyOf && asset.height) || coherent.canvas.height,
          version: coherent.version,
        };
      }
      return null;
    }

    // Minimal non-WebCodecs fallback for headless jsdom tests lacking VideoDecoder.
    const entry = this._frameElements?.get(layer.clip.id);
    const tol = 0.5 / fps + 0.01;
    const el = entry?.el;
    const elReady = el && el.readyState >= 2;
    const elInfo = () => ({ key: `vid:${entry.id}`, source: el, fps, width: (asset.proxyOf && asset.width) || el.videoWidth, height: (asset.proxyOf && asset.height) || el.videoHeight, dynamic: true });
    if (elReady && !el.seeking && (this.state === 'playing' || Math.abs(el.currentTime - sec) <= tol)) {
      if (this.state === 'playing') this._noteDecode(asset, false);
      else if (this.state === 'paused' || this.state === 'idle') this._plainRendered.add(layer.clip.id);
      return elInfo();
    }
    if (this.state === 'playing' && el) this._noteDecode(asset, true);
    return elReady && !el.seeking ? elInfo() : null;
  }

  /**
   * Smooth slow motion while paused: the exact decoded frames around sec
   * with the in-between position, the same input the export draws from
   * (engine/slow-motion.js). Null until the pair is decoded; the plain frame
   * shows meanwhile.
   */
  _betweenFrames(layer, sec, asset = layer.asset) {
    const pair = this.frames.pair(asset, sec);
    if (!pair) return null;
    const width = asset.width || pair.a.canvas.width;
    const height = asset.height || pair.a.canvas.height;
    const info = { key: `fsa:${asset.id}`, source: pair.a.canvas, width, height, version: pair.version };
    const next = pair.b && { key: `fsb:${asset.id}`, source: pair.b.canvas, width, height, version: pair.version };
    const frac = pair.b ? framePosition(sec, pair.a.ts, pair.b.ts) : 0;
    if (frac >= 1 - FRAME_SNAP) return next;
    if (needsBetween(frac)) info.between = { mode: layer.smoothSlow, frac, next };
    return info;
  }

  /** Assign and sync media elements for time t; returns clipId -> element entry. */
  _syncMedia(t, layers) {
    const pool = this.pool;
    const project = this.store.project;
    const fps = project.settings.fps;
    pool.beginFrame();
    const map = new Map();
    const want = (layer) => {
      if (layer.kind === 'transition') {
        want(layer.from);
        want(layer.to);
        return;
      }
      if (layer.kind !== 'media' || layer.clip.type !== 'video' || !layer.asset) return;
      const sec = layer.sourceTime / US;
      const entry = pool.claim(layer.clip, this.previewAsset(layer.asset), 'video', sec);
      map.set(layer.clip.id, entry);
      this._drive(entry, layer.clip, sec, fps, true, t, layer.held, layer.playbackRate);
      // The clock starts with the first element that plays at a steady speed.
      const w = this._startWait;
      if (w && !w.ref && this.state === 'playing' && !entry.el.paused && !layer.held && !layer.clip.freeze && layer.playbackRate == null && !hasCurve(layer.clip)) w.ref = { entry, sec, t, speed: Math.min(16, Math.max(0.0625, layer.clip.speed || 1)) };
    };
    for (const l of layers) want(l);
    // Sound: audio clips (and video clips whose picture is hidden) still play.
    const heard = new Set();
    for (const { clip, track } of audibleClips(project)) {
      if (t < clip.start || t >= clip.start + clip.duration) continue;
      const asset = this.previewAsset(project.assets[clip.assetId]);
      if (!asset) continue;
      heard.add(clip.id);
      let entry = map.get(clip.id);
      const sec = sourceTimeAt(clip, t) / US;
      if (!entry) {
        entry = pool.claim(clip, asset, clip.type === 'video' ? 'video' : 'audio', sec);
        map.set(clip.id, entry);
        this._drive(entry, clip, sec, fps, false, t);
      }
      this.audioGraph.apply(entry, clip);
      if (entry.gain && this.state === 'playing') {
        const g = track.muted ? 0 : gainAt(clip, t);
        entry.gain.gain.setTargetAtTime(g, pool.audioCtx.currentTime, 0.015);
      }
    }
    // Silence picture-only elements: detached or muted sound, and clips drawn
    // past their cut in a transition (the export cuts their sound there too).
    for (const [id, entry] of map) if (entry.gain && !heard.has(id)) entry.gain.gain.value = 0;
    // Warm up clips about to start so the first frame is ready.
    if (this.state === 'playing') {
      for (const { clip: c, prev, from, sourceTime } of upcomingVideoStarts(project, t, 1.5 * US)) {
        if (from <= t || map.has(c.id) || !project.assets[c.assetId]) continue;
        if (prev && map.has(prev.id) && continuesInto(prev, c)) continue;
        const sec = sourceTime / US;
        const entry = pool.claim(c, this.previewAsset(project.assets[c.assetId]), 'video', sec);
        if (!entry.el.paused) entry.el.pause();
        if (Math.abs(entry.el.currentTime - sec) > 0.05) pool.seek(entry, sec);
        if (entry.gain) entry.gain.gain.value = 0;
      }
    }
    pool.endFrame();
    if (this._startWait && this.state === 'playing') this._startWait.synced = true;
    return map;
  }

  /** held: the picture stays on one frame (a transition past the media's start or end), like a freeze frame. */
  _drive(entry, clip, sec, fps, visual, t = this.time, held = false, playbackRate) {
    const el = entry.el;
    const pastEnd = Number.isFinite(el.duration) && el.duration > 0 && sec >= el.duration - 0.002;
    if (pastEnd) sec = Math.max(0, el.duration - 0.001);
    const still = clip.freeze || held || pastEnd || playbackRate === 0;
    const running = this.state === 'playing';
    if (running && !still && (playbackRate != null || hasCurve(clip))) {
      this._driveCurve(entry, clip, sec, t, playbackRate);
      return;
    }
    if (running && !still) {
      const baseRate = Math.min(16, Math.max(0.0625, clip.speed || 1));
      const keep = clip.keepPitch !== false;
      if ('preservesPitch' in el && el.preservesPitch !== keep) el.preservesPitch = keep;
      else if ('webkitPreservesPitch' in el && el.webkitPreservesPitch !== keep) el.webkitPreservesPitch = keep;
      const unified = this._useUnifiedVideoDecoder();
      if (el.paused) {
        if (Math.abs(el.currentTime - sec) > (unified ? 0.01 : 0.03)) this.pool.seek(entry, sec);
        if (el.playbackRate !== baseRate) el.playbackRate = baseRate;
        entry._playGraceUntil = performance.now() + 90;
        el.play().catch(() => {});
      } else {
        const drift = sec - el.currentTime;
        const inGrace = performance.now() < (entry._playGraceUntil || 0);
        const jumpTol = (inGrace ? 0.09 : (unified ? 0.045 : 0.2)) * baseRate;
        if (!el.seeking && Math.abs(drift) > jumpTol) {
          this.pool.seek(entry, sec + this.pool.seekLead(entry) * baseRate);
          this.audioGraph.reset(entry);
        }
        if (unified && !el.seeking) {
          const nudge = Math.abs(drift) > 0.012 * baseRate ? Math.max(-0.04, Math.min(0.04, drift * 2)) : 0;
          const adj = Math.min(16, Math.max(0.0625, baseRate * (1 + nudge)));
          if (Math.abs(el.playbackRate - adj) > 0.004 * adj) el.playbackRate = adj;
        } else if (el.playbackRate !== baseRate) {
          el.playbackRate = baseRate;
        }
      }
    } else {
      if (!el.paused) el.pause();
      if (entry.gain) entry.gain.gain.value = 0;
      if (this._useUnifiedVideoDecoder() && this.state === 'scrubbing') return;
      const tol = this._useUnifiedVideoDecoder() ? 0.25 : (visual ? (running ? 0.5 / fps : 0.001) : 0.05);
      if (Math.abs(el.currentTime - sec) > tol) this.pool.seek(entry, sec);
    }
  }

  /**
   * Play a clip with a speed curve: the element's rate follows the curve
   * every frame, nudged to cancel drift; a large drift seeks.
   */
  _driveCurve(entry, clip, sec, t, playbackRate) {
    const el = entry.el;
    const v = playbackRate ?? speedAt(clip, t - clip.start);
    const keep = clip.keepPitch !== false;
    if ('preservesPitch' in el && el.preservesPitch !== keep) el.preservesPitch = keep;
    else if ('webkitPreservesPitch' in el && el.webkitPreservesPitch !== keep) el.webkitPreservesPitch = keep;
    const drift = sec - el.currentTime;
    if (el.paused) {
      if (Math.abs(drift) > 0.03) this.pool.seek(entry, sec);
      el.playbackRate = Math.min(16, Math.max(0.0625, v));
      el.play().catch(() => {});
      return;
    }
    if (!el.seeking && Math.abs(drift) > 0.25 * Math.max(1, v)) {
      this.pool.seek(entry, sec + this.pool.seekLead(entry) * v);
      this.audioGraph.reset(entry);
    }
    const nudge = Math.max(-0.5, Math.min(0.5, (drift * 2) / Math.max(0.1, v)));
    const rate = Math.min(16, Math.max(0.0625, v * (1 + nudge)));
    if (Math.abs(el.playbackRate - rate) > 0.01 * rate) el.playbackRate = rate;
  }

  renderFrame(t) {
    if (!this.compositor) return;
    const project = this.store.project;
    let layers = evaluate(project, t);
    const dur = this.store.duration;
    if (!layers.length && dur > 0 && t >= dur - 1000) {
      layers = evaluate(project, Math.max(0, dur - 1));
    }
    this._frameElements = this._syncMedia(t, layers);
    this.compositor.render(layers, { settings: project.settings, time: t / US });
    this.text.sweep();
    this.lastLayers = layers;
    this.emit('frame', { time: t });
  }

  /** Eagerly decode video frame(s) at timeline time `t` into FrameCache so cold open / paused / settled scrubs never blank. */
  _warmFrameAt(t) {
    if (this.disposed || !this.compositor || !this._useUnifiedVideoDecoder()) return;
    const fps = Math.max(1, this.store.fps || 30);
    const layers = collectVideoLayers(evaluate(this.store.project, t));
    for (const item of layers) {
      if (clipNeedsPersonMatte(item.clip)) continue;
      const asset = this.previewAsset(item.asset);
      if (this.frames.isFailed(asset)) continue;
      const sec = (item.sourceTime || 0) / US;
      const idx = sourceFrameIdx(asset, sec, fps);
      const clipKey = item.clip?.id || `${asset.id}:${item.trackIndex ?? 0}`;
      this.frameCache.setPlayhead(asset.id, idx);
      if (!this.frameCache.has(asset.id, idx)) {
        this._requestVideoFrame(clipKey, asset, idx, sec);
      }
    }
  }

  /** Latest-wins single-frame WebCodecs decode into FrameCache for urgent paused/scrub targets (keyed per layer slot). */
  _requestVideoFrame(jobKey, asset, idx, sec) {
    if (this.disposed || !this.compositor || !this._useUnifiedVideoDecoder() || this.frames.isFailed(asset)) return;
    const assetId = asset.id;
    let job = this._videoJobs.get(jobKey);
    if (!job) {
      job = { inFlight: null, latest: null, active: null };
      this._videoJobs.set(jobKey, job);
    }
    if (job.inFlight && !job.latest && job.active && job.active.assetId === assetId && job.active.idx === idx && job.active.epoch === this._epoch) {
      return;
    }
    this._bgGen++;
    clearTimeout(this._bgTimer);
    this.frameCache.setPlayhead(assetId, idx);
    job.latest = { epoch: this._epoch, asset, assetId, idx, sec };
    if (job.inFlight) return;

    job.inFlight = (async () => {
      try {
        while (!this.disposed && !this.playing && job.latest) {
          const cur = job.latest;
          job.latest = null;
          job.active = { assetId: cur.assetId, idx: cur.idx, epoch: cur.epoch };
          if (this.frameCache.has(cur.assetId, cur.idx)) continue;
          this._urgentVideoInFlight++;
          try {
            const snap = await this.frames.decodeExact(
              cur.asset,
              cur.sec,
              () => !this.disposed && !this.playing && job.latest === null,
            );
            if (!snap?.canvas || this.disposed || this.playing || job.latest !== null) {
              if (snap?.canvas) {
                snap.canvas.width = 0;
                snap.canvas.height = 0;
              }
              continue;
            }
            this.frameCache.set(cur.assetId, cur.idx, { canvas: snap.canvas, sec: cur.sec, ts: snap.ts });
            if (!this.disposed && !this.playing) this.invalidate();
          } finally {
            this._urgentVideoInFlight = Math.max(0, this._urgentVideoInFlight - 1);
          }
        }
      } finally {
        job.active = null;
        job.inFlight = null;
      }
    })();
  }

  /** Eagerly decode & infer cutout frame(s) at timeline time `t` so cold open / paused edits never flash black. */
  _warmCutoutAt(t) {
    if (this.disposed || !this.compositor || !usesPersonMatte(this.store.project)) return;
    const mc = (this.compositor._matteCache ||= new MatteCache());
    const unified = this._useUnifiedVideoDecoder();
    const fps = Math.max(1, this.store.fps || 30);
    const layers = collectCutoutVideoLayers(evaluate(this.store.project, t));
    for (const item of layers) {
      const asset = this.previewAsset(item.asset);
      const sec = (item.sourceTime || 0) / US;
      const idx = sourceFrameIdx(asset, sec, fps);
      mc.setPlayhead?.(asset.id, idx);
      const readyNow = unified
        ? (this.frameCache.has(asset.id, idx) && mc.hasAlpha(asset.id, idx))
        : mc.hasFrame(item.clip.id, asset.id, idx);
      if (!readyNow) {
        this._requestCutoutFrame(item, asset, idx, sec);
      } else if (this.state !== 'scrubbing' && (item.cutout?.smooth ?? 0) > 0 && idx > 0 && mc.hasAlpha && !mc.hasAlpha(asset.id, idx - 1)) {
        this._requestCutoutFrame(item, asset, idx, sec);
      }
    }
  }

  /** Capture an active `<video>` element frame immediately when FrameSource container isn't open yet. */
  _snapshotCurrentMedia(clipId, sec, fps) {
    if (this.state === 'scrubbing') return null;
    const el = this._frameElements?.get(clipId)?.el;
    if (!el || el.seeking || el.readyState < 2 || el.videoWidth <= 0) return null;
    const tol = 0.6 / Math.max(1, fps) + 0.015;
    if (Math.abs(el.currentTime - sec) > tol) return null;
    const canvas = snapshotVideoElement(el, this.frames.height || 720);
    return canvas ? { canvas, ts: el.currentTime } : null;
  }

  /** Latest-wins single-frame decode + inference for paused / scrub / cold-open targets. */
  _requestCutoutFrame(layer, asset, idx, sec) {
    if (this.disposed || !this.compositor) return;
    const mc = (this.compositor._matteCache ||= new MatteCache());
    const clipId = layer.clip.id;
    let job = this._cutoutJobs.get(clipId);
    if (!job) {
      job = { inFlight: null, latest: null, active: null };
      this._cutoutJobs.set(clipId, job);
    }
    if (job.inFlight && !job.latest && job.active && job.active.assetId === asset.id && job.active.idx === idx && job.active.epoch === this._epoch) {
      return;
    }
    this._bgGen++;
    clearTimeout(this._bgTimer);
    mc.setPlayhead?.(asset.id, idx);
    job.latest = { epoch: this._epoch, seq: ++this._urgentSeq, layer, asset, assetId: asset.id, idx, sec };
    if (job.inFlight) return;

    job.inFlight = (async () => {
      try {
        while (!this.disposed && !this.playing && job.latest) {
          const cur = job.latest;
          job.latest = null;
          job.active = { assetId: cur.assetId, idx: cur.idx, epoch: cur.epoch };
          const unified = this._useUnifiedVideoDecoder();
          const fps = Math.max(1, this.store.fps || 30);
          const needSteadinessPrev = this.state !== 'scrubbing'
            && (cur.layer.cutout?.smooth ?? 0) > 0
            && cur.idx > 0
            && Boolean(mc.hasAlpha && !mc.hasAlpha(cur.assetId, cur.idx - 1));

          const hasCurrent = unified
            ? (this.frameCache.has(cur.assetId, cur.idx) && mc.hasAlpha(cur.assetId, cur.idx))
            : mc.hasFrame(clipId, cur.assetId, cur.idx);

          if (!hasCurrent) {
            this._urgentInFlight++;
            try {
              if (unified && segmenterState() !== 'ready') await segmenterReady();
              if (this.disposed || this.playing || job.latest !== null) continue;
              let fcHit = unified ? this.frameCache.getExact(cur.assetId, cur.idx) : null;
              let snap = null;
              if (!fcHit?.canvas) {
                if (!this.frames.isReady(cur.asset)) {
                  snap = this._snapshotCurrentMedia(clipId, cur.sec, fps);
                  if (snap?.canvas) this.frames.request(cur.asset, cur.sec);
                }
                if (!snap?.canvas) {
                  snap = await this.frames.decodeExact(
                    cur.asset,
                    cur.sec,
                    () => !this.disposed && !this.playing && job.latest === null,
                  );
                }
                if (!snap?.canvas || this.disposed || this.playing || job.latest !== null) {
                  if (snap?.canvas) {
                    snap.canvas.width = 0;
                    snap.canvas.height = 0;
                  }
                  continue;
                }
                if (unified) {
                  this.frameCache.set(cur.assetId, cur.idx, { canvas: snap.canvas, sec: cur.sec, ts: snap.ts });
                  fcHit = this.frameCache.getExact(cur.assetId, cur.idx);
                }
              }

              if (unified && fcHit?.canvas) {
                const pkt = mc.hasAlpha(cur.assetId, cur.idx)
                  ? mc.getAlphaPacket(clipId, cur.assetId, cur.idx, cur.layer, { sourceCanvas: fcHit.canvas, sec: fcHit.sec, width: cur.asset.width, height: cur.asset.height })
                  : await mc.inferFromCanvas(cur.layer, {
                      assetId: cur.assetId,
                      sourceCanvas: fcHit.canvas,
                      ownsSourceCanvas: false,
                      sec: cur.sec,
                      frameIdx: cur.idx,
                      width: cur.asset.width || fcHit.canvas.width,
                      height: cur.asset.height || fcHit.canvas.height,
                      storeFrame: false,
                      priority: 'urgent',
                      seq: cur.seq,
                    });
                if (pkt && !this.disposed && !this.playing) this.invalidate();
              } else if (snap?.canvas) {
                const pkt = mc.hasAlpha(cur.assetId, cur.idx)
                  ? mc.pairCanvas(cur.layer, {
                      assetId: cur.assetId,
                      sourceCanvas: snap.canvas,
                      ownsSourceCanvas: true,
                      sec: cur.sec,
                      frameIdx: cur.idx,
                      width: cur.asset.width || snap.canvas.width,
                      height: cur.asset.height || snap.canvas.height,
                    })
                  : await mc.inferFromCanvas(cur.layer, {
                      assetId: cur.assetId,
                      sourceCanvas: snap.canvas,
                      ownsSourceCanvas: true,
                      sec: cur.sec,
                      frameIdx: cur.idx,
                      width: cur.asset.width || snap.canvas.width,
                      height: cur.asset.height || snap.canvas.height,
                      priority: 'urgent',
                      seq: cur.seq,
                    });
                if (pkt && !this.disposed && !this.playing) this.invalidate();
              }
            } finally {
              this._urgentInFlight = Math.max(0, this._urgentInFlight - 1);
            }
          }

          // Deterministic paused Steadiness: fetch (frameIdx - 1) compact alpha on demand without cloning video pixels.
          if (needSteadinessPrev && !this.disposed && !this.playing && this.state !== 'scrubbing' && job.latest === null) {
            const prevIdx = cur.idx - 1;
            const prevSec = Math.max(0, prevIdx / fps);
            const prevFc = unified ? this.frameCache.getExact(cur.assetId, prevIdx) : null;
            const prevSnap = prevFc?.canvas
              ? { canvas: prevFc.canvas, owned: false }
              : await this.frames.decodeExact(
                  cur.asset,
                  prevSec,
                  () => !this.disposed && !this.playing && job.latest === null,
                ).then((r) => (r?.canvas ? { canvas: r.canvas, owned: true } : null));
            if (prevSnap?.canvas && !this.disposed && !this.playing && job.latest === null) {
              const prevPkt = await mc.inferFromCanvas(cur.layer, {
                assetId: cur.assetId,
                sourceCanvas: prevSnap.canvas,
                ownsSourceCanvas: prevSnap.owned,
                sec: prevSec,
                frameIdx: prevIdx,
                width: cur.asset.width || prevSnap.canvas.width,
                height: cur.asset.height || prevSnap.canvas.height,
                storeFrame: false,
                priority: 'urgent',
                seq: ++this._urgentSeq,
              });
              if (prevPkt && !this.disposed && !this.playing) this.invalidate();
            } else if (prevSnap?.owned && prevSnap.canvas) {
              prevSnap.canvas.width = 0;
              prevSnap.canvas.height = 0;
            }
          }
        }
      } finally {
        job.active = null;
        job.inFlight = null;
      }
    })();
  }

  /** Whether all cutout video layers across `frameSpan` frames starting at `t` are cached. */
  _cutoutFramesReady(t, frameSpan = 1) {
    const mc = this.compositor?._matteCache;
    if (!mc) return false;
    const unified = this._useUnifiedVideoDecoder();
    const fps = Math.max(1, this.store.fps || 30);
    const end = this._stopAt();
    for (let k = 0; k < frameSpan; k++) {
      const tk = t + Math.round((k * US) / fps);
      if (k > 0 && tk >= end) break;
      const items = collectCutoutVideoLayers(evaluate(this.store.project, tk));
      for (const item of items) {
        const asset = this.previewAsset(item.asset);
        const idx = sourceFrameIdx(asset, (item.sourceTime || 0) / US, fps);
        const ok = unified
          ? (this.frameCache.has(asset.id, idx) && mc.hasAlpha(asset.id, idx))
          : mc.hasFrame(item.clip.id, asset.id, idx);
        if (!ok) return false;
      }
    }
    return true;
  }

  /** Whether all general & cutout video layers across `frameSpan` frames at `t` are ready in WebCodecs cache. */
  _allVideoFramesReady(t, frameSpan = 1) {
    const fps = Math.max(1, this.store.fps || 30);
    const end = this._stopAt();
    const mc = this.compositor?._matteCache;
    for (let k = 0; k < frameSpan; k++) {
      const tk = t + Math.round((k * US) / fps);
      if (k > 0 && tk >= end) break;
      const items = collectVideoLayers(evaluate(this.store.project, tk));
      for (const item of items) {
        const asset = this.previewAsset(item.asset);
        if (this.frames.isFailed(asset)) continue;
        const idx = sourceFrameIdx(asset, (item.sourceTime || 0) / US, fps);
        if (!this.frameCache.has(asset.id, idx)) return false;
        if (clipNeedsPersonMatte(item.clip) && !mc?.hasAlpha(asset.id, idx)) return false;
      }
    }
    return true;
  }

  /**
   * Unified sequential WebCodecs lookahead producer for general playback and cutout layers.
   * Streams keyed by `(sourceVideoID)` advance continuously across split cuts without re-seeking.
   */
  _startVideoProducer(epoch) {
    if (!this.compositor || this.disposed) return;
    const pool = createStreamPool(this.frames);
    const unified = this._useUnifiedVideoDecoder();

    (async () => {
      try {
        while (!this.disposed && this._epoch === epoch && this.playing) {
          const fps = Math.max(1, this.store.fps || 30);
          const end = this._stopAt();
          const shouldLoop = (this._loopOverride ?? this.loop) && end - this._startAt() > 50_000;
          const baseT = this.state === 'buffering' ? this.store.time : Math.max(this.store.time, this.time);
          const mc = usesPersonMatte(this.store.project) ? (this.compositor._matteCache ||= new MatteCache()) : null;

          let picked = null;
          const mcHeadroom = !mc || mc.totalBytes < mc.maxBytes * 0.92 || this.state === 'buffering';
          if (mcHeadroom) {
            let prevTk = baseT;
            for (let k = 0; k <= PREFETCH_AHEAD_FRAMES; k++) {
              let tk = baseT + Math.round((k * US) / fps);
              if (tk >= end) {
                if (!shouldLoop) {
                  if (prevTk < end - 1 && end > 0) tk = end - 1;
                  else break;
                } else {
                  tk = this._startAt() + (tk - end);
                }
              }
              prevTk = tk;
              const items = unified
                ? collectVideoLayers(evaluate(this.store.project, tk))
                : collectCutoutVideoLayers(evaluate(this.store.project, tk));
              for (const item of items) {
                const asset = this.previewAsset(item.asset);
                if (this.frames.isFailed(asset)) continue;
                const sec = (item.sourceTime || 0) / US;
                const idx = sourceFrameIdx(asset, sec, fps);
                const needsCut = clipNeedsPersonMatte(item.clip);
                const hasFc = this.frameCache.has(asset.id, idx);
                const hasMc = !needsCut || (unified ? Boolean(mc?.hasAlpha(asset.id, idx)) : Boolean(mc?.hasFrame(item.clip.id, asset.id, idx)));
                if ((unified && !hasFc) || (needsCut && !hasMc)) {
                  picked = { layer: item, asset, assetId: asset.id, idx, sec, needsCut, hasFc };
                  break;
                }
              }
              if (picked) break;
              if (tk === end - 1 && !shouldLoop) break;
            }
          }

          if (this._epoch !== epoch || !this.playing || this.disposed) break;

          if (!picked) {
            if (this.state === 'buffering') this._enterPlaying(epoch);
            await new Promise((r) => {
              this._producerWake = r;
              setTimeout(r, 6);
            });
            continue;
          }

          let fcEntry = picked.hasFc ? this.frameCache.getExact(picked.assetId, picked.idx) : null;
          if (!fcEntry?.canvas) {
            const snap = await pool.acquire(
              picked.asset,
              picked.sec,
              () => !this.disposed && this._epoch === epoch && this.playing,
              { canStream: !picked.layer.held && !picked.layer.clip.freeze },
            );
            if (this._epoch !== epoch || !this.playing || this.disposed) {
              if (snap?.canvas) {
                snap.canvas.width = 0;
                snap.canvas.height = 0;
              }
              break;
            }
            if (!snap?.canvas) continue;
            if (unified) {
              this.frameCache.set(picked.assetId, picked.idx, { canvas: snap.canvas, sec: picked.sec, ts: snap.ts });
              fcEntry = this.frameCache.getExact(picked.assetId, picked.idx);
            } else {
              fcEntry = { canvas: snap.canvas, ts: snap.ts, owned: true };
            }
          }

          if (picked.needsCut && fcEntry?.canvas && mc) {
            if (segmenterState() !== 'ready') {
              await segmenterReady();
              if (this._epoch !== epoch || !this.playing || this.disposed) {
                if (fcEntry.owned) { fcEntry.canvas.width = 0; fcEntry.canvas.height = 0; }
                break;
              }
              if (unified) fcEntry = this.frameCache.getExact(picked.assetId, picked.idx);
            }
            if (fcEntry?.canvas && !mc.hasAlpha(picked.assetId, picked.idx)) {
              await mc.inferFromCanvas(picked.layer, {
                assetId: picked.assetId,
                sourceCanvas: fcEntry.canvas,
                ownsSourceCanvas: Boolean(fcEntry.owned),
                sec: picked.sec,
                frameIdx: picked.idx,
                width: picked.asset.width || fcEntry.canvas.width,
                height: picked.asset.height || fcEntry.canvas.height,
                storeFrame: !unified,
                priority: 'urgent',
                seq: ++this._urgentSeq,
              });
            } else if (!unified && fcEntry?.canvas && mc.hasAlpha(picked.assetId, picked.idx)) {
              mc.pairCanvas(picked.layer, {
                assetId: picked.assetId,
                sourceCanvas: fcEntry.canvas,
                ownsSourceCanvas: Boolean(fcEntry.owned),
                sec: picked.sec,
                frameIdx: picked.idx,
                width: picked.asset.width || fcEntry.canvas.width,
                height: picked.asset.height || fcEntry.canvas.height,
              });
            }
          }

          if (this._epoch !== epoch || !this.playing || this.disposed) break;

          const readyLead = unified
            ? this._allVideoFramesReady(this.store.time, BUFFER_LEAD_FRAMES)
            : this._cutoutFramesReady(this.store.time, BUFFER_LEAD_FRAMES);
          if (this.state === 'buffering' && readyLead) {
            this._enterPlaying(epoch);
          }
        }
      } catch (err) {
        console.error('[Player] _startVideoProducer failed:', err);
      } finally {
        await pool.closeAll();
      }
    })();
  }

  /**
   * Schedule cooperative bidirectional expanding-wave lookahead around the playhead
   * when idle/paused so scrubbing hits warm FrameCache / MatteCache entries instantly.
   */
  _scheduleBgPreanalyze(delayMs = 120) {
    if (this.disposed || this.playing || this.state === 'scrubbing' || !this.compositor) return;
    const unified = this._useUnifiedVideoDecoder();
    const hasCutout = segmenterState() === 'ready' && usesPersonMatte(this.store.project);
    if (!unified && !hasCutout) return;
    clearTimeout(this._bgTimer);
    const gen = ++this._bgGen;
    this._bgTimer = setTimeout(() => {
      this._bgTimer = 0;
      if (this._bgGen === gen) void this._runBgPreanalyze(gen);
    }, delayMs);
  }

  async _runBgPreanalyze(gen) {
    const unified = this._useUnifiedVideoDecoder();
    const hasCutout = segmenterState() === 'ready' && usesPersonMatte(this.store.project);
    if (this.disposed || this._bgGen !== gen || this.playing || this.state === 'scrubbing' || this._urgentInFlight > 0 || this._urgentVideoInFlight > 0) return;
    if (!this.compositor || (!unified && !hasCutout)) return;
    const mc = hasCutout ? (this.compositor._matteCache ||= new MatteCache()) : null;
    const dur = this.store.duration;
    if (dur <= 0) return;
    const fps = Math.max(1, this.store.fps || 30);
    const stepUs = Math.round(US / fps);
    const anchorT = Math.max(0, Math.min(dur - 1, frameStartAt(this.store.time, fps)));
    const totalFrames = Math.max(1, Math.ceil(dur / stepUs));
    const maxWaveRadius = Math.min(totalFrames, 120);
    const pool = createStreamPool(this.frames);

    const shouldStop = () => (
      this.disposed
      || this._bgGen !== gen
      || this.playing
      || this.state === 'scrubbing'
      || this._urgentInFlight > 0
      || this._urgentVideoInFlight > 0
    );

    const processRange = async (fromT, toT) => {
      for (let tk = fromT; tk < toT; tk += stepUs) {
        if (shouldStop()) return false;
        const fcFull = !unified || this.frameCache.frameBytes >= this.frameCache.maxBytes * 0.72;
        const mcFull = !mc || mc.alphaBytes >= mc.maxAlphaBytes * 0.85;
        if (fcFull && mcFull) return false;

        const items = unified
          ? collectVideoLayers(evaluate(this.store.project, tk))
          : collectCutoutVideoLayers(evaluate(this.store.project, tk));
        for (const item of items) {
          if (shouldStop()) return false;
          const asset = this.previewAsset(item.asset);
          if (this.frames.isFailed(asset)) continue;
          const sec = (item.sourceTime || 0) / US;
          const idx = sourceFrameIdx(asset, sec, fps);
          const needsCut = hasCutout && clipNeedsPersonMatte(item.clip) && !mc.hasAlpha(asset.id, idx) && !mcFull;
          const needsFc = unified && !this.frameCache.has(asset.id, idx) && !fcFull;
          if (!needsFc && !needsCut) continue;

          let snap = null;
          let ownedSnap = true;
          if (!needsFc && needsCut) {
            const fcHit = this.frameCache.getExact(asset.id, idx);
            if (fcHit?.canvas) {
              snap = { canvas: fcHit.canvas, ts: fcHit.ts };
              ownedSnap = false;
            }
          }
          if (!snap) {
            snap = await pool.acquire(
              asset,
              sec,
              () => !shouldStop(),
              { canStream: !item.held && !item.clip.freeze },
            );
            if (shouldStop()) {
              if (snap?.canvas) {
                snap.canvas.width = 0;
                snap.canvas.height = 0;
              }
              return false;
            }
            if (!snap?.canvas) continue;
            if (needsFc) {
              this.frameCache.set(asset.id, idx, { canvas: snap.canvas, sec, ts: snap.ts });
              ownedSnap = false;
              if (!needsCut) snap = null;
            }
          }

          if (needsCut && snap?.canvas && mc) {
            await mc.inferFromCanvas(item, {
              assetId: asset.id,
              sourceCanvas: snap.canvas,
              ownsSourceCanvas: ownedSnap,
              sec,
              frameIdx: idx,
              width: asset.width || snap.canvas.width,
              height: asset.height || snap.canvas.height,
              storeFrame: false,
              priority: 'background',
            });
          } else if (ownedSnap && snap?.canvas) {
            snap.canvas.width = 0;
            snap.canvas.height = 0;
          }
          await new Promise((r) => setTimeout(r, 2));
        }
      }
      return true;
    };

    try {
      const bands = [15, 45, maxWaveRadius];
      let prevR = 0;
      for (const band of bands) {
        const r = Math.min(band, maxWaveRadius);
        if (r <= prevR) continue;
        const fwdStart = Math.min(dur, anchorT + prevR * stepUs);
        const fwdEnd = Math.min(dur, anchorT + r * stepUs);
        if (fwdEnd > fwdStart && !(await processRange(fwdStart, fwdEnd))) break;

        if (anchorT > prevR * stepUs) {
          const bwdEnd = Math.max(0, anchorT - prevR * stepUs);
          const bwdStart = Math.max(0, anchorT - r * stepUs);
          if (bwdEnd > bwdStart && !(await processRange(bwdStart, bwdEnd))) break;
        }
        prevR = r;
      }
    } finally {
      await pool.closeAll();
    }
  }

  /**
   * Render a variant of the frame at t and read it back (color analysis and
   * the eyedropper). pick(layers) returns the layers to draw (for example one
   * clip with its grading switched off). Returns { width, height, data,
   * layers } with RGBA8 rows top first, or null when there is no preview.
   * The visible preview is redrawn afterwards.
   */
  probe(t, pick) {
    if (!this.compositor) return null;
    const project = this.store.project;
    const all = evaluate(project, t);
    this._frameElements = this._syncMedia(t, all);
    const layers = pick(all);
    const settings = { ...project.settings, background: { type: 'color', color: '#000000' } };
    this.compositor.render(layers, { settings, time: t / US });
    const px = this.compositor.readPixels();
    this.invalidate();
    return { ...px, layers };
  }

  /** Whether the picture for a layer is available right now. */
  hasSource(layer) {
    return Boolean(this._resolve(layer)?.source);
  }

  /** Box of a visual clip in project pixels (for the transform overlay). */
  boxFor(layer) {
    if (!this.compositor) return null;
    let info = null;
    if (layer.kind === 'avatar') info = { projW: layer.frameW, projH: layer.frameH };
    else if (layer.kind === 'text' || layer.kind === 'sticker') info = this.text.measure(layer.clip);
    else if (layer.kind === 'media') {
      const a = layer.asset;
      info = { width: a?.width || layer.width, height: a?.height || layer.height };
    }
    return this.compositor.layerBox(layer, info);
  }

  dispose() {
    this.disposed = true;
    this._epoch++;
    this._bgGen++;
    clearTimeout(this._bgTimer);
    this.state = 'paused';
    this.clock.stop();
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this._wakeProducer();
    this.offs.forEach((off) => off());
    this.pool.dispose();
    this.frames.dispose();
    this.frameCache.dispose();
    this.text.dispose();
    this.compositor?.dispose();
  }
}
