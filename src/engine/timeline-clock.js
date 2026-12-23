/**
 * Single authoritative playback clock for the NLE preview engine.
 * Locks timeline progression to the hardware Web Audio clock (`AudioContext.currentTime`)
 * whenever audio output is running, with a monotonic `performance.now()` fallback,
 * and quantizes each render tick cleanly to integer frame boundaries.
 */
import { US, frameIndex, frameStartAt } from '../lib/time.js';

export class TimelineClock {
  constructor() {
    this.running = false;
    this.timeStart = 0;
    this.clockStart = 0;
    this.audioStartSec = null;
    this._lastUs = 0;
    this._anchorTimeStart = 0;
    this._anchorClockStart = 0;
    this._manualOverride = false;
  }

  start(atUs, nowMs = performance.now(), audioCtx = null) {
    this.running = true;
    this.timeStart = atUs;
    this.clockStart = nowMs;
    this._lastUs = atUs;
    this._anchorTimeStart = atUs;
    this._anchorClockStart = nowMs;
    this._manualOverride = false;
    this.audioStartSec = (audioCtx && audioCtx.state === 'running' && typeof audioCtx.currentTime === 'number')
      ? audioCtx.currentTime
      : null;
  }

  stop() {
    this.running = false;
    this.audioStartSec = null;
    this._manualOverride = false;
  }

  setAnchorTime(timeStart) {
    this.timeStart = timeStart;
    this._lastUs = timeStart;
    this.audioStartSec = null;
    this._manualOverride = true;
  }

  setAnchorClock(clockStart) {
    this.clockStart = clockStart;
    this.audioStartSec = null;
    this._manualOverride = true;
  }

  /** Detect direct anchor overrides from external callers. */
  syncExternalAnchors(timeStart, clockStart) {
    if (timeStart !== this._anchorTimeStart || clockStart !== this._anchorClockStart) {
      this.timeStart = timeStart;
      this.clockStart = clockStart;
      this._lastUs = timeStart;
      this._anchorTimeStart = timeStart;
      this._anchorClockStart = clockStart;
      this.audioStartSec = null;
      this._manualOverride = true;
    }
  }

  _reanchor(atUs, nowMs, audioStartSec) {
    this.timeStart = atUs;
    this.clockStart = nowMs;
    this._anchorTimeStart = atUs;
    this._anchorClockStart = nowMs;
    this._lastUs = atUs;
    this.audioStartSec = audioStartSec;
  }

  currentUs(nowMs = performance.now(), audioCtx = null) {
    const hasAudioClock = Boolean(
      !this._manualOverride
      && audioCtx
      && audioCtx.state === 'running'
      && typeof audioCtx.currentTime === 'number',
    );
    if (hasAudioClock) {
      if (this.audioStartSec == null) {
        // Lazily resumed audio clock: anchor smoothly at current monotonic position.
        const currentPosUs = this.timeStart + Math.max(0, nowMs - this.clockStart) * 1000;
        this._reanchor(currentPosUs, nowMs, audioCtx.currentTime);
        return currentPosUs;
      }
      const nextUs = this.timeStart + Math.max(0, audioCtx.currentTime - this.audioStartSec) * US;
      this._lastUs = nextUs;
      return nextUs;
    }
    if (this.audioStartSec != null) {
      // Audio clock suspended mid-playback: anchor wall-clock fallback at last audio position.
      this._reanchor(this._lastUs, nowMs, null);
      return this._lastUs;
    }
    const nextUs = this.timeStart + Math.max(0, nowMs - this.clockStart) * 1000;
    this._lastUs = nextUs;
    return nextUs;
  }

  quantize(tUs, fps = 30) {
    const rate = Math.max(1, fps);
    const clamped = Math.max(0, Math.round(tUs));
    return {
      frameIdx: frameIndex(clamped, rate),
      timeUs: frameStartAt(clamped, rate),
    };
  }
}
