/**
 * Live preview: owns the compositor, media pool, deterministic transport state
 * machine (idle | paused | buffering | playing | scrubbing), and playback clock.
 * Video decoding/scheduling lives in PlaybackScheduler; audio element sync lives
 * in AudioSyncController.
 */
import { Emitter } from '../lib/emitter.js';
import { US, frameStartAt } from '../lib/time.js';
import { Compositor } from './compositor.js';
import { MediaPool } from './media-pool.js';
import { AudioGraph } from './audio-graph.js';
import { TextCache } from './text.js';
import { FrameSource } from './frame-source.js';
import { FrameCache, isVideoFrame, frameDims, isClosedFrame, releaseFrameSurface } from './frame-cache.js';
import { releaseCanvasSurface } from './playhead-cache.js';
import * as desktopBridge from '../desktop/bridge.js';
import { TimelineClock } from './timeline-clock.js';
import { AudioSyncController } from './audio-sync.js';
import { PlaybackScheduler, BUFFER_LEAD_FRAMES, collectVideoLayers, collectCutoutVideoLayers, sourceFrameIdx } from './playback-scheduler.js';
import { mediaSourceFor } from '../storage/library.js';
import { evaluate } from './scene.js';
import { framePosition, needsBetween, FRAME_SNAP } from '../model/slow-motion.js';
import { ensureLuts, onLutLoaded } from './luts.js';
import { onCutoutReady, onCutoutProgress, getCutoutClipProgress, MatteCache, clipNeedsPersonMatte, usesPersonMatte, matteFpsFor, matteFrameIdx } from './cutout.js';
import { warmSegmenter, segmenterState } from '../media/segmenter.js';
import { proxyMode, previewSource } from '../model/proxy.js';

/** Suffix of the pool and decoder ids of proxy files (one per asset). */
const PROXY_ID = '~proxy';

function activeClipKeys(layers) {
  const out = new Set();
  if (!layers) return out;
  for (let i = 0; i < layers.length; i++) {
    const l = layers[i];
    if (!l) continue;
    if (l.kind === 'transition') {
      if (l.from?.clip?.id) out.add(l.from.clip.id);
      if (l.to?.clip?.id) out.add(l.to.clip.id);
    } else if (l.clip?.id) {
      out.add(l.clip.id);
    } else if (l.asset?.id) {
      out.add(`${l.asset.id}:${l.trackIndex ?? 0}`);
    }
  }
  return out;
}

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

function fnvMix(h, v) {
  return Math.imul((h ^ v) | 0, FNV_PRIME) >>> 0;
}

function fnvStr(h, s) {
  if (!s) return fnvMix(h, 0);
  const str = String(s);
  h = fnvMix(h, str.length);
  for (let i = 0; i < str.length; i++) h = fnvMix(h, str.charCodeAt(i));
  return h;
}

const _f64 = new Float64Array(1);
const _u32 = new Uint32Array(_f64.buffer);

function fnvNum(h, n) {
  const v = Number(n) || 0;
  if ((v | 0) === v) return fnvMix(h, v);
  _f64[0] = v;
  return fnvMix(fnvMix(h, _u32[0]), _u32[1]);
}

/**
 * Allocation-free 53-bit exact rolling FNV-1a structural hash for cache invalidation
 * (order-independent XOR+sum over assets; ignores shader-only slider edits).
 */
export function projectStructSig(project) {
  if (!project) return 0;
  const s = project.settings;
  let h1 = FNV_OFFSET;
  let h2 = 0x9e3779b9;
  h1 = fnvNum(h1, s?.width || 0);
  h1 = fnvNum(h1, s?.height || 0);
  h1 = fnvNum(h1, s?.fps || 30);

  const assets = project.assets;
  if (assets) {
    let xorA = 0;
    let sumA = 0;
    let count = 0;
    for (const id in assets) {
      if (!Object.prototype.hasOwnProperty.call(assets, id)) continue;
      const a = assets[id];
      let ah = fnvStr(FNV_OFFSET, id);
      ah = fnvStr(ah, a?.hash);
      ah = fnvStr(ah, a?.sourcePath);
      ah = fnvNum(ah, a?.duration || 0);
      xorA ^= ah;
      sumA = (sumA + ah) | 0;
      count++;
    }
    h1 = fnvMix(fnvMix(fnvMix(h1, count), xorA), sumA);
    h2 = fnvMix(fnvMix(h2, xorA), sumA);
  }

  const tracks = project.tracks;
  if (tracks) {
    for (let ti = 0; ti < tracks.length; ti++) {
      const t = tracks[ti];
      h1 = fnvStr(h1, t.kind);
      h1 = fnvMix(h1, t.hidden ? 1 : 0);
      h2 = fnvMix(h2, ti);
      const clips = t.clips;
      if (!clips) continue;
      for (let ci = 0; ci < clips.length; ci++) {
        const c = clips[ci];
        h1 = fnvStr(h1, c.id);
        h1 = fnvStr(h1, c.type);
        h1 = fnvMix(h1, (c.disabled ? 1 : 0) | (c.freeze ? 2 : 0) | (clipNeedsPersonMatte(c) ? 4 : 0));
        h1 = fnvStr(h1, c.assetId);
        h1 = fnvNum(h1, c.start);
        h1 = fnvNum(h1, c.duration);
        h1 = fnvNum(h1, c.in || 0);
        h1 = fnvNum(h1, c.speed || 1);
        h1 = fnvStr(h1, c.effect);
        h1 = fnvStr(h1, c.filter);
        h1 = fnvStr(h1, c.blend);
        h1 = fnvStr(h1, c.transition?.id);
        h2 = fnvNum(fnvStr(h2, c.id), c.start);
        const fx = c.effects;
        if (fx?.length) {
          h1 = fnvMix(h1, fx.length);
          for (let fi = 0; fi < fx.length; fi++) h1 = fnvStr(h1, fx[fi]?.id);
        }
      }
    }
  }
  return (h1 >>> 0) * 0x200000 + (h2 & 0x1fffff);
}

