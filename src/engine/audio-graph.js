/**
 * Live preview routing for clip sound effects. Each media element's sound
 * normally goes source -> gain -> master (engine/media-pool.js). When the
 * clip it plays has effects, an AudioWorkletNode running the clip's
 * ClipChain (engine/fx-worklet.js) is put between source and gain, so the
 * preview runs the same DSP as the export. Elements without effects stay
 * on the direct path, so many plain clips cost nothing extra.
 */
import workletUrl from './fx-worklet.js?worker&url';
import { chainSettings } from '../model/audio.js';
import { getMemoryCachedDenoised, loadCachedDenoised } from '../media/dpdfnet.js';

export const FX_PROCESSOR = 'vs-clip-fx';
export const WET_BUFFER_MAX_ENTRIES = 8;
export const WET_BUFFER_MAX_BYTES = 192 * 1024 * 1024; // 192 MB
export const WET_BUILD_CHUNK_FRAMES = 65536;

/** Fast structural equality for small FX settings objects (avoids JSON.stringify per frame). */
function settingsEqual(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i++) {
    const k = ka[i];
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (!settingsEqual(a[k], b[k])) return false;
  }
  return true;
}

function estimateBufferBytes(buf) {
  if (!buf) return 0;
  return (buf.length || 0) * (buf.numberOfChannels || 1) * 4;
}

function copyChunkToBuffer(buf, pcm, nch, offset, count, scratch) {
  if (nch === 1) {
    const sub = offset === 0 && count === pcm.length ? pcm : pcm.subarray(offset, offset + count);
    buf.copyToChannel(sub, 0, offset);
    return;
  }
  const view = count === scratch.length ? scratch : scratch.subarray(0, count);
  const base = offset * nch;
  for (let c = 0; c < nch; c++) {
    for (let i = 0, j = base + c; i < count; i++, j += nch) {
      view[i] = pcm[j];
    }
    buf.copyToChannel(view, c, offset);
  }
}

export class AudioGraph {
  constructor(pool, {
    onReady,
    maxWetBuffers = WET_BUFFER_MAX_ENTRIES,
    maxWetBytes = WET_BUFFER_MAX_BYTES,
    chunkFrames = WET_BUILD_CHUNK_FRAMES,
  } = {}) {
    this.pool = pool;
    this.onReady = onReady;
    this.maxWetBuffers = maxWetBuffers;
    this.maxWetBytes = maxWetBytes;
    this.chunkFrames = Math.max(1, chunkFrames | 0);
    this.loading = null;
    this.loaded = false;
    this.failed = false;
    this.wetBuffers = new Map(); // cacheKey -> { buf, bytes }
    this._wetBytes = 0;
    this.loadingKeys = new Set();
    this.buildingKeys = new Set();
    this._settingsKeyCache = new WeakMap();
    this._disposed = false;
  }

  /** Load the worklet module once the audio context exists. */
  prepare() {
    const ctx = this.pool.audioCtx;
    if (!ctx || this.loading || !ctx.audioWorklet || this._disposed) return this.loading;
    this.loading = ctx.audioWorklet
      .addModule(workletUrl)
      .then(() => {
        if (this._disposed) return;
        this.loaded = true;
        this.onReady?.();
      })
      .catch((err) => {
        this.failed = true;
        console.warn('Audio effects preview unavailable', err);
      });
    return this.loading;
  }

  /** Store a built AudioBuffer in the LRU cache and evict oldest entries past limits. */
  _cacheWetBuffer(cacheKey, buf) {
    const prev = this.wetBuffers.get(cacheKey);
    if (prev) {
      this.wetBuffers.delete(cacheKey);
      this._wetBytes -= prev.bytes;
    }
    const bytes = estimateBufferBytes(buf);
    buf._dpdfnetKey = cacheKey;
    this.wetBuffers.set(cacheKey, { buf, bytes });
    this._wetBytes += bytes;
    for (const [k, v] of this.wetBuffers) {
      if (this.wetBuffers.size <= this.maxWetBuffers && this._wetBytes <= this.maxWetBytes) break;
      if (this.wetBuffers.size <= 1) break;
      this.wetBuffers.delete(k);
      this._wetBytes -= v.bytes;
    }
    if (this._wetBytes < 0) this._wetBytes = 0;
  }

