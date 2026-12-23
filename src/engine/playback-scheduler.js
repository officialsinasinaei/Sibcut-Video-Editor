/**
 * Unified WebCodecs frame & neural cutout matte scheduler.
 * Manages sequential stream pooling, urgent latest-wins decode/inference jobs,
 * playback lead lookahead producer, and cooperative idle expanding-wave warmup.
 */
import { US, FRAME_SLACK, frameStartAt } from '../lib/time.js';
import { evaluate } from './scene.js';
import {
  MatteCache,
  clipNeedsPersonMatte,
  matteFpsFor,
  matteFrameIdx,
  matteFrameCount,
  clipMatteFrameRange,
  matteCacheKeyForAsset,
  setCutoutProgress,
} from './cutout.js';
import { allClipsDeep } from '../model/compound.js';
import { sourceTimeAt } from '../model/timeline.js';
import { segmenterState, ready as segmenterReady } from '../media/segmenter.js';
import { releaseFrameSurface, frameDims } from './frame-cache.js';

export const PREFETCH_AHEAD_FRAMES = 24;
export const BUFFER_LEAD_FRAMES = 3;
export const BG_RESUME_DEBOUNCE_MS = 250;
const MAX_CONCURRENT_DISK_PREFETCH = 4;
const LIVE_STALE_ADVANCE_SEC = 0.25;

/** Wall-time scaled lookahead (~1.25s, clamped to [24, 90] frames). */
export function prefetchAheadFrames(fps) {
  const safeFps = Math.max(1, Number(fps) || 30);
  return Math.max(24, Math.min(90, Math.round(safeFps * 1.25)));
}

export function sourceFrameIdx(asset, sec, fallbackFps) {
  const fps = Math.max(1, asset?.fps || fallbackFps || 30);
  return Math.max(0, Math.floor((Math.max(0, sec) + FRAME_SLACK) * fps));
}

