/**
 * Audio playback synchronization for the unified WebCodecs preview pipeline.
 * Claims, drives, pitch-preserves, drift-corrects, and gain-ramps audible media
 * elements while video pixels are decoded independently by FrameSource/FrameCache.
 */
import { US } from '../lib/time.js';
import { audibleClips, gainAt } from './scene.js';
import { sourceTimeAt, clipEnd } from '../model/timeline.js';
import { hasCurve, speedAt } from '../model/speed-curve.js';

/**
 * Whether clip b plays on from where clip a leaves its file, so the element
 * playing a can simply play into b (a clip split in two, nothing cut out).
 */
export function continuesInto(a, b) {
  if (a.assetId !== b.assetId || a.freeze || b.freeze || a.transition || hasCurve(a) || hasCurve(b)) return false;
  if ((a.speed || 1) !== (b.speed || 1) || (a.keepPitch !== false) !== (b.keepPitch !== false)) return false;
  return Math.abs(b.start - clipEnd(a)) <= 2000 && Math.abs(sourceTimeAt(a, clipEnd(a)) - b.in) <= 40_000;
}

function setPreservesPitch(el, keep) {
  if ('preservesPitch' in el && el.preservesPitch !== keep) el.preservesPitch = keep;
  else if ('webkitPreservesPitch' in el && el.webkitPreservesPitch !== keep) el.webkitPreservesPitch = keep;
}

export class AudioSyncController {
  constructor({ pool, audioGraph, getProject, getState, previewAsset }) {
    this.pool = pool;
    this.audioGraph = audioGraph;
    this.getProject = getProject;
    this.getState = getState;
    this.previewAsset = previewAsset;
    this._activeEntries = new Map();
  }

  /** Claim and sync audible media elements at timeline time `t`; returns clipId -> entry. */
  syncMedia(t) {
    const pool = this.pool;
    const project = this.getProject();
    const state = this.getState();
    const playing = state === 'playing';
    pool.beginFrame();
    const map = new Map();
    const heard = new Set();

    for (const { clip, track } of audibleClips(project)) {
      if (t < clip.start || t >= clip.start + clip.duration) continue;
      const asset = this.previewAsset(project.assets[clip.assetId]);
      if (!asset) continue;
      heard.add(clip.id);
      const sec = sourceTimeAt(clip, t) / US;
      const entry = pool.claim(clip, asset, clip.type === 'video' ? 'video' : 'audio', sec);
      map.set(clip.id, entry);
      this.drive(entry, clip, sec, t);
      this.audioGraph.apply(entry, clip);
      if (entry.gain && playing && pool.audioCtx) {
        const g = track.muted ? 0 : gainAt(clip, t);
        entry.gain.gain.setTargetAtTime(g, pool.audioCtx.currentTime, 0.015);
      }
    }

    const activeEntries = new Set(map.values());
    for (const [id, entry] of this._activeEntries) {
      if (entry.gain && !heard.has(id) && !activeEntries.has(entry)) entry.gain.gain.value = 0;
    }
    this._activeEntries = map;
    pool.endFrame();
    return map;
  }

  /** Drive one media element to match `sec` at timeline time `t`. */
  drive(entry, clip, sec, t, held = false, playbackRate) {
    const el = entry.el;
    const pastEnd = Number.isFinite(el.duration) && el.duration > 0 && sec >= el.duration - 0.002;
    if (pastEnd) sec = Math.max(0, el.duration - 0.001);
    const still = clip.freeze || held || pastEnd || playbackRate === 0;
    const state = this.getState();
    const running = state === 'playing';

    if (running && !still && (playbackRate != null || hasCurve(clip))) {
      this.driveCurve(entry, clip, sec, t, playbackRate);
      return;
    }

    if (running && !still) {
      const baseRate = Math.min(16, Math.max(0.0625, clip.speed || 1));
      setPreservesPitch(el, clip.keepPitch !== false);
      if (el.paused) {
        if (Math.abs(el.currentTime - sec) > 0.01) this.pool.seek(entry, sec);
        if (el.playbackRate !== baseRate) el.playbackRate = baseRate;
        entry._playGraceUntil = performance.now() + 300;
        el.play().catch(() => {});
      } else {
        const drift = sec - el.currentTime;
        const inGrace = performance.now() < (entry._playGraceUntil || 0);
        const jumpTol = (inGrace ? 0.45 : 0.25) * baseRate;
        if (!el.seeking && Math.abs(drift) > jumpTol) {
          this.pool.seek(entry, sec + this.pool.seekLead(entry) * baseRate);
          this.audioGraph.reset(entry);
          entry._playGraceUntil = performance.now() + 300;
        }
        if (el.playbackRate !== baseRate) el.playbackRate = baseRate;
      }
      return;
    }

    if (!el.paused) el.pause();
    if (entry.gain) entry.gain.gain.value = 0;
    if (state === 'scrubbing') return;
    if (Math.abs(el.currentTime - sec) > 0.02) this.pool.seek(entry, sec);
  }

  /**
   * Play a clip with a speed curve: the element's rate follows the curve
   * every frame, nudged to cancel drift; a large drift seeks.
   */
  driveCurve(entry, clip, sec, t, playbackRate) {
    const el = entry.el;
    const v = playbackRate ?? speedAt(clip, t - clip.start);
    setPreservesPitch(el, clip.keepPitch !== false);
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
}