export class Player extends Emitter {
  /** proxies: optional ProxyManager; ready proxies stand in for heavy media in the preview. */
  constructor({ store, library, canvas, proxies = null }) {
    super();
    this.store = store;
    this.library = library;
    this.proxies = proxies;
    this.showOriginal = false;
    this._views = new WeakMap();
    this._sources = new Map();
    this._decode = new Map();
    this.canvas = canvas;
    this.state = 'idle'; // 'idle' | 'paused' | 'buffering' | 'playing' | 'scrubbing'
    this.buffering = false;
    this.contextLost = false;
    this.waitingForCutout = false;
    this._waitingCutoutOpts = null;
    this._waitingClipIds = null;
    this._resumeAfterScrub = false;
    this._inBeginScrub = false;
    this._epoch = 0;
    this.clock = new TimelineClock();
    this.previewTime = null;
    this.renderScale = 1;
    this._decodeSeenFrame = new Set();
    this._lastGoodByClip = new Map();
    this._cutoutWarmUpSent = false;
    this.raf = 0;
    this.dirty = true;

    const urlFor = (a) => (a.proxyOf ? proxies.url(a.proxyOf) : library.mediaURL(a));
    const blobFor = (a) => (a.proxyOf ? proxies.blob(a.proxyOf).then((b) => b || Promise.reject(new Error('Proxy missing'))) : library.mediaBlob(a));
    const sourceFor = (a) => {
      if (!a.proxyOf) return mediaSourceFor(library, a);
      return (async () => {
        const mb = await import('mediabunny');
        const streamUrl = typeof proxies.urlFor === 'function'
          ? await Promise.resolve(proxies.urlFor(a.proxyOf)).catch(() => null)
          : (typeof proxies.url === 'function' && proxies.cache?.isDesktop
            ? await Promise.resolve(proxies.url(a.proxyOf)).catch(() => null)
            : null);
        if (streamUrl && typeof mb.UrlSource === 'function' && /^(sibcut-media|https?|file):/i.test(streamUrl)) {
          return new mb.UrlSource(streamUrl);
        }
        const b = await proxies.blob(a.proxyOf);
        if (!b) throw new Error('Proxy missing');
        return new mb.BlobSource(b);
      })();
    };

    this.pool = new MediaPool({ library, onReady: () => this.invalidate(), urlFor });
    this.audioGraph = new AudioGraph(this.pool, { onReady: () => this.invalidate() });
    this.text = new TextCache({ onFontLoaded: () => this.invalidate() });
    this.frames = new FrameSource({ library, onFrame: () => this.invalidate(), blobFor, sourceFor });
    this.frameCache = new FrameCache({ onRelease: (canvas) => this._onFrameCacheRelease(canvas) });
    try {
      this.compositor = new Compositor(canvas, { resolve: (layer) => this._resolve(layer) });
    } catch (err) {
      this.compositor = null;
      this.error = err;
    }

    this.audioSync = new AudioSyncController({
      pool: this.pool,
      audioGraph: this.audioGraph,
      getProject: () => this.store.project,
      getState: () => this.state,
      previewAsset: (a) => this.previewAsset(a),
    });
    this.scheduler = new PlaybackScheduler(this);

    this._syncDynamicBudget();
    this._lastStructSig = projectStructSig(this.store.project);
    this._hasCutout = usesPersonMatte(this.store.project);

    this.offs = [
      store.on('change', () => {
        // Always check the allocation-free structural hash so inspector toggles
        // that go through editClip/removeBackground ({ structural: false })
        // still update _hasCutout, reconcile caches, and warm shaders.
        const sig = projectStructSig(this.store.project);
        const structural = sig !== this._lastStructSig;
        if (structural) {
          this._lastStructSig = sig;
          this._hasCutout = usesPersonMatte(this.store.project);
          if (this._hasCutout) this._maybeWarmCutout();
          if (this.waitingForCutout && !this._waitingClipsStillActive()) {
            this.cancelWaitingForCutout();
          }
          this.scheduler.cancelBackground();
          this.scheduler.pruneCanceledBakes?.(this.store.project);
          this._syncDynamicBudget();
          this.frameCache.reconcile(this.store.project, { proxySuffix: PROXY_ID });
          this.compositor?.caches?.peek('matte')?.reconcile?.(this.store.project, { proxySuffix: PROXY_ID });
          this.compositor?.warmProjectPrograms?.(this.store.project);
        }
        this.invalidate();
        if (!this.playing) {
          if (structural) {
            this.scheduler.warmFrameAt(this.time);
            this.scheduler.warmCutoutAt(this.time);
            this.scheduler.scheduleBgPreanalyze();
          } else if (this._hasCutout) {
            this.scheduler.warmCutoutAt(this.time);
          }
        }
      }),
      store.on('time', ({ time }) => {
        if (!this.playing) {
          if (this.waitingForCutout && !this._ownSeek) {
            this.cancelWaitingForCutout();
          }
          if (this.state === 'scrubbing') this.scheduler.cancelBackground();
          else {
            this.scheduler.warmFrameAt(time);
            this.scheduler.warmCutoutAt(time);
            this.scheduler.scheduleBgPreanalyze();
          }
          this.invalidate();
        } else if (!this._ownSeek) {
          this._restartClock(time);
        }
      }),
      store.on('change', () => this._loadLuts()),
      onLutLoaded(() => this.invalidate()),
      onCutoutProgress(() => this._checkWaitingCutout()),
      onCutoutReady(() => {
        this.invalidate();
        if (!this.playing && this.state !== 'scrubbing') {
          this.scheduler.warmCutoutAt(this.time);
          this.scheduler.scheduleBgPreanalyze();
        }
      }),
    ];

    const onContextLost = (e) => {
      e?.preventDefault?.();
      if (this.disposed || this.contextLost) return;
      this.contextLost = true;
      if (this.compositor) this.compositor.lost = true;
      if (this.playing || this.state === 'scrubbing' || this.waitingForCutout) this.pause();
      this._setBuffering(false);
      this.emit('webglcontextlost', { lost: true });
    };
    const onRestored = () => {
      if (this.disposed) return;
      this.contextLost = false;
      if (this.compositor) this.compositor.lost = false;
      this.emit('webglcontextrestored', { lost: false });
      this.invalidate();
    };
    canvas.addEventListener?.('webglcontextlost', onContextLost);
    canvas.addEventListener?.('webglcontextrestored', onRestored);
    this.offs.push(
      () => canvas.removeEventListener?.('webglcontextlost', onContextLost),
      () => canvas.removeEventListener?.('webglcontextrestored', onRestored),
    );
    if (proxies) {
      this.offs.push(proxies.on('change', ({ hash, removed } = {}) => {
        if (removed) this._forgetProxies(hash);
        this.invalidate();
      }));
    }

    this._loadLuts();
    this._tick = this._tick.bind(this);
    queueMicrotask(() => {
      if (this.disposed) return;
      this._maybeWarmCutout();
      this.compositor?.warmProjectPrograms?.(this.store.project);
      if (!this.playing) {
        this.scheduler.warmFrameAt(this.time);
        this.scheduler.warmCutoutAt(this.time);
        this.scheduler.scheduleBgPreanalyze();
      }
    });
  }