  /** Build a wet AudioBuffer incrementally in chunks so long clips do not stall playback. */
  _buildWetBufferAsync(ctx, cacheKey, cached) {
    if (this._disposed || this.buildingKeys.has(cacheKey)) return;
    const nch = Math.max(1, cached.channels | 0);
    const frames = Math.floor((cached.pcm?.length || 0) / nch);
    if (!frames || typeof ctx.createBuffer !== 'function') return;

    this.buildingKeys.add(cacheKey);
    const buf = ctx.createBuffer(nch, frames, cached.sampleRate || 48000);
    const scratch = nch > 1 ? new Float32Array(Math.min(this.chunkFrames, frames)) : null;
    const pcm = cached.pcm;
    let offset = 0;

    const step = () => {
      if (this._disposed || !this.buildingKeys.has(cacheKey)) {
        this.buildingKeys.delete(cacheKey);
        return;
      }
      const count = Math.min(this.chunkFrames, frames - offset);
      copyChunkToBuffer(buf, pcm, nch, offset, count, scratch);
      offset += count;
      if (offset >= frames) {
        this.buildingKeys.delete(cacheKey);
        if (!this._disposed) {
          this._cacheWetBuffer(cacheKey, buf);
          this.onReady?.();
        }
        return;
      }
      setTimeout(step, 0);
    };

    setTimeout(step, 0);
  }

  /** Resolve or asynchronously build an AudioBuffer for a cached fast-dpdfnet result. */
  _wetBuffer(ctx, cacheKey) {
    if (!cacheKey || !ctx || this._disposed) return null;
    const hit = this.wetBuffers.get(cacheKey);
    if (hit) {
      // Refresh LRU order.
      this.wetBuffers.delete(cacheKey);
      this.wetBuffers.set(cacheKey, hit);
      return hit.buf;
    }
    const cached = getMemoryCachedDenoised(cacheKey);
    if (!cached) {
      if (!this.loadingKeys.has(cacheKey) && !this.buildingKeys.has(cacheKey)) {
        this.loadingKeys.add(cacheKey);
        loadCachedDenoised(cacheKey)
          .then((entry) => {
            if (this._disposed) return;
            if (entry?.pcm) this._buildWetBufferAsync(ctx, cacheKey, entry);
          })
          .finally(() => {
            this.loadingKeys.delete(cacheKey);
          });
      }
      return null;
    }
    const nch = Math.max(1, cached.channels | 0);
    const frames = Math.floor((cached.pcm?.length || 0) / nch);
    if (!frames || typeof ctx.createBuffer !== 'function') return null;
    // Small clips build in one pass with zero full-array planar copy; large clips chunk asynchronously.
    if (frames <= this.chunkFrames) {
      const buf = ctx.createBuffer(nch, frames, cached.sampleRate || 48000);
      const scratch = nch > 1 ? new Float32Array(frames) : null;
      copyChunkToBuffer(buf, cached.pcm, nch, 0, frames, scratch);
      this._cacheWetBuffer(cacheKey, buf);
      return buf;
    }
    this._buildWetBufferAsync(ctx, cacheKey, cached);
    return null;
  }

  /** Cache serialized settings key by object ref and structural equality. */
  _settingsKey(settings, fx) {
    if (fx && settingsEqual(fx.settings, settings)) return fx.key;
    const cached = this._settingsKeyCache.get(settings);
    if (cached !== undefined) return cached;
    const key = JSON.stringify(settings);
    this._settingsKeyCache.set(settings, key);
    return key;
  }

  /** Update an entry's gain only when the target value meaningfully changed. */
  setGainTarget(entry, target, currentTime, timeConstant = 0.015) {
    const param = entry?.gain?.gain;
    if (!param) return false;
    const prev = entry._lastGainTarget;
    const unchanged = prev !== undefined && Math.abs(prev - target) < 1e-4;
    // If an external caller (e.g. pauseAll/endFrame) forced gain.value to 0, re-apply.
    const externalZero = target > 1e-4 && param.value === 0 && prev > 1e-4;
    if (unchanged && !externalZero) return false;
    entry._lastGainTarget = target;
    if (typeof param.setTargetAtTime === 'function') {
      param.setTargetAtTime(target, currentTime, timeConstant);
    } else {
      param.value = target;
    }
    return true;
  }