export function collectVideoLayers(layers) {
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

export function collectCutoutVideoLayers(layers) {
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

/**
 * Multi-track sequential WebCodecs stream pool keyed by `(assetId, cursor)`.
 * Keeps up to `maxPerAsset` concurrent forward cursors open per asset so simultaneous
 * PIP tracks, transitions, and contiguous split cuts never destroy/re-seek each other.
 */
export function createStreamPool(frames, maxPerAsset = 4) {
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
          if (checkActive && !checkActive()) {
            releaseCanvas(res?.canvas);
            return null;
          }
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
          if (checkActive && !checkActive()) {
            releaseCanvas(res?.canvas);
            await opened.close().catch(() => {});
            return null;
          }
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

const releaseCanvas = releaseFrameSurface;

export class PlaybackScheduler {
  constructor(host) {
    this.host = host;
    this.bgGen = 0;
    this.bgTimer = 0;
    this.urgentSeq = 0;
    this.urgentInFlight = 0;
    this.urgentVideoInFlight = 0;
    this.videoJobs = new Map(); // jobKey -> { inFlight, latest, active }
    this.cutoutJobs = new Map(); // clipId -> { inFlight, latest, active }
    this.canceledBakeAssets = new Set(); // assetId / diskKey explicitly canceled by user
    this._activeBakeKey = null;
    this._producerWake = null;
    this._producerToken = 0;
    this._activePool = null;
    this._videoLayersMemo = new Map();
    this._memoProject = null;
    this._memoSig = null;
    this._memoDur = -1;
    this._memoFps = 0;
  }

  /** Memoized `collectVideoLayers(evaluate(project, tk))` invalidated on project/sig/dur/fps change. */
  _videoLayersAt(tk) {
    const h = this.host;
    const proj = h.store.project;
    const sig = h._lastStructSig ?? null;
    const dur = h.store.duration ?? -1;
    const fps = Math.max(1, h.store.fps || 30);
    if (
      this._memoProject !== proj
      || this._memoSig !== sig
      || this._memoDur !== dur
      || this._memoFps !== fps
    ) {
      this._videoLayersMemo.clear();
      this._memoProject = proj;
      this._memoSig = sig;
      this._memoDur = dur;
      this._memoFps = fps;
    }
    let items = this._videoLayersMemo.get(tk);
    if (!items) {
      items = collectVideoLayers(evaluate(proj, tk));
      if (this._videoLayersMemo.size >= 240) {
        const oldest = this._videoLayersMemo.keys().next().value;
        if (oldest !== undefined) this._videoLayersMemo.delete(oldest);
      }
      this._videoLayersMemo.set(tk, items);
    }
    return items;
  }

  _bakeKeysFor(assetOrId) {
    if (!assetOrId) return [];
    const keys = [];
    if (typeof assetOrId === 'object') {
      if (assetOrId.id) keys.push(String(assetOrId.id));
      keys.push(matteCacheKeyForAsset(assetOrId));
    } else {
      const s = String(assetOrId);
      keys.push(s);
      keys.push(matteCacheKeyForAsset(s));
    }
    return keys;
  }

  isBakeCanceled(assetOrId) {
    if (!this.canceledBakeAssets.size || !assetOrId) return false;
    return this._bakeKeysFor(assetOrId).some((k) => this.canceledBakeAssets.has(k));
  }

  /** Cancel automatic background matte baking for an asset until explicitly resumed. */
  cancelClipBake(assetOrId) {
    if (!assetOrId) return;
    const keys = this._bakeKeysFor(assetOrId);
    for (const k of keys) this.canceledBakeAssets.add(k);
    const diskKey = typeof assetOrId === 'object' ? matteCacheKeyForAsset(assetOrId) : (this._matteCache(false)?._diskKeyFor?.(assetOrId) || matteCacheKeyForAsset(assetOrId));
    setCutoutProgress(diskKey, { bakeState: 'canceled' });
    if (this._activeBakeKey === diskKey) {
      this.cancelBackground();
      this.scheduleBgPreanalyze(BG_RESUME_DEBOUNCE_MS);
    }
  }

  /** Resume automatic background matte baking for a previously canceled asset. */
  resumeClipBake(assetOrId) {
    if (!assetOrId) return;
    const keys = this._bakeKeysFor(assetOrId);
    for (const k of keys) this.canceledBakeAssets.delete(k);
    const diskKey = typeof assetOrId === 'object' ? matteCacheKeyForAsset(assetOrId) : (this._matteCache(false)?._diskKeyFor?.(assetOrId) || matteCacheKeyForAsset(assetOrId));
    setCutoutProgress(diskKey, { bakeState: 'idle' });
    this.scheduleBgPreanalyze(50);
  }

  /** Drop canceled-bake flags for assets that no longer have any enabled Cutout clip. */
  pruneCanceledBakes(project) {
    if (!this.canceledBakeAssets.size || !project) return;
    const active = new Set();
    const assets = project.assets || {};
    for (const c of allClipsDeep({ tracks: project.tracks || [] }, { includeDisabled: false })) {
      if (c.type !== 'video' || !clipNeedsPersonMatte(c) || !c.assetId) continue;
      const a = assets[c.assetId];
      if (!a) continue;
      for (const k of this._bakeKeysFor(a)) active.add(k);
    }
    for (const k of Array.from(this.canceledBakeAssets)) {
      if (!active.has(k)) this.canceledBakeAssets.delete(k);
    }
  }

  _matteCache(create = false) {
    const comp = this.host.compositor;
    if (!comp?.caches) return null;
    return create ? comp.caches.get('matte', () => new MatteCache()) : (comp.caches.peek('matte') || null);
  }

  cancelBackground() {
    this.bgGen++;
    clearTimeout(this.bgTimer);
    this.bgTimer = 0;
  }

  wakeProducer() {
    const fn = this._producerWake;
    this._producerWake = null;
    fn?.();
  }

  _waitProducer(ms = 6) {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        if (this._producerWake === done) this._producerWake = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      this._producerWake = done;
    });
  }

  /** Eagerly decode video frame(s) at timeline time `t` into FrameCache so cold open / paused edits never blank. */
  warmFrameAt(t) {
    const h = this.host;
    if (h.disposed || !h.compositor) return;
    const fps = Math.max(1, h.store.fps || 30);
    const layers = this._videoLayersAt(t);
    for (const item of layers) {
      if (clipNeedsPersonMatte(item.clip)) continue;
      const asset = h.previewAsset(item.asset);
      if (h.frames.isFailed(asset)) continue;
      const sec = (item.sourceTime || 0) / US;
      const idx = sourceFrameIdx(asset, sec, fps);
      const jobKey = item.clip?.id || `${asset.id}:${item.trackIndex ?? 0}`;
      h.frameCache.setPlayhead(asset.id, idx);
      if (!h.frameCache.has(asset.id, idx)) {
        this.requestVideoFrame(jobKey, asset, idx, sec);
      }
    }
  }

  /** Latest-wins single-frame WebCodecs decode into FrameCache for urgent paused/scrub targets. */
  requestVideoFrame(jobKey, asset, idx, sec) {
    const h = this.host;
    if (h.disposed || !h.compositor || h.frames.isFailed(asset)) return;
    const assetId = asset.id;
    let job = this.videoJobs.get(jobKey);
    if (!job) {
      job = { inFlight: null, latest: null, active: null };
      this.videoJobs.set(jobKey, job);
    }
    if (job.inFlight && !job.latest && job.active && job.active.assetId === assetId && job.active.idx === idx && job.active.epoch === h._epoch) {
      return;
    }
    this.cancelBackground();
    h.frameCache.setPlayhead(assetId, idx);
    job.latest = { epoch: h._epoch, asset, assetId, idx, sec };
    if (job.inFlight) return;

    job.inFlight = (async () => {
      try {
        while (!h.disposed && !h.playing && job.latest) {
          const cur = job.latest;
          job.latest = null;
          job.active = { assetId: cur.assetId, idx: cur.idx, epoch: cur.epoch };
          if (h.frameCache.has(cur.assetId, cur.idx)) continue;
          this.urgentVideoInFlight++;
          try {
            const snap = await h.frames.decodeExact(
              cur.asset,
              cur.sec,
              () => !h.disposed && !h.playing && job.latest === null,
            );
            if (!snap?.canvas || h.disposed || h.playing || job.latest !== null) {
              releaseCanvas(snap?.canvas);
              continue;
            }
            h.frameCache.set(cur.assetId, cur.idx, { canvas: snap.canvas, sec: cur.sec, ts: snap.ts });
            if (!h.disposed && !h.playing) h.invalidate();
          } finally {
            this.urgentVideoInFlight = Math.max(0, this.urgentVideoInFlight - 1);
          }
        }
      } finally {
        job.active = null;
        job.inFlight = null;
        this._maybeScheduleBgAfterUrgent();
      }
    })();
  }

  /** Eagerly decode & infer cutout frame(s) at timeline time `t` so cold open / paused edits never flash black. */
  warmCutoutAt(t) {
    const h = this.host;
    if (h.disposed || !h.compositor || !h._hasCutout) return;
    const mc = this._matteCache(true);
    if (!mc) return;
    const fps = Math.max(1, h.store.fps || 30);
    const layers = collectCutoutVideoLayers(evaluate(h.store.project, t));
    for (const item of layers) {
      const asset = h.previewAsset(item.asset);
      const sec = (item.sourceTime || 0) / US;
      const idx = sourceFrameIdx(asset, sec, fps);
      const mFps = matteFpsFor(asset, fps);
      const mIdx = matteFrameIdx(asset, sec, fps);
      const totalMatteFrames = asset?.duration
        ? matteFrameCount(asset, asset.duration, mFps)
        : 1;
      void mc.syncDiskFrames?.(asset, totalMatteFrames, mFps);
      mc.setPlayhead?.(asset.id, mIdx);
      const hasFc = h.frameCache.has(asset.id, idx);
      const hasMc = mc.hasAlpha(asset.id, mIdx);
      if (!hasMc && mc.hasDiskFrame?.(asset, mIdx)) {
        void mc.loadFromDisk(asset, mIdx, { assetId: asset.id, sec }).then((hit) => {
          if (hit && !h.disposed && !h.playing) h.invalidate();
        });
      }
      const readyNow = hasFc && (hasMc || mc.hasDiskFrame?.(asset, mIdx));
      if (!readyNow) {
        this.requestCutoutFrame(item, asset, idx, sec, mIdx);
      } else if (h.state !== 'scrubbing' && (item.cutout?.smooth ?? 0) > 0 && mIdx > 0 && !mc.hasAlpha(asset.id, mIdx - 1)) {
        if (mc.hasDiskFrame?.(asset, mIdx - 1)) {
          const prevSec = Math.max(0, (mIdx - 1) / mFps);
          void mc.loadFromDisk(asset, mIdx - 1, { assetId: asset.id, sec: prevSec }).then((hit) => {
            if (hit && !h.disposed && !h.playing) h.invalidate();
          });
        } else {
          this.requestCutoutFrame(item, asset, idx, sec, mIdx);
        }
      }
    }
  }

  /** Latest-wins single-frame decode + neural alpha inference for paused / scrub / cold-open targets. */
  requestCutoutFrame(layer, asset, idx, sec, matteIdx = null) {
    const h = this.host;
    if (h.disposed || !h.compositor) return;
    const mc = this._matteCache(true);
    if (!mc) return;
    const clipId = layer.clip.id;
    const fps = Math.max(1, h.store.fps || 30);
    const mIdx = matteIdx ?? matteFrameIdx(asset, sec, fps);
    let job = this.cutoutJobs.get(clipId);
    if (!job) {
      job = { inFlight: null, latest: null, active: null };
      this.cutoutJobs.set(clipId, job);
    }
    if (job.inFlight && !job.latest && job.active && job.active.assetId === asset.id && job.active.idx === idx && job.active.mIdx === mIdx && job.active.epoch === h._epoch) {
      return;
    }
    this.cancelBackground();
    mc.setPlayhead?.(asset.id, mIdx);
    job.latest = { epoch: h._epoch, seq: ++this.urgentSeq, layer, asset, assetId: asset.id, idx, mIdx, sec };
    if (job.inFlight) return;

    job.inFlight = (async () => {
      try {
        while (!h.disposed && !h.playing && job.latest) {
          const cur = job.latest;
          job.latest = null;
          job.active = { assetId: cur.assetId, idx: cur.idx, mIdx: cur.mIdx, epoch: cur.epoch };
          const curFps = Math.max(1, h.store.fps || 30);
          const mFps = matteFpsFor(cur.asset, curFps);
          const needPrev = h.state !== 'scrubbing'
            && (cur.layer.cutout?.smooth ?? 0) > 0
            && cur.mIdx > 0
            && !mc.hasAlpha(cur.assetId, cur.mIdx - 1);

          const hasCurrentFc = h.frameCache.has(cur.assetId, cur.idx);
          const hasCurrentMc = mc.hasAlpha(cur.assetId, cur.mIdx);
          if (!hasCurrentFc || !hasCurrentMc) {
            this.urgentInFlight++;
            try {
              if (!hasCurrentMc && mc.hasDiskFrame?.(cur.asset, cur.mIdx)) {
                const diskHit = await mc.loadFromDisk(cur.asset, cur.mIdx, { assetId: cur.assetId, sec: cur.sec });
                if (diskHit && !h.disposed && !h.playing) h.invalidate();
              }
              if (h.disposed || h.playing || job.latest !== null) continue;
              let fcHit = h.frameCache.getExact(cur.assetId, cur.idx);
              if (!fcHit?.canvas) {
                const snap = await h.frames.decodeExact(
                  cur.asset,
                  cur.sec,
                  () => !h.disposed && !h.playing && job.latest === null,
                );
                if (!snap?.canvas || h.disposed || h.playing || job.latest !== null) {
                  releaseCanvas(snap?.canvas);
                  continue;
                }
                h.frameCache.set(cur.assetId, cur.idx, { canvas: snap.canvas, sec: cur.sec, ts: snap.ts });
                fcHit = h.frameCache.getExact(cur.assetId, cur.idx);
              }
              if (fcHit?.canvas) {
                if (!mc.hasAlpha(cur.assetId, cur.mIdx) && segmenterState() !== 'ready') {
                  await segmenterReady();
                  if (h.disposed || h.playing || job.latest !== null) continue;
                }
                const fcDims = frameDims(fcHit.canvas);
                const pkt = mc.hasAlpha(cur.assetId, cur.mIdx)
                  ? mc.getAlphaPacket(clipId, cur.assetId, cur.mIdx, cur.layer, { sourceCanvas: fcHit.canvas, sec: fcHit.sec, width: cur.asset.width, height: cur.asset.height })
                  : await mc.inferFromCanvas(cur.layer, {
                      assetId: cur.assetId,
                      sourceCanvas: fcHit.canvas,
                      ownsSourceCanvas: false,
                      sec: cur.sec,
                      frameIdx: cur.mIdx,
                      width: cur.asset.width || fcDims.w,
                      height: cur.asset.height || fcDims.h,
                      priority: 'urgent',
                      seq: cur.seq,
                    });
                if (pkt && !h.disposed && !h.playing) h.invalidate();
              }
            } finally {
              this.urgentInFlight = Math.max(0, this.urgentInFlight - 1);
            }
          }

          // Deterministic paused Steadiness: fetch (mIdx - 1) compact alpha on demand without duplicating pixels.
          if (needPrev && !h.disposed && !h.playing && h.state !== 'scrubbing' && job.latest === null) {
            const prevMIdx = cur.mIdx - 1;
            const prevSec = Math.max(0, prevMIdx / mFps);
            const prevDisk = mc.hasDiskFrame?.(cur.asset, prevMIdx)
              ? await mc.loadFromDisk(cur.asset, prevMIdx, { assetId: cur.assetId, sec: prevSec })
              : null;
            if (prevDisk) {
              if (!h.disposed && !h.playing) h.invalidate();
              continue;
            }
            const prevVIdx = sourceFrameIdx(cur.asset, prevSec, curFps);
            const prevFc = h.frameCache.getExact(cur.assetId, prevVIdx);
            const prevSnap = prevFc?.canvas
              ? { canvas: prevFc.canvas, owned: false }
              : await h.frames.decodeExact(
                  cur.asset,
                  prevSec,
                  () => !h.disposed && !h.playing && job.latest === null,
                ).then((r) => (r?.canvas ? { canvas: r.canvas, owned: true } : null));
            if (prevSnap?.canvas && !h.disposed && !h.playing && job.latest === null) {
              const prevDims = frameDims(prevSnap.canvas);
              try {
                const prevPkt = await mc.inferFromCanvas(cur.layer, {
                  assetId: cur.assetId,
                  sourceCanvas: prevSnap.canvas,
                  ownsSourceCanvas: false,
                  sec: prevSec,
                  frameIdx: prevMIdx,
                  width: cur.asset.width || prevDims.w,
                  height: cur.asset.height || prevDims.h,
                  priority: 'urgent',
                  seq: ++this.urgentSeq,
                });
                if (prevPkt && !h.disposed && !h.playing) h.invalidate();
              } finally {
                if (prevSnap.owned) releaseCanvas(prevSnap.canvas);
              }
            } else if (prevSnap?.owned) {
              releaseCanvas(prevSnap.canvas);
            }
          }
        }
      } finally {
        job.active = null;
        job.inFlight = null;
        this._maybeScheduleBgAfterUrgent();
      }
    })();
  }

  /** Whether all video (and cutout alpha) layers across `frameSpan` frames starting at `t` are cached. */
  allVideoFramesReady(t, frameSpan = 1) {
    const h = this.host;
    const fps = Math.max(1, h.store.fps || 30);
    const end = h._stopAt();
    const mc = this._matteCache(false);
    for (let k = 0; k < frameSpan; k++) {
      const tk = t + Math.round((k * US) / fps);
      if (k > 0 && tk >= end) break;
      const items = this._videoLayersAt(tk);
      for (const item of items) {
        const asset = h.previewAsset(item.asset);
        if (h.frames.isFailed(asset)) continue;
        const sec = (item.sourceTime || 0) / US;
        const idx = sourceFrameIdx(asset, sec, fps);
        if (!h.frameCache.has(asset.id, idx)) return false;
        if (clipNeedsPersonMatte(item.clip)) {
          const mIdx = matteFrameIdx(asset, sec, fps);
          if (!mc?.hasAlpha(asset.id, mIdx)) return false;
        }
      }
    }
    return true;
  }

  /**
   * Unified sequential WebCodecs lookahead producer for general playback and cutout layers.
   * Streams keyed by `(sourceVideoID)` advance continuously across split cuts without re-seeking.
   */
  startVideoProducer(epoch) {
    const h = this.host;
    if (!h.compositor || h.disposed) return;
    // Supersede any previously active producer loop and immediately close its stream pool.
    const token = ++this._producerToken;
    const prevPool = this._activePool;
    this._activePool = null;
    if (prevPool) void prevPool.closeAll();
    this._videoLayersMemo.clear();
    const pool = createStreamPool(h.frames);
    this._activePool = pool;
    const failedCutoutUntil = new Map(); // `${assetId}|${mIdx}` -> retry-after epoch ms
    const diskPrefetchInFlight = new Set(); // `${assetId}|${mIdx}`
    const bufferingStartedAt = h.state === 'buffering' ? Date.now() : 0;
    const MAX_BUFFERING_WAIT_MS = 2500;
    const CUTOUT_RETRY_MS = 250;
    let bufferTimeoutWarned = false;
    const isAlive = () => !h.disposed && h._epoch === epoch && h.playing && this._producerToken === token;
    const maybeExitBuffering = () => {
      if (h.state !== 'buffering') return false;
      const leadReady = this.allVideoFramesReady(h.store.time, BUFFER_LEAD_FRAMES);
      const segFailed = segmenterState() === 'failed';
      const elapsedMs = bufferingStartedAt > 0 ? Date.now() - bufferingStartedAt : 0;
      const bufferTimedOut = bufferingStartedAt > 0 && elapsedMs >= MAX_BUFFERING_WAIT_MS;
      if (!leadReady && !segFailed && !bufferTimedOut) return false;
      if (bufferTimedOut && !leadReady && !bufferTimeoutWarned) {
        bufferTimeoutWarned = true;
        console.warn(`[PlaybackScheduler] Buffering stalled after ${elapsedMs}ms; starting playback without a full lead buffer.`);
      } else if (segFailed && !leadReady && !bufferTimeoutWarned) {
        bufferTimeoutWarned = true;
        console.warn('[PlaybackScheduler] Segmenter failed during buffering; starting playback without waiting for cutout mattes.');
      }
      h._enterPlaying(epoch);
      return true;
    };

    const kickDiskPrefetch = (activeMc, asset, mIdx, sec) => {
      if (!activeMc?.loadFromDisk) return;
      const key = `${asset.id}|${mIdx}`;
      if (diskPrefetchInFlight.has(key) || diskPrefetchInFlight.size >= MAX_CONCURRENT_DISK_PREFETCH) return;
      diskPrefetchInFlight.add(key);
      void activeMc.loadFromDisk(asset, mIdx, { assetId: asset.id, sec })
        .then((hit) => {
          if (hit && isAlive()) {
            this.wakeProducer();
            if (h.state === 'playing') h.invalidate?.();
          }
        })
        .finally(() => {
          diskPrefetchInFlight.delete(key);
        });
    };

    (async () => {
      try {
        while (isAlive()) {
          const fps = Math.max(1, h.store.fps || 30);
          const end = h._stopAt();
          const shouldLoop = (h._loopOverride ?? h.loop) && end - h._startAt() > 50_000;
          const baseT = h.state === 'buffering' ? h.store.time : Math.max(h.store.time, h.time);
          const mc = h._hasCutout ? this._matteCache(true) : null;
          const nowMs = Date.now();
          if (failedCutoutUntil.size > 64) {
            for (const [k, until] of failedCutoutUntil) {
              if (until <= nowMs) failedCutoutUntil.delete(k);
            }
          }

          let picked = null;
          // Disk-first prefetch across wall-time scaled lookahead so baked mattes land in RAM
          // with 0 ONNX calls and ~0.0 ms I/O on the render tick.
          const ahead = prefetchAheadFrames(fps);
          let prevTk = baseT;
          for (let k = 0; k <= ahead; k++) {
            let tk = baseT + Math.round((k * US) / fps);
            if (tk >= end) {
              if (!shouldLoop) {
                if (prevTk < end - 1 && end > 0) tk = end - 1;
                else break;
              } else {
                tk = h._startAt() + (tk - end);
              }
            }
            prevTk = tk;
            const items = this._videoLayersAt(tk);
            for (const item of items) {
              const asset = h.previewAsset(item.asset);
              if (h.frames.isFailed(asset)) continue;
              const sec = (item.sourceTime || 0) / US;
              const idx = sourceFrameIdx(asset, sec, fps);
              const needsCut = clipNeedsPersonMatte(item.clip);
              const mFps = needsCut ? matteFpsFor(asset, fps) : fps;
              const mIdx = needsCut ? matteFrameIdx(asset, sec, fps) : idx;
              if (needsCut && mc) {
                if (!mc.hasSyncedDisk?.(asset) && mc.syncDiskFrames) {
                  const totalMatte = asset?.duration ? matteFrameCount(asset, asset.duration, mFps) : 0;
                  await mc.syncDiskFrames(asset, totalMatte, mFps);
                  if (!isAlive()) break;
                }
                if (!mc.hasAlpha(asset.id, mIdx) && mc.hasDiskFrame?.(asset, mIdx)) {
                  kickDiskPrefetch(mc, asset, mIdx, sec);
                }
              }
              const hasFc = h.frameCache.has(asset.id, idx);
              const failKey = `${asset.id}|${mIdx}`;
              const cutBackedOff = needsCut && (failedCutoutUntil.get(failKey) || 0) > nowMs;
              const onDisk = needsCut && Boolean(mc?.hasDiskFrame?.(asset, mIdx));
              const hasMc = !needsCut || cutBackedOff || Boolean(mc?.hasAlpha(asset.id, mIdx));
              if (!picked && (!hasFc || (needsCut && !hasMc && !onDisk))) {
                picked = {
                  layer: item,
                  asset,
                  assetId: asset.id,
                  idx,
                  mIdx,
                  sec,
                  tk,
                  needsCut: needsCut && !cutBackedOff && !onDisk,
                  hasFc,
                };
              }
            }
            if (!isAlive()) break;
            if (tk === end - 1 && !shouldLoop) break;
          }

          if (!isAlive()) break;

          if (!picked) {
            maybeExitBuffering();
            await this._waitProducer(6);
            continue;
          }

          let progressed = false;
          let fcEntry = picked.hasFc ? h.frameCache.getExact(picked.assetId, picked.idx) : null;
          if (!fcEntry?.canvas) {
            const snap = await pool.acquire(
              picked.asset,
              picked.sec,
              isAlive,
              { canStream: !picked.layer.held && !picked.layer.clip.freeze },
            );
            if (!isAlive()) {
              releaseCanvas(snap?.canvas);
              break;
            }
            if (!snap?.canvas) {
              if (maybeExitBuffering()) {
                await this._waitProducer(0);
                continue;
              }
              await this._waitProducer(16);
              continue;
            }
            h.frameCache.set(picked.assetId, picked.idx, { canvas: snap.canvas, sec: picked.sec, ts: snap.ts });
            fcEntry = h.frameCache.getExact(picked.assetId, picked.idx);
            progressed = true;
          }

          // Throttled live preview for unbaked frames: single in-flight, skip stale frames cleanly (> 0.25s).
          const advanceSec = h.state === 'buffering' ? 0 : (Math.max(h.store.time, h.time) - baseT) / US;
          if (picked.needsCut && fcEntry?.canvas && advanceSec <= LIVE_STALE_ADVANCE_SEC) {
            const activeMc = mc || this._matteCache(true);
            if (activeMc) {
              if (!activeMc.hasAlpha(picked.assetId, picked.mIdx) && activeMc.hasDiskFrame?.(picked.asset, picked.mIdx)) {
                kickDiskPrefetch(activeMc, picked.asset, picked.mIdx, picked.sec);
              } else {
                if (segmenterState() !== 'ready' && segmenterState() !== 'failed') {
                  await segmenterReady();
                  if (!isAlive()) break;
                  fcEntry = h.frameCache.getExact(picked.assetId, picked.idx);
                }
                if (this.urgentInFlight < 1 && fcEntry?.canvas && !activeMc.hasAlpha(picked.assetId, picked.mIdx) && !activeMc.hasDiskFrame?.(picked.asset, picked.mIdx)) {
                  this.urgentInFlight++;
                  let pkt = null;
                  try {
                    const pDims = frameDims(fcEntry.canvas);
                    pkt = await activeMc.inferFromCanvas(picked.layer, {
                      assetId: picked.assetId,
                      sourceCanvas: fcEntry.canvas,
                      ownsSourceCanvas: false,
                      sec: picked.sec,
                      frameIdx: picked.mIdx,
                      width: picked.asset.width || pDims.w,
                      height: picked.asset.height || pDims.h,
                      priority: 'urgent',
                      seq: ++this.urgentSeq,
                    });
                  } finally {
                    this.urgentInFlight = Math.max(0, this.urgentInFlight - 1);
                  }
                  if (pkt) {
                    failedCutoutUntil.delete(`${picked.assetId}|${picked.mIdx}`);
                    progressed = true;
                  } else {
                    failedCutoutUntil.set(`${picked.assetId}|${picked.mIdx}`, Date.now() + CUTOUT_RETRY_MS);
                  }
                }
              }
            }
          }

          if (!isAlive()) break;
          if (maybeExitBuffering()) progressed = true;
          if (!progressed) {
            await this._waitProducer(16);
          } else {
            await this._waitProducer(0);
          }
        }
      } catch (err) {
        console.error('[PlaybackScheduler] startVideoProducer failed:', err);
      } finally {
        if (this._activePool === pool) this._activePool = null;
        await pool.closeAll();
      }
    })();
  }

  /**
   * Schedule cooperative idle lookahead + full-clip Cutout disk baking once paused.
   * Resumes automatically after a short debounce so live playback/scrub never lose GPU time.
   */
  scheduleBgPreanalyze(delayMs = BG_RESUME_DEBOUNCE_MS) {
    const h = this.host;
    if (h.disposed || h.playing || h.state === 'scrubbing' || !h.compositor) return;
    this.cancelBackground();
    const gen = this.bgGen;
    this.bgTimer = setTimeout(() => {
      this.bgTimer = 0;
      if (this.bgGen === gen) void this.runBgPreanalyze(gen);
    }, delayMs);
  }

  /** Ensure background cutout baking is running without aborting an already-active bake. */
  ensureBgPreanalyze(delayMs = 0) {
    const h = this.host;
    if (h.disposed || h.playing || h.state === 'scrubbing' || !h.compositor) return;
    if (this._activeBakeKey) return;
    this.scheduleBgPreanalyze(delayMs);
  }

  _maybeScheduleBgAfterUrgent() {
    const h = this.host;
    if (h.disposed || h.playing || h.state === 'scrubbing' || !h.compositor) return;
    if (this.urgentInFlight > 0 || this.urgentVideoInFlight > 0) return;
    for (const j of this.cutoutJobs.values()) if (j.inFlight) return;
    for (const j of this.videoJobs.values()) if (j.inFlight) return;
    this.scheduleBgPreanalyze();
  }

  async runBgPreanalyze(gen) {
    const h = this.host;
    const hasCutout = segmenterState() === 'ready' && h._hasCutout;
    if (h.disposed || this.bgGen !== gen || h.playing || h.state === 'scrubbing') return;
    if (this.urgentInFlight > 0 || this.urgentVideoInFlight > 0) {
      this.scheduleBgPreanalyze();
      return;
    }
    if (!h.compositor) return;
    const mc = hasCutout ? this._matteCache(true) : null;
    const dur = h.store.duration;
    if (dur <= 0 && !hasCutout) return;
    const fps = Math.max(1, h.store.fps || 30);
    const stepUs = Math.round(US / fps);
    const anchorT = dur > 0 ? Math.max(0, Math.min(dur - 1, frameStartAt(h.store.time, fps))) : 0;
    const totalTimelineFrames = dur > 0 ? Math.max(1, Math.ceil(dur / stepUs)) : 0;
    const maxFcWaveRadius = Math.min(totalTimelineFrames, 120);
    const pool = createStreamPool(h.frames);

    const shouldStop = () => (
      h.disposed
      || this.bgGen !== gen
      || h.playing
      || h.state === 'scrubbing'
      || this.urgentInFlight > 0
      || this.urgentVideoInFlight > 0
    );

    // Phase 1: compact expanding-wave FrameCache warmup near the playhead (strictly RAM-bounded).
    const warmFrameRange = async (fromT, toT) => {
      for (let tk = fromT; tk < toT; tk += stepUs) {
        if (shouldStop()) return false;
        if (h.frameCache.frameBytes >= h.frameCache.maxBytes * 0.72) return false;
        const items = this._videoLayersAt(tk);
        for (const item of items) {
          if (shouldStop()) return false;
          if (h.frameCache.frameBytes >= h.frameCache.maxBytes * 0.72) return false;
          const asset = h.previewAsset(item.asset);
          if (h.frames.isFailed(asset)) continue;
          const sec = (item.sourceTime || 0) / US;
          const idx = sourceFrameIdx(asset, sec, fps);
          if (h.frameCache.has(asset.id, idx)) continue;
          const snap = await pool.acquire(
            asset,
            sec,
            () => !shouldStop(),
            { canStream: !item.held && !item.clip.freeze },
          );
          if (shouldStop()) {
            releaseCanvas(snap?.canvas);
            return false;
          }
          if (!snap?.canvas) continue;
          h.frameCache.set(asset.id, idx, { canvas: snap.canvas, sec, ts: snap.ts });
          await new Promise((r) => setTimeout(r, 1));
        }
      }
      return true;
    };

    // Phase 2: full-clip canonical matteFps Cutout bake directly to disk.
    // No 120-frame cap and no 85% RAM stop: MatteCache evicts old frames from RAM automatically
    // while every finished frame flushes to disk with queue backpressure.
    const bakeCutoutClips = async () => {
      if (!hasCutout || !mc) return;
      const assets = h.store.project?.assets || {};
      const clips = allClipsDeep({ tracks: h.store.project?.tracks || [] }, { includeDisabled: false })
        .filter((c) => c.type === 'video' && clipNeedsPersonMatte(c) && c.assetId && assets[c.assetId]);
      if (!clips.length) return;

      // Sync existing disk frames for every unique cutout asset before baking so already-baked
      // frames are skipped with 0 decode and 0 ONNX calls.
      const syncedKeys = new Set();
      for (const clip of clips) {
        if (shouldStop()) return;
        const asset = h.previewAsset(assets[clip.assetId]);
        if (h.frames.isFailed(asset)) continue;
        const mFps = matteFpsFor(asset, fps);
        const diskKey = matteCacheKeyForAsset(asset);
        if (!syncedKeys.has(diskKey)) {
          syncedKeys.add(diskKey);
          const totalMatte = asset?.duration ? matteFrameCount(asset, asset.duration, mFps) : 0;
          await mc.syncDiskFrames?.(asset, totalMatte, mFps);
        }
      }
      if (shouldStop()) return;

      // Order clips so the one under the playhead bakes first (playhead forward -> wrap around).
      const atPlayhead = [];
      const rest = [];
      for (const clip of clips) {
        const end = clip.start + clip.duration;
        if (anchorT >= clip.start && anchorT < end) atPlayhead.push(clip);
        else rest.push(clip);
      }
      const ordered = [...atPlayhead, ...rest];

      const yieldEventLoop = (() => {
        if (typeof MessageChannel === 'function') {
          return () => new Promise((r) => {
            const ch = new MessageChannel();
            ch.port1.onmessage = () => {
              ch.port1.close();
              ch.port2.close();
              r();
            };
            ch.port2.postMessage(null);
          });
        }
        return () => new Promise((r) => setTimeout(r, 0));
      })();

      const bakeSpan = async (clip, asset, layer, mFps, diskKey, fromIdx, toIdx) => {
        for (let mIdx = fromIdx; mIdx <= toIdx; mIdx++) {
          if (shouldStop()) {
            if (!this.isBakeCanceled(asset)) setCutoutProgress(diskKey, { bakeState: 'paused', fps: mFps });
            return false;
          }
          if (this.isBakeCanceled(asset)) {
            setCutoutProgress(diskKey, { bakeState: 'canceled', fps: mFps });
            return true;
          }
          if (mc.isFrameCached ? mc.isFrameCached(asset, mIdx) : mc.hasAlpha(asset.id, mIdx)) continue;

          this._activeBakeKey = diskKey;
          setCutoutProgress(diskKey, { bakeState: 'baking', fps: mFps });
          await mc.waitForDiskQueue?.(32);
          if (shouldStop()) {
            if (!this.isBakeCanceled(asset)) setCutoutProgress(diskKey, { bakeState: 'paused', fps: mFps });
            return false;
          }
          if (this.isBakeCanceled(asset)) {
            setCutoutProgress(diskKey, { bakeState: 'canceled', fps: mFps });
            return true;
          }

          const sec = mIdx / mFps;
          const vIdx = sourceFrameIdx(asset, sec, fps);
          let snap = null;
          let ownedSnap = true;
          const fcHit = h.frameCache.getExact(asset.id, vIdx);
          if (fcHit?.canvas) {
            snap = { canvas: fcHit.canvas, ts: fcHit.ts };
            ownedSnap = false;
          } else {
            snap = await pool.acquire(
              asset,
              sec,
              () => !shouldStop() && !this.isBakeCanceled(asset),
              { canStream: !clip.freeze },
            );
            if (shouldStop()) {
              releaseCanvas(snap?.canvas);
              if (!this.isBakeCanceled(asset)) setCutoutProgress(diskKey, { bakeState: 'paused', fps: mFps });
              return false;
            }
            if (this.isBakeCanceled(asset)) {
              releaseCanvas(snap?.canvas);
              setCutoutProgress(diskKey, { bakeState: 'canceled', fps: mFps });
              return true;
            }
            if (!snap?.canvas) continue;
          }

          const bakeDims = frameDims(snap.canvas);
          try {
            await mc.inferFromCanvas(layer, {
              assetId: asset.id,
              sourceCanvas: snap.canvas,
              ownsSourceCanvas: false,
              sec,
              frameIdx: mIdx,
              width: asset.width || bakeDims.w,
              height: asset.height || bakeDims.h,
              priority: 'background',
            });
          } finally {
            if (ownedSnap) releaseCanvas(snap.canvas);
          }
          await yieldEventLoop();
        }
        return true;
      };

      for (const clip of ordered) {
        if (shouldStop()) return;
        const rawAsset = assets[clip.assetId];
        if (!rawAsset) continue;
        const asset = h.previewAsset(rawAsset);
        if (h.frames.isFailed(asset)) continue;
        const diskKey = matteCacheKeyForAsset(asset);
        if (this.isBakeCanceled(asset)) {
          setCutoutProgress(diskKey, { bakeState: 'canceled' });
          continue;
        }
        const range = clipMatteFrameRange(clip, asset, fps);
        if (!range || range.total <= 0) continue;
        const mFps = range.fps;
        const layer = { kind: 'media', clip, asset, cutout: clip.cutout };
        const isPlayheadClip = anchorT >= clip.start && anchorT < clip.start + clip.duration;
        const splitIdx = isPlayheadClip
          ? Math.max(range.startIdx, Math.min(range.endIdx, matteFrameIdx(asset, sourceTimeAt(clip, anchorT) / US, fps)))
          : range.startIdx;

        // 1) Playhead forward to clip end.
        if (!(await bakeSpan(clip, asset, layer, mFps, diskKey, splitIdx, range.endIdx))) return;
        // 2) Wrap around from clip start to playhead - 1.
        if (splitIdx > range.startIdx) {
          if (!(await bakeSpan(clip, asset, layer, mFps, diskKey, range.startIdx, splitIdx - 1))) return;
        }
        this._activeBakeKey = null;
        if (!this.isBakeCanceled(asset)) {
          const totalAssetMatte = asset?.duration ? matteFrameCount(asset, asset.duration, mFps) : range.total;
          const cachedSet = mc.getCachedFrameSet?.(asset);
          if (cachedSet && cachedSet.size >= totalAssetMatte) {
            setCutoutProgress(diskKey, { done: cachedSet.size, total: totalAssetMatte, status: 'ready', bakeState: 'ready', fps: mFps, cachedFrames: cachedSet });
          } else {
            setCutoutProgress(diskKey, { bakeState: 'idle', fps: mFps });
          }
        }
      }
    };

    try {
      if (maxFcWaveRadius > 0 && h.frameCache.frameBytes < h.frameCache.maxBytes * 0.72) {
        const bands = [15, 45, maxFcWaveRadius];
        let prevR = 0;
        for (const band of bands) {
          const r = Math.min(band, maxFcWaveRadius);
          if (r <= prevR) continue;
          const fwdStart = Math.min(dur, anchorT + prevR * stepUs);
          const fwdEnd = Math.min(dur, anchorT + r * stepUs);
          if (fwdEnd > fwdStart && !(await warmFrameRange(fwdStart, fwdEnd))) break;

          if (anchorT > prevR * stepUs) {
            const bwdEnd = Math.max(0, anchorT - prevR * stepUs);
            const bwdStart = Math.max(0, anchorT - r * stepUs);
            if (bwdEnd > bwdStart && !(await warmFrameRange(bwdStart, bwdEnd))) break;
          }
          prevR = r;
        }
      }
      if (!shouldStop() && hasCutout) {
        await bakeCutoutClips();
      }
    } finally {
      this._activeBakeKey = null;
      await pool.closeAll();
    }
  }

  dispose() {
    this._producerToken++;
    const pool = this._activePool;
    this._activePool = null;
    if (pool) void pool.closeAll();
    this._videoLayersMemo.clear();
    this.canceledBakeAssets.clear();
    this._activeBakeKey = null;
    this.cancelBackground();
    this.wakeProducer();
  }
}