  _maybeWarmCutout() {
    if (this.disposed || this._cutoutWarmUpSent || !this._hasCutout) return;
    this._cutoutWarmUpSent = true;
    if (typeof desktopBridge.requestCutoutWarmUp === 'function') {
      void Promise.resolve(desktopBridge.requestCutoutWarmUp()).catch(() => {});
    }
    void warmSegmenter();
  }

  _onFrameCacheRelease(canvas) {
    for (const held of this._lastGoodByClip.values()) {
      if (held.source === canvas) {
        held.evictedFromCache = true;
        return true;
      }
    }
    return this.frames?.recycleCanvas?.(canvas) ?? false;
  }

  _releaseLastGood(entry) {
    if (!entry) return;
    if (entry.cloned) {
      releaseFrameSurface(entry.source);
    } else if (entry.evictedFromCache) {
      if (!this.frames?.recycleCanvas?.(entry.source)) {
        releaseCanvasSurface(entry.source);
      }
    }
    entry.source = null;
  }

  _rememberLastGood(clipKey, assetId, idx, entry, width, height) {
    const src = entry?.canvas;
    if (!src || isClosedFrame(src)) return;
    const prev = this._lastGoodByClip.get(clipKey);
    if (prev && prev.assetId === assetId && prev.version === entry.version && !isClosedFrame(prev.source)) {
      return;
    }
    if (isVideoFrame(src) && typeof src.clone === 'function') {
      let heldSrc;
      try { heldSrc = src.clone(); } catch { return; }
      this._releaseLastGood(prev);
      this._lastGoodByClip.set(clipKey, {
        assetId,
        frameIdx: idx,
        version: entry.version,
        sec: entry.sec,
        source: heldSrc,
        width,
        height,
        cloned: true,
        evictedFromCache: false,
      });
      return;
    }
    this._releaseLastGood(prev);
    this._lastGoodByClip.set(clipKey, {
      assetId,
      frameIdx: idx,
      version: entry.version,
      sec: entry.sec,
      source: src,
      width,
      height,
      cloned: false,
      evictedFromCache: false,
    });
  }