  _stopWet(entry) {
    const wet = entry.wet;
    if (!wet?.source) return;
    try {
      wet.source.stop();
      wet.source.disconnect();
    } catch {
      /* already stopped */
    }
    wet.source = null;
    wet.startedAt = 0;
    wet.offset = 0;
    wet.rate = 1;
  }

  _ensureWetNodes(ctx, entry) {
    if (entry.wet) return entry.wet;
    const dryGain = ctx.createGain();
    const wetGain = ctx.createGain();
    const bus = ctx.createGain();
    dryGain.connect(bus);
    wetGain.connect(bus);
    entry.wet = {
      dryGain,
      wetGain,
      bus,
      source: null,
      cacheKey: null,
      startedAt: 0,
      offset: 0,
      rate: 1,
      routed: false,
      toFx: false,
      lastDry: undefined,
      lastWet: undefined,
    };
    return entry.wet;
  }

  _syncWetPlayback(ctx, entry, wet, buf) {
    const el = entry.el;
    if (!el || el.paused || el.ended) {
      this._stopWet(entry);
      return;
    }
    const rate = Math.min(16, Math.max(0.0625, el.playbackRate || 1));
    const elTime = Math.max(0, el.currentTime || 0);
    if (wet.source && wet.cacheKey === buf._dpdfnetKey) {
      const expected = wet.offset + (ctx.currentTime - wet.startedAt) * wet.rate;
      if (Math.abs(expected - elTime) <= 0.15 && Math.abs(wet.rate - rate) < 1e-3) {
        return;
      }
      this._stopWet(entry);
    }
    if (elTime >= buf.duration) {
      this._stopWet(entry);
      return;
    }
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = rate;
    src.connect(wet.wetGain);
    src.onended = () => {
      if (wet.source === src) wet.source = null;
    };
    wet.source = src;
    wet.cacheKey = buf._dpdfnetKey;
    wet.startedAt = ctx.currentTime;
    wet.offset = elTime;
    wet.rate = rate;
    try {
      src.start(0, elTime);
    } catch {
      this._stopWet(entry);
    }
  }

