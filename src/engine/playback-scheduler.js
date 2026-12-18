/**
 * Unified WebCodecs frame & neural cutout matte scheduler.
 * Manages sequential stream pooling, urgent latest-wins decode/inference jobs,
 * playback lead lookahead producer, and cooperative idle expanding-wave warmup.
 */
import { US, FRAME_SLACK, frameStartAt } from '../lib/time.js';
import { evaluate } from './scene.js';
import { MatteCache, clipNeedsPersonMatte } from './cutout.js';
import { segmenterState, ready as segmenterReady } from '../media/segmenter.js';
import { releaseCanvasSurface } from './playhead-cache.js';

export const PREFETCH_AHEAD_FRAMES = 10;
export const BUFFER_LEAD_FRAMES = 3;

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

const releaseCanvas = releaseCanvasSurface;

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
    this._producerWake = null;
    this._producerToken = 0;
    this._activePool = null;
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
    const layers = collectVideoLayers(evaluate(h.store.project, t));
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
      const totalFrames = asset?.duration && (asset?.fps || fps)
        ? Math.max(1, Math.round((asset.duration / US) * (asset.fps || fps)))
        : 1;
      void mc.syncDiskFrames?.(asset, totalFrames);
      mc.setPlayhead?.(asset.id, idx);
      const readyNow = h.frameCache.has(asset.id, idx) && mc.hasAlpha(asset.id, idx);
      if (!readyNow) {
        this.requestCutoutFrame(item, asset, idx, sec);
      } else if (h.state !== 'scrubbing' && (item.cutout?.smooth ?? 0) > 0 && idx > 0 && !mc.hasAlpha(asset.id, idx - 1)) {
        this.requestCutoutFrame(item, asset, idx, sec);
      }
    }
  }

  /** Latest-wins single-frame decode + neural alpha inference for paused / scrub / cold-open targets. */
  requestCutoutFrame(layer, asset, idx, sec) {
    const h = this.host;
    if (h.disposed || !h.compositor) return;
    const mc = this._matteCache(true);
    if (!mc) return;
    const clipId = layer.clip.id;
    let job = this.cutoutJobs.get(clipId);
    if (!job) {
      job = { inFlight: null, latest: null, active: null };
      this.cutoutJobs.set(clipId, job);
    }
    if (job.inFlight && !job.latest && job.active && job.active.assetId === asset.id && job.active.idx === idx && job.active.epoch === h._epoch) {
      return;
    }
    this.cancelBackground();
    mc.setPlayhead?.(asset.id, idx);
    job.latest = { epoch: h._epoch, seq: ++this.urgentSeq, layer, asset, assetId: asset.id, idx, sec };
    if (job.inFlight) return;

    job.inFlight = (async () => {
      try {
        while (!h.disposed && !h.playing && job.latest) {
          const cur = job.latest;
          job.latest = null;
          job.active = { assetId: cur.assetId, idx: cur.idx, epoch: cur.epoch };
          const fps = Math.max(1, h.store.fps || 30);
          const needPrev = h.state !== 'scrubbing'
            && (cur.layer.cutout?.smooth ?? 0) > 0
            && cur.idx > 0
            && !mc.hasAlpha(cur.assetId, cur.idx - 1);

          const hasCurrent = h.frameCache.has(cur.assetId, cur.idx) && mc.hasAlpha(cur.assetId, cur.idx);
          if (!hasCurrent) {
            this.urgentInFlight++;
            try {
              if (segmenterState() !== 'ready') await segmenterReady();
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
                      priority: 'urgent',
                      seq: cur.seq,
                    });
                if (pkt && !h.disposed && !h.playing) h.invalidate();
              }
            } finally {
              this.urgentInFlight = Math.max(0, this.urgentInFlight - 1);
            }
          }

          // Deterministic paused Steadiness: fetch (frameIdx - 1) compact alpha on demand without duplicating pixels.
          if (needPrev && !h.disposed && !h.playing && h.state !== 'scrubbing' && job.latest === null) {
            const prevIdx = cur.idx - 1;
            const prevSec = Math.max(0, prevIdx / fps);
            const prevFc = h.frameCache.getExact(cur.assetId, prevIdx);
            const prevSnap = prevFc?.canvas
              ? { canvas: prevFc.canvas, owned: false }
              : await h.frames.decodeExact(
                  cur.asset,
                  prevSec,
                  () => !h.disposed && !h.playing && job.latest === null,
                ).then((r) => (r?.canvas ? { canvas: r.canvas, owned: true } : null));
            if (prevSnap?.canvas && !h.disposed && !h.playing && job.latest === null) {
              const prevPkt = await mc.inferFromCanvas(cur.layer, {
                assetId: cur.assetId,
                sourceCanvas: prevSnap.canvas,
                ownsSourceCanvas: prevSnap.owned,
                sec: prevSec,
                frameIdx: prevIdx,
                width: cur.asset.width || prevSnap.canvas.width,
                height: cur.asset.height || prevSnap.canvas.height,
                priority: 'urgent',
                seq: ++this.urgentSeq,
              });
              if (prevPkt && !h.disposed && !h.playing) h.invalidate();
            } else if (prevSnap?.owned) {
              releaseCanvas(prevSnap.canvas);
            }
          }
        }
      } finally {
        job.active = null;
        job.inFlight = null;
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
      const items = collectVideoLayers(evaluate(h.store.project, tk));
      for (const item of items) {
        const asset = h.previewAsset(item.asset);
        if (h.frames.isFailed(asset)) continue;
        const idx = sourceFrameIdx(asset, (item.sourceTime || 0) / US, fps);
        if (!h.frameCache.has(asset.id, idx)) return false;
        if (clipNeedsPersonMatte(item.clip) && !mc?.hasAlpha(asset.id, idx)) return false;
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
    const pool = createStreamPool(h.frames);
    this._activePool = pool;
    const failedCutoutUntil = new Map(); // `${assetId}|${idx}` -> retry-after epoch ms
    const bufferingStartedAt = h.state === 'buffering' ? Date.now() : 0;
    const MAX_BUFFERING_WAIT_MS = 2500;
    const CUTOUT_RETRY_MS = 250;
    const isAlive = () => !h.disposed && h._epoch === epoch && h.playing && this._producerToken === token;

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
          // Never gate playback on MatteCache < 92%: MatteCache manages its own LRU eviction with low-watermark headroom.
          let prevTk = baseT;
          for (let k = 0; k <= PREFETCH_AHEAD_FRAMES; k++) {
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
            const items = collectVideoLayers(evaluate(h.store.project, tk));
            for (const item of items) {
              const asset = h.previewAsset(item.asset);
              if (h.frames.isFailed(asset)) continue;
              const sec = (item.sourceTime || 0) / US;
              const idx = sourceFrameIdx(asset, sec, fps);
              const needsCut = clipNeedsPersonMatte(item.clip);
              const hasFc = h.frameCache.has(asset.id, idx);
              const failKey = `${asset.id}|${idx}`;
              const cutBackedOff = needsCut && (failedCutoutUntil.get(failKey) || 0) > nowMs;
              const hasMc = !needsCut || cutBackedOff || Boolean(mc?.hasAlpha(asset.id, idx));
              if (!hasFc || (needsCut && !hasMc)) {
                picked = { layer: item, asset, assetId: asset.id, idx, sec, tk, needsCut: needsCut && !cutBackedOff, hasFc };
                break;
              }
            }
            if (picked) break;
            if (tk === end - 1 && !shouldLoop) break;
          }

          if (!isAlive()) break;

          if (!picked) {
            if (h.state === 'buffering') h._enterPlaying(epoch);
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
              await this._waitProducer(16);
              continue;
            }
            h.frameCache.set(picked.assetId, picked.idx, { canvas: snap.canvas, sec: picked.sec, ts: snap.ts });
            fcEntry = h.frameCache.getExact(picked.assetId, picked.idx);
            progressed = true;
          }

          // If playback has already moved far ahead (> 0.35s) while decoding, skip slow cutout inference on the stale frame
          // so the producer catches up cleanly to current baseT instead of stalling or thrashing (loop-wrap safe).
          const advanceSec = h.state === 'buffering' ? 0 : (Math.max(h.store.time, h.time) - baseT) / US;
          if (picked.needsCut && fcEntry?.canvas && advanceSec <= 0.35) {
            const activeMc = mc || this._matteCache(true);
            if (activeMc) {
              if (segmenterState() !== 'ready' && segmenterState() !== 'failed') {
                await segmenterReady();
                if (!isAlive()) break;
                fcEntry = h.frameCache.getExact(picked.assetId, picked.idx);
              }
              if (this.urgentInFlight < 2 && fcEntry?.canvas && !activeMc.hasAlpha(picked.assetId, picked.idx)) {
                this.urgentInFlight++;
                let pkt = null;
                try {
                  pkt = await activeMc.inferFromCanvas(picked.layer, {
                    assetId: picked.assetId,
                    sourceCanvas: fcEntry.canvas,
                    ownsSourceCanvas: false,
                    sec: picked.sec,
                    frameIdx: picked.idx,
                    width: picked.asset.width || fcEntry.canvas.width,
                    height: picked.asset.height || fcEntry.canvas.height,
                    priority: 'urgent',
                    seq: ++this.urgentSeq,
                  });
                } finally {
                  this.urgentInFlight = Math.max(0, this.urgentInFlight - 1);
                }
                if (pkt) {
                  failedCutoutUntil.delete(`${picked.assetId}|${picked.idx}`);
                  progressed = true;
                } else {
                  failedCutoutUntil.set(`${picked.assetId}|${picked.idx}`, Date.now() + CUTOUT_RETRY_MS);
                }
              }
            }
          }

          if (!isAlive()) break;
          if (h.state === 'buffering') {
            const leadReady = this.allVideoFramesReady(h.store.time, BUFFER_LEAD_FRAMES);
            const bufferTimedOut = bufferingStartedAt > 0 && (Date.now() - bufferingStartedAt) >= MAX_BUFFERING_WAIT_MS;
            if (leadReady || segmenterState() === 'failed' || bufferTimedOut) {
              h._enterPlaying(epoch);
              progressed = true;
            }
          }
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
   * Schedule cooperative bidirectional expanding-wave lookahead around the playhead
   * when idle/paused so scrubbing hits warm FrameCache / MatteCache entries instantly.
   */
  scheduleBgPreanalyze(delayMs = 120) {
    const h = this.host;
    if (h.disposed || h.playing || h.state === 'scrubbing' || !h.compositor) return;
    this.cancelBackground();
    const gen = this.bgGen;
    this.bgTimer = setTimeout(() => {
      this.bgTimer = 0;
      if (this.bgGen === gen) void this.runBgPreanalyze(gen);
    }, delayMs);
  }

  async runBgPreanalyze(gen) {
    const h = this.host;
    const hasCutout = segmenterState() === 'ready' && h._hasCutout;
    if (h.disposed || this.bgGen !== gen || h.playing || h.state === 'scrubbing' || this.urgentInFlight > 0 || this.urgentVideoInFlight > 0) return;
    if (!h.compositor) return;
    const mc = hasCutout ? this._matteCache(true) : null;
    const dur = h.store.duration;
    if (dur <= 0) return;
    const fps = Math.max(1, h.store.fps || 30);
    const stepUs = Math.round(US / fps);
    const anchorT = Math.max(0, Math.min(dur - 1, frameStartAt(h.store.time, fps)));
    const totalFrames = Math.max(1, Math.ceil(dur / stepUs));
    const maxWaveRadius = Math.min(totalFrames, 120);
    const pool = createStreamPool(h.frames);

    const shouldStop = () => (
      h.disposed
      || this.bgGen !== gen
      || h.playing
      || h.state === 'scrubbing'
      || this.urgentInFlight > 0
      || this.urgentVideoInFlight > 0
    );

    const processRange = async (fromT, toT) => {
      for (let tk = fromT; tk < toT; tk += stepUs) {
        if (shouldStop()) return false;
        const fcFull = h.frameCache.frameBytes >= h.frameCache.maxBytes * 0.72;
        const mcFull = !mc || mc.alphaBytes >= mc.maxAlphaBytes * 0.85;
        if (fcFull && mcFull) return false;

        const items = collectVideoLayers(evaluate(h.store.project, tk));
        for (const item of items) {
          if (shouldStop()) return false;
          const asset = h.previewAsset(item.asset);
          if (h.frames.isFailed(asset)) continue;
          const sec = (item.sourceTime || 0) / US;
          const idx = sourceFrameIdx(asset, sec, fps);
          const needsCut = hasCutout && clipNeedsPersonMatte(item.clip) && !mc.hasAlpha(asset.id, idx) && !mcFull;
          const needsFc = !h.frameCache.has(asset.id, idx) && !fcFull;
          if (!needsFc && !needsCut) continue;

          let snap = null;
          let ownedSnap = true;
          if (!needsFc && needsCut) {
            const fcHit = h.frameCache.getExact(asset.id, idx);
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
              releaseCanvas(snap?.canvas);
              return false;
            }
            if (!snap?.canvas) continue;
            if (needsFc) {
              h.frameCache.set(asset.id, idx, { canvas: snap.canvas, sec, ts: snap.ts });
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
              priority: 'background',
            });
          } else if (ownedSnap) {
            releaseCanvas(snap?.canvas);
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

  dispose() {
    this._producerToken++;
    const pool = this._activePool;
    this._activePool = null;
    if (pool) void pool.closeAll();
    this.cancelBackground();
    this.wakeProducer();
  }
}