  _pruneLastGood(layers) {
    if (!this._lastGoodByClip.size) return;
    const active = activeClipKeys(layers);
    for (const [k, entry] of this._lastGoodByClip) {
      if (!active.has(k)) {
        this._releaseLastGood(entry);
        this._lastGoodByClip.delete(k);
      }
    }
  }

  _clearLastGoodByAsset(assetId) {
    for (const [k, entry] of this._lastGoodByClip) {
      if (entry.assetId === assetId) {
        this._releaseLastGood(entry);
        this._lastGoodByClip.delete(k);
      }
    }
  }

  _noteDecodeOnce(clipKey, idx, asset, missed) {
    const seenKey = `${clipKey}|${idx}`;
    if (this._decodeSeenFrame.has(seenKey)) return;
    this._decodeSeenFrame.add(seenKey);
    this._noteDecode(asset, missed);
  }

  get timeStart() {
    return this.clock ? this.clock.timeStart : (this._fallbackTimeStart ?? 0);
  }

  set timeStart(v) {
    if (this.clock) this.clock.setAnchorTime(v);
    else this._fallbackTimeStart = v;
  }

  get clockStart() {
    return this.clock ? this.clock.clockStart : (this._fallbackClockStart ?? 0);
  }

  set clockStart(v) {
    if (this.clock) this.clock.setAnchorClock(v);
    else this._fallbackClockStart = v;
  }

  get playing() {
    return this.state === 'playing' || this.state === 'buffering';
  }

  set playing(v) {
    this.state = v ? 'playing' : 'paused';
    if (!v && this.buffering) this._setBuffering(false);
  }

  _setBuffering(on) {
    const next = Boolean(on);
    if (this.buffering === next) return;
    this.buffering = next;
    if (!this.disposed) this.emit('buffering', { buffering: next });
  }

  get supported() {
    return Boolean(this.compositor);
  }

  get time() {
    return this.previewTime ?? this.store.time;
  }

  _syncDynamicBudget() {
    const s = this.store.project?.settings;
    this.frameCache?.configureBudget?.();
    const mc = this.compositor?.caches?.peek('matte');
    if (mc?.configureBudget && s) {
      mc.configureBudget({ width: s.width, height: s.height });
    }
  }