  /** Route an element entry for the clip it plays now. */
  apply(entry, clip) {
    const ctx = this.pool.audioCtx;
    if (!ctx || !entry.src || !entry.gain || this._disposed) return;
    const settings = chainSettings(clip);
    const wantFx = Boolean(settings && !this.failed);
    if (wantFx && !this.loaded) {
      this.prepare();
    }
    const dn = clip?.audioFx?.denoise;
    const wantWet = Boolean(dn?.on && dn.amount > 0 && dn.cacheKey);
    const wetBuf = wantWet ? this._wetBuffer(ctx, dn.cacheKey) : null;
    if (wetBuf) wetBuf._dpdfnetKey = dn.cacheKey;

    const fx = entry.fx;
    const canUseFx = Boolean(wantFx && this.loaded);
    if (!canUseFx && !wetBuf) {
      if (fx?.routed || entry.wet?.routed) this._direct(entry);
      return;
    }

    let fxNode = null;
    if (canUseFx) {
      if (!fx) {
        const key = this._settingsKey(settings, null);
        try {
          const node = new AudioWorkletNode(ctx, FX_PROCESSOR, {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            outputChannelCount: [2],
            channelCount: 2,
            channelCountMode: 'explicit',
            channelInterpretation: 'speakers',
            processorOptions: { settings },
          });
          entry.fx = { node, key, settings, clipId: clip.id, routed: false };
        } catch (err) {
          this.failed = true;
          console.warn('Audio effects preview unavailable', err);
        }
      } else {
        const sameSettings = settingsEqual(fx.settings, settings);
        if (!sameSettings || fx.clipId !== clip.id) {
          const key = sameSettings ? fx.key : this._settingsKey(settings, fx);
          fx.node.port.postMessage({ settings, reset: fx.clipId !== clip.id });
          fx.key = key;
          fx.settings = settings;
          fx.clipId = clip.id;
        }
      }
      fxNode = entry.fx?.node || null;
    } else if (fx?.routed) {
      try {
        fx.node.disconnect();
      } catch {
        /* already disconnected */
      }
      fx.node.port.postMessage({ settings: null });
      fx.key = '';
      fx.settings = null;
      fx.routed = false;
    }

    if (wetBuf) {
      const wet = this._ensureWetNodes(ctx, entry);
      const a = Math.min(1, Math.max(0, dn.amount / 100));
      const dryVal = 1 - a;
      if (wet.lastDry !== dryVal) {
        wet.lastDry = dryVal;
        wet.dryGain.gain.value = dryVal;
      }
      if (wet.lastWet !== a) {
        wet.lastWet = a;
        wet.wetGain.gain.value = a;
      }
      if (!wet.routed || (fxNode && !entry.fx.routed) || (!fxNode && wet.toFx)) {
        try {
          entry.src.disconnect();
          wet.bus.disconnect();
          if (fxNode) fxNode.disconnect();
        } catch {
          /* already disconnected */
        }
        entry.src.connect(wet.dryGain);
        if (fxNode) {
          wet.bus.connect(fxNode);
          fxNode.connect(entry.gain);
          entry.fx.routed = true;
          wet.toFx = true;
        } else {
          wet.bus.connect(entry.gain);
          wet.toFx = false;
        }
        wet.routed = true;
      }
      this._syncWetPlayback(ctx, entry, wet, wetBuf);
      return;
    }

    if (entry.wet?.routed) {
      this._stopWet(entry);
      try {
        entry.src.disconnect();
        entry.wet.bus.disconnect();
      } catch {
        /* already disconnected */
      }
      entry.wet.routed = false;
      entry.wet.toFx = false;
      if (entry.fx) entry.fx.routed = false;
    }

    if (fxNode && !entry.fx.routed) {
      entry.src.disconnect();
      entry.src.connect(fxNode);
      fxNode.connect(entry.gain);
      entry.fx.routed = true;
    } else if (!fxNode) {
      // Ensure source stays routed directly if wet routing was just torn down and FX node creation failed.
      entry.src.connect(entry.gain);
    }
  }

  /** Clear effect state after a jump (seek) so old echoes do not ring on. */
  reset(entry) {
    entry.fx?.node.port.postMessage({ reset: true });
    entry._lastGainTarget = undefined;
    this._stopWet(entry);
  }

  _direct(entry) {
    const fx = entry.fx;
    this._stopWet(entry);
    try {
      entry.src.disconnect();
      fx?.node.disconnect();
      entry.wet?.bus.disconnect();
    } catch {
      /* already disconnected */
    }
    entry.src.connect(entry.gain);
    if (entry.wet) {
      entry.wet.routed = false;
      entry.wet.toFx = false;
    }
    if (fx) {
      fx.routed = false;
      // Idle the processor until it is needed again.
      fx.node.port.postMessage({ settings: null });
      fx.key = '';
      fx.settings = null;
    }
  }

  /** Stop active wet sources, disconnect nodes, and release all cached AudioBuffers. */
  dispose() {
    this._disposed = true;
    for (const entry of this.pool?.elements || []) {
      this._stopWet(entry);
      if (entry.wet) {
        try {
          entry.wet.dryGain?.disconnect();
          entry.wet.wetGain?.disconnect();
          entry.wet.bus?.disconnect();
        } catch {
          /* already disconnected */
        }
        entry.wet = null;
      }
      if (entry.fx) {
        try {
          entry.fx.node?.port?.postMessage({ dispose: true });
          entry.fx.node?.disconnect();
        } catch {
          /* already disconnected */
        }
        entry.fx = null;
      }
      entry._lastGainTarget = undefined;
    }
    this.wetBuffers.clear();
    this._wetBytes = 0;
    this.loadingKeys.clear();
    this.buildingKeys.clear();
  }

  /** Effect routing state per element (for checks from the console and tests). */
  describe() {
    return this.pool.elements.map((e) => ({ id: e.id, clipId: e.clipId, fx: e.fx ? { routed: e.fx.routed, settings: e.fx.key ? JSON.parse(e.fx.key) : null } : null }));
  }
}