  /**
   * The asset the preview plays for a project asset: a stand-in that reads
   * the proxy file when proxies are on and the proxy is ready, else the
   * asset itself. Held steady while playing.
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

  usingProxies() {
    for (const v of this._sources.values()) if (v === 'proxy') return true;
    return false;
  }

  setShowOriginal(on) {
    this.showOriginal = Boolean(on);
    this._sources.clear();
    this.invalidate();
    this.emit('proxy', { original: this.showOriginal });
  }

  forgetAsset(assetId) {
    if (!assetId) return;
    this.scheduler.cancelBackground();
    const mc = this.compositor?.caches?.peek('matte');
    for (const id of [assetId, assetId + PROXY_ID]) {
      this._clearLastGoodByAsset(id);
      this.pool.forgetAsset(id);
      this.frames.forget(id);
      this.frameCache?.invalidateSource?.(id);
      mc?.invalidateAsset?.(id);
    }
    this._sources.delete(assetId);
    this._decode.delete(assetId);
    this.invalidate();
  }

  _forgetProxies(hash) {
    const mc = this.compositor?.caches?.peek('matte');
    for (const a of Object.values(this.store.project.assets)) {
      if (hash && a.hash !== hash) continue;
      const proxyId = a.id + PROXY_ID;
      this._clearLastGoodByAsset(proxyId);
      this.pool.forgetAsset(proxyId);
      this.frames.forget(proxyId);
      this.frameCache?.invalidateSource?.(proxyId);
      mc?.invalidateAsset?.(proxyId);
      this._sources.delete(a.id);
    }
  }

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

  layout(boxW, boxH, dpr = globalThis.devicePixelRatio || 1) {
    const { width: W, height: H } = this.store.project.settings;
    const fit = Math.min(boxW / W, boxH / H);
    const cssW = Math.max(1, Math.floor(W * fit));
    const cssH = Math.max(1, Math.floor(H * fit));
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
    if (this.disposed) return;
    this.dirty = true;
    if (!this.raf) this.raf = requestAnimationFrame(this._tick);
  }

  setPreview(t) {
    if (this.playing) return;
    this.previewTime = t;
    this.invalidate();
  }

  beginScrub() {
    if (this.disposed || this.state === 'scrubbing') return;
    if (this.waitingForCutout) this.cancelWaitingForCutout();
    const wasPlaying = this.playing;
    this._resumeAfterScrub = wasPlaying;
    if (wasPlaying) {
      this._inBeginScrub = true;
      try {
        this.pause();
      } finally {
        this._inBeginScrub = false;
      }
    }
    this._epoch++;
    this.scheduler.cancelBackground();
    this.state = 'scrubbing';
  }

  endScrub() {
    if (this.disposed || this.state !== 'scrubbing') return;
    const shouldResume = this._resumeAfterScrub;
    this._resumeAfterScrub = false;
    this.state = 'paused';
    if (shouldResume && this._stopAt() > 0) {
      this.play();
      return;
    }
    this.scheduler.warmFrameAt(this.time);
    this.scheduler.warmCutoutAt(this.time);
    this.scheduler.scheduleBgPreanalyze();
    this.invalidate();
  }

  _stopAt() {
    const end = this.store.duration;
    const r = this.store.project.range;
    return this.playRange && r ? Math.min(r.out, end) : end;
  }

  _startAt() {
    const r = this.store.project.range;
    return this.playRange && r ? r.in : 0;
  }

  _enterPlaying(epoch) {
    if (this.disposed || this._epoch !== epoch || this.state === 'playing') return;
    this.state = 'playing';
    this._setBuffering(false);
    this.proxies?.setPlaybackActive?.(true);
    this.clock.start(this.store.time, performance.now(), this.pool.audioCtx);
    this.renderFrame(this.store.time);
    if (!this.raf && this.state === 'playing') this.raf = requestAnimationFrame(this._tick);
  }

  _uncachedCutoutLayersAt(t) {
    if (!this.compositor || !this._hasCutout) return [];
    const fps = Math.max(1, this.store.fps || 30);
    const layers = collectCutoutVideoLayers(evaluate(this.store.project, t));
    const segState = segmenterState();
    const uncached = [];
    for (const item of layers) {
      const asset = this.previewAsset(item.asset);
      if (!asset || this.frames.isFailed(asset)) continue;
      if (this.scheduler?.isBakeCanceled?.(asset)) continue;
      const prog = getCutoutClipProgress(item.clip, asset, fps);
      if (!prog || prog.status === 'ready') continue;
      const activelyBaking = prog.status === 'analyzing' || prog.bakeState === 'baking';
      if (activelyBaking) {
        uncached.push({ layer: item, asset, progress: prog });
      } else if (segState !== 'failed' && ((prog.bakeState === 'paused' && prog.total > 0) || (prog.total > 0 && prog.done < prog.total) || segState === 'ready')) {
        uncached.push({ layer: item, asset, progress: prog });
      }
    }
    return uncached;
  }

  _waitingClipsStillActive() {
    if (!this._waitingClipIds?.size) return false;
    const layers = collectCutoutVideoLayers(evaluate(this.store.project, this.store.time));
    const present = new Set(layers.map((l) => l.clip.id));
    for (const id of this._waitingClipIds) {
      if (!present.has(id)) return false;
    }
    return true;
  }

  _checkWaitingCutout() {
    if (!this.waitingForCutout || this.disposed) return;
    if (this.state === 'scrubbing' || !this._waitingClipsStillActive()) {
      this.cancelWaitingForCutout();
      return;
    }
    const uncached = this._uncachedCutoutLayersAt(this.store.time);
    if (!uncached.length) {
      const opts = this._waitingCutoutOpts || {};
      this.waitingForCutout = false;
      this._waitingCutoutOpts = null;
      this._waitingClipIds = null;
      this.emit('cutout-wait', { waiting: false });
      this.play({ ...opts, force: true });
    }
  }

  /** Cancel waiting for cutout cache and stay paused (background baking continues). */
  cancelWaitingForCutout() {
    if (!this.waitingForCutout) return;
    this.waitingForCutout = false;
    this._waitingCutoutOpts = null;
    this._waitingClipIds = null;
    this.emit('cutout-wait', { waiting: false });
  }

  /** Override the cutout cache wait and play immediately. */
  playAnyway() {
    const opts = this._waitingCutoutOpts || {};
    this.waitingForCutout = false;
    this._waitingCutoutOpts = null;
    this._waitingClipIds = null;
    this.emit('cutout-wait', { waiting: false });
    this.play({ ...opts, force: true });
  }

  play({ range, loop, force } = {}) {
    if (this.playing || this.disposed || this.contextLost) return;
    if (range !== undefined) this.playRange = Boolean(range);
    this._loopOverride = loop == null ? null : Boolean(loop);
    const end = this._stopAt();
    if (end <= 0) return;
    const t = this.store.time;
    const frameUs = Math.round(US / Math.max(1, this.store.fps || 30));
    const eofTol = Math.max(1000, Math.round(frameUs * 0.6));
    if (t >= end - eofTol || (this.playRange && t < this._startAt())) this._clockSeek(this._startAt());
    this.previewTime = null;

    const startTime = this.store.time;
    if (!force) {
      const uncached = this._uncachedCutoutLayersAt(startTime);
      if (uncached.length) {
        this.waitingForCutout = true;
        this._waitingCutoutOpts = { range: this.playRange, loop: this._loopOverride };
        this._waitingClipIds = new Set(uncached.map((u) => u.layer.clip.id));
        this.emit('cutout-wait', { waiting: true });
        this.scheduler.ensureBgPreanalyze?.(0);
        return;
      }
    }
    if (this.waitingForCutout) this.cancelWaitingForCutout();

    this._decode.clear();
    this._sources.clear();
    this._epoch++;
    this.scheduler.cancelBackground();
    const epoch = this._epoch;
    this.compositor?.warmProjectPrograms?.(this.store.project);
    this.pool.ensureAudio();
    this.audioGraph.prepare();

    if (!this.compositor) {
      this.state = 'playing';
      this.clock.start(startTime, performance.now(), this.pool.audioCtx);
      this.emit('play', { playing: true });
      this.invalidate();
      return;
    }

    const hasVideoAtStart = collectVideoLayers(evaluate(this.store.project, startTime)).length > 0;
    const lead = (hasVideoAtStart || this._hasCutout) ? BUFFER_LEAD_FRAMES : 0;
    const readyNow = lead === 0 || this.scheduler.allVideoFramesReady(startTime, lead);
    this.state = readyNow ? 'playing' : 'buffering';
    if (this.state === 'buffering') {
      this.pool.pauseAll();
      this.clock.stop();
      this._setBuffering(true);
      this.emit('play', { playing: true });
      this.scheduler.startVideoProducer(epoch);
      return;
    }
    this._setBuffering(false);
    this.clock.start(startTime, performance.now(), this.pool.audioCtx);
    this.proxies?.setPlaybackActive?.(true);
    this.emit('play', { playing: true });
    this.scheduler.startVideoProducer(epoch);
    this.invalidate();
  }

  pause() {
    if (this.waitingForCutout) this.cancelWaitingForCutout();
    if (!this._inBeginScrub) this._resumeAfterScrub = false;
    if (!this.playing && this.state !== 'scrubbing') return;
    const end = this._stopAt();
    this._epoch++;
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.dirty = false;
    this.state = 'paused';
    this._setBuffering(false);
    this.playRange = false;
    this._loopOverride = null;
    this.clock.stop();
    this.proxies?.setPlaybackActive?.(false);
    this.scheduler.wakeProducer();
    this.pool.pauseAll();
    if (this.store.time < end - 1000) this.store.seek(frameStartAt(this.store.time, this.store.fps));
    this.emit('play', { playing: false });
    this.scheduler.warmFrameAt(this.time);
    this.renderFrame(this.time);
    if (!this._inBeginScrub) this.scheduler.scheduleBgPreanalyze();
  }

  toggle() {
    if (this.waitingForCutout) this.cancelWaitingForCutout();
    else if (this.playing) this.pause();
    else this.play();
  }

  _clockSeek(t) {
    this._ownSeek = true;
    try {
      this.store.seek(t);
    } finally {
      this._ownSeek = false;
    }
  }

  _restartClock(t) {
    this._epoch++;
    this.clock.start(t, performance.now(), this.pool.audioCtx);
    this.scheduler.wakeProducer();
    if (this.playing && this.compositor) this.scheduler.startVideoProducer(this._epoch);
    this.invalidate();
  }

  _tick() {
    this.raf = 0;
    if (this.disposed || this.state === 'buffering') return;

    if (this.state === 'playing') {
      const now = performance.now();
      const end = this._stopAt();
      const fps = Math.max(1, this.store.fps || 30);
      const tRaw = this.clock.currentUs(now, this.pool.audioCtx);
      const t = tRaw < end
        ? Math.min(end, Math.max(this.timeStart, this.clock.quantize(tRaw, fps).timeUs))
        : tRaw;
      const shouldLoop = (this._loopOverride ?? this.loop) && end - this._startAt() > 50_000;

      if (tRaw >= end && !shouldLoop) {
        this._clockSeek(end);
        this.pause();
        return;
      }

      const tickEpoch = this._epoch;
      let audioTime = Math.min(end, Math.max(0, tRaw));
      let nextTime = t;
      if (tRaw >= end && shouldLoop) {
        const startAt = this._startAt();
        this.clock.start(startAt, now, this.pool.audioCtx);
        audioTime = startAt;
        nextTime = startAt;
      }
      this.scheduler.wakeProducer();
      this.dirty = false;
      this.renderFrame(nextTime, audioTime);
      if (this.state === 'playing' && this._epoch === tickEpoch) {
        this._clockSeek(nextTime);
      }
      if (this.state === 'playing') this.raf = requestAnimationFrame(this._tick);
      return;
    }

    if (this.dirty) {
      this.dirty = false;
      this.renderFrame(this.time);
    }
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
    const idx = sourceFrameIdx(asset, sec, fps);
    this.frameCache.setPlayhead(asset.id, idx);

    // Locked cutout / person-matte pipeline: video stays at full asset FPS while matte uses canonical <= 30fps index.
    if (clipNeedsPersonMatte(layer.clip)) {
      const mc = this.compositor?.caches?.get('matte', () => new MatteCache()) || null;
      const mFps = matteFpsFor(asset, fps);
      const mIdx = matteFrameIdx(asset, sec, fps);
      mc?.setPlayhead?.(asset.id, mIdx);
      const pktOpts = { width: asset.width, height: asset.height, scrubPreview: this.state === 'scrubbing' };
      const fcExact = this.frameCache.getExact(asset.id, idx);
      const exact = fcExact?.canvas
        ? mc?.getAlphaPacket(layer.clip.id, asset.id, mIdx, layer, { ...pktOpts, sourceCanvas: fcExact.canvas, sec: fcExact.sec })
        : null;
      if (exact?.sourceCanvas && !isClosedFrame(exact.sourceCanvas)) {
        const dims = frameDims(exact.sourceCanvas);
        if (this.state === 'playing') this._noteDecodeOnce(layer.clip.id, idx, layer.asset, false);
        return {
          key: `vid:${layer.clip.id}`,
          source: exact.sourceCanvas,
          mediaTime: exact.sec,
          fps,
          width: (asset.proxyOf && asset.width) || dims.w,
          height: (asset.proxyOf && asset.height) || dims.h,
          version: fcExact.version,
          _cutoutPacket: exact,
        };
      }
      if (this.state === 'playing') {
        this._noteDecodeOnce(layer.clip.id, idx, layer.asset, true);
        this.scheduler.wakeProducer();
      } else {
        this.scheduler.requestCutoutFrame(layer, asset, idx, sec, mIdx);
      }
      const coherent = mc?.getCoherentAlphaPacket(
        layer.clip.id,
        asset.id,
        (aid, mFidx, alSec) => {
          const vSec = typeof alSec === 'number' && Number.isFinite(alSec) ? alSec : (mFidx / mFps);
          const vIdx = sourceFrameIdx(asset, vSec, fps);
          const hit = this.frameCache.getExact(aid, vIdx);
          if (hit) return hit;
          const exactSame = this.frameCache.getExact(aid, mFidx);
          if (exactSame && matteFrameIdx(asset, exactSame.sec, fps) === mFidx) return exactSame;
          return null;
        },
        layer,
        pktOpts,
      );
      if (coherent?.sourceCanvas && !isClosedFrame(coherent.sourceCanvas)) {
        const dims = frameDims(coherent.sourceCanvas);
        return {
          key: `vid:${layer.clip.id}`,
          source: coherent.sourceCanvas,
          mediaTime: coherent.sec,
          fps,
          width: (asset.proxyOf && asset.width) || dims.w,
          height: (asset.proxyOf && asset.height) || dims.h,
          version: coherent._fcVersion,
          _cutoutPacket: coherent,
        };
      }
      return null;
    }

    if (layer.smoothSlow && !this.playing) {
      const info = this._betweenFrames(layer, sec, asset);
      if (info) return info;
    }

    const clipKey = layer.clip?.id || `${asset.id}:${layer.trackIndex ?? 0}`;
    const texKey = `fc:${clipKey}`;
    const exact = this.frameCache.getExact(asset.id, idx);
    if (exact?.canvas && !isClosedFrame(exact.canvas)) {
      const dims = frameDims(exact.canvas);
      const width = (asset.proxyOf && asset.width) || dims.w;
      const height = (asset.proxyOf && asset.height) || dims.h;
      if (this.state === 'playing') this._noteDecodeOnce(clipKey, idx, layer.asset, false);
      this._rememberLastGood(clipKey, asset.id, idx, exact, width, height);
      const info = {
        key: texKey,
        source: exact.canvas,
        fps,
        width,
        height,
        version: exact.version,
      };
      if (layer.smoothSlow) {
        const next = this.frameCache.getExact(asset.id, idx + 1);
        if (next?.canvas && !isClosedFrame(next.canvas) && next.ts > exact.ts) {
          const nextDims = frameDims(next.canvas);
          const frac = framePosition(sec, exact.ts, next.ts);
          const nextInfo = {
            key: `${texKey}:next`,
            source: next.canvas,
            fps,
            width: (asset.proxyOf && asset.width) || nextDims.w,
            height: (asset.proxyOf && asset.height) || nextDims.h,
            version: next.version,
          };
          if (frac >= 1 - FRAME_SNAP) return nextInfo;
          if (needsBetween(frac)) info.between = { mode: layer.smoothSlow, frac, next: nextInfo };
        }
      }
      return info;
    }
    if (this.state === 'playing') {
      this._noteDecodeOnce(clipKey, idx, layer.asset, true);
      this.scheduler.wakeProducer();
    } else {
      this.scheduler.requestVideoFrame(clipKey, asset, idx, sec);
    }
    // Hold the last valid decoded frame for THIS exact clip during transient decode stalls
    // (never show a stale frame from a different clip!).
    const held = this._lastGoodByClip.get(clipKey);
    if (held && held.assetId === asset.id && !isClosedFrame(held.source)) {
      return {
        key: texKey,
        source: held.source,
        fps,
        width: held.width,
        height: held.height,
        version: held.version,
      };
    }
    if (!this.playing) {
      const coherent = this.frameCache.getLastCoherent(asset.id);
      if (coherent?.canvas && !isClosedFrame(coherent.canvas)) {
        const dims = frameDims(coherent.canvas);
        return {
          key: texKey,
          source: coherent.canvas,
          fps,
          width: (asset.proxyOf && asset.width) || dims.w,
          height: (asset.proxyOf && asset.height) || dims.h,
          version: coherent.version,
        };
      }
    }
    return null;
  }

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

  renderFrame(t, audioTime = t) {
    if (!this.compositor) return;
    this._decodeSeenFrame.clear();
    const project = this.store.project;
    let layers = evaluate(project, t);
    const dur = this.store.duration;
    if (!layers.length && dur > 0 && t >= dur - 1000) {
      layers = evaluate(project, Math.max(0, dur - 1));
    }
    this._pruneLastGood(layers);
    this._frameElements = this.audioSync.syncMedia(audioTime);
    this.compositor.render(layers, { settings: project.settings, time: t / US });
    this.text.sweep();
    this.lastLayers = layers;
    this.emit('frame', { time: t });
  }

  probe(t, pick) {
    if (!this.compositor) return null;
    const project = this.store.project;
    const all = evaluate(project, t);
    this._frameElements = this.audioSync.syncMedia(t);
    const layers = pick(all);
    const settings = { ...project.settings, background: { type: 'color', color: '#000000' } };
    this.compositor.render(layers, { settings, time: t / US });
    const px = this.compositor.readPixels();
    this.invalidate();
    return { ...px, layers };
  }

  hasSource(layer) {
    return Boolean(this._resolve(layer)?.source);
  }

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
    this.waitingForCutout = false;
    this._waitingCutoutOpts = null;
    this._waitingClipIds = null;
    this._resumeAfterScrub = false;
    this._epoch++;
    this.scheduler.dispose();
    this.state = 'paused';
    this.buffering = false;
    this.clock.stop();
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.offs.forEach((off) => off());
    for (const entry of this._lastGoodByClip.values()) this._releaseLastGood(entry);
    this._lastGoodByClip.clear();
    this.pool.dispose();
    this.audioGraph?.dispose?.();
    this.frames.dispose();
    this.frameCache.dispose();
    this.text.dispose();
    this.compositor?.dispose();
  }
}
