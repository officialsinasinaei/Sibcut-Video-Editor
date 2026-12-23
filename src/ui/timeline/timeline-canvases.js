/**
 * Timeline clip canvas painter (filmstrips, audio waveforms, beat markers) and
 * cached theme colors. Tracks per-clip slice signatures so playhead/scroll
 * redraws skip unchanged canvases instead of reallocating and repainting them.
 */
import { US } from '../../lib/time.js';
import { beatTimes } from '../../model/audio.js';
import { sourceMapper } from '../../model/speed-curve.js';
import { MediaService } from '../../media/media-service.js';
import { pictureSizeFor } from '../../model/picture-size.js';
import { prefs } from '../prefs.js';

function readCssVar(style, name, fallback) {
  const v = style?.getPropertyValue(name)?.trim();
  return v || fallback;
}

export function readTimelineColors(el) {
  const style = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
  return {
    major: readCssVar(style, '--ruler', '#888'),
    minor: readCssVar(style, '--border-strong', '#444'),
    text: readCssVar(style, '--text-3', '#888'),
    marker: readCssVar(style, '--marker', '#f5b83d'),
    range: readCssVar(style, '--range-fill', 'rgba(79,143,247,0.22)'),
    rangeEdge: readCssVar(style, '--accent', '#4f8ff7'),
    labelBg: readCssVar(style, '--range-label-bg', 'rgba(0,0,0,0.55)'),
    wave: readCssVar(style, '--clip-audio-wave', '#9be0b8'),
    wavePeak: readCssVar(style, '--wave-peak', 'rgba(155,224,184,0.48)'),
    waveRms: readCssVar(style, '--wave-rms', '#5ee09b'),
    waveWarn: readCssVar(style, '--wave-warn', '#f5b83d'),
    waveClip: readCssVar(style, '--wave-clip', '#ff5c5c'),
    waveBg: readCssVar(style, '--wave-bg', 'rgba(8,12,20,0.34)'),
    waveDivider: readCssVar(style, '--wave-divider', 'rgba(255,255,255,0.18)'),
    waveLine: readCssVar(style, '--wave-line', 'rgba(255,255,255,0.88)'),
    waveShimmer: readCssVar(style, '--wave-shimmer', 'rgba(155,224,184,0.32)'),
  };
}

/** Inline waveform strip height for video clips (0 hides the strip). */
export function videoWaveHeight(rowH, { trackSize, hasAudio, showWaveform, audioDetached } = {}) {
  if (!hasAudio || !showWaveform || audioDetached || trackSize === 'small') return 0;
  const bodyH = rowH - 18;
  if (bodyH < 32) return 0;
  return Math.max(14, Math.min(32, Math.round(bodyH * 0.35)));
}

const TILE_PX = 256;
const OVERSCAN_PX = 256;
const SILENCE_FLOOR = 0.002;
const PERCEPTUAL_EXP = 0.65;
const WARN_PEAK = 0.89; // ~ -1 dB
const CLIP_PEAK = 0.99; // ~  0 dB
const FADE_STEPS = 20;

const clamp01 = (v) => Math.min(1, Math.max(0, v));
const sCurveFade = (p) => 0.5 * (1 - Math.cos(Math.PI * clamp01(p)));

function waveScale(amp) {
  if (amp < SILENCE_FLOOR) return 0;
  return Math.pow(Math.min(1, amp), PERCEPTUAL_EXP);
}

function resolvePeaksStatus(media, asset, pk) {
  if (typeof media.peaksStatus === 'function') {
    const s = media.peaksStatus(asset);
    if (s === 'idle' || s === 'loading' || s === 'ready' || s === 'empty') return s;
  }
  if (!pk) return 'loading';
  return pk.data?.length ? 'ready' : 'empty';
}

function clampedFades(clip) {
  const dur = Math.max(0, clip.duration || 0);
  let fadeIn = Math.max(0, Math.min(dur, clip.fadeIn || 0));
  let fadeOut = Math.max(0, Math.min(dur, clip.fadeOut || 0));
  if (fadeIn + fadeOut > dur && dur > 0) {
    const k = dur / (fadeIn + fadeOut);
    fadeIn *= k;
    fadeOut *= k;
  }
  return { dur, fadeIn, fadeOut };
}

function fadeGainAt(tLocal, dur, fadeIn, fadeOut) {
  let gain = 1;
  if (fadeIn > 0 && tLocal < fadeIn) gain *= sCurveFade(tLocal / fadeIn);
  if (fadeOut > 0 && tLocal > dur - fadeOut) gain *= sCurveFade((dur - tLocal) / fadeOut);
  return gain;
}

export function createTimelineCanvases({ el, scroller, store, media, getRows, getClipEls, getPps, timeToX }) {
  let canvasQueued = false;
  let rafId = 0;
  let disposed = false;
  let mediaEpoch = 1;
  const assetEpochs = new Map();
  let themeColors = null;

  const colors = () => (themeColors ||= readTimelineColors(el));
  const invalidateTheme = () => {
    themeColors = null;
    mediaEpoch++;
  };

  function assetEpochFor(asset) {
    return (asset.hash ? assetEpochs.get(`h:${asset.hash}`) || 0 : 0) + (asset.id ? assetEpochs.get(`i:${asset.id}`) || 0 : 0);
  }

  function beatsSig(beats) {
    if (!beats?.length) return '';
    let h = 2166136261;
    for (let i = 0; i < beats.length; i++) {
      const v = Math.round(beats[i]);
      h ^= v & 0xffffffff;
      h = Math.imul(h, 16777619);
      h ^= Math.floor(v / 0x100000000) & 0xffffffff;
      h = Math.imul(h, 16777619);
    }
    return `${beats.length}:${h >>> 0}`;
  }

  function drawFilm(g, clip, asset, s0, cw, ch, pps) {
    const pictureSize = pictureSizeFor(clip, asset);
    const size = pictureSize || asset;
    const aspect = size.width && size.height ? size.width / size.height : 16 / 9;
    const tw = Math.max(16, ch * aspect);
    const first = Math.floor(s0 / tw);
    const speed = clip.freeze ? 0 : clip.speed || 1;
    const step = MediaService.stepFor(pps / Math.max(0.1, speed || 1), tw);
    const map = sourceMapper(clip);
    for (let i = first; i * tw < s0 + cw; i++) {
      const lx = i * tw;
      const local = ((lx + tw / 2) / pps) * US;
      const sec = (clip.in + map(local)) / US;
      const bmp = media.thumb(asset, Math.max(0, Math.min(sec, asset.duration / US - 0.05)), step);
      if (!bmp) continue;
      const dimensions = pictureSize || bmp;
      const k = Math.max(tw / dimensions.width, ch / dimensions.height);
      const dw = dimensions.width * k;
      const dh = dimensions.height * k;
      g.save();
      g.beginPath();
      g.rect(lx - s0, 0, tw, ch);
      g.clip();
      g.drawImage(bmp, lx - s0 + (tw - dw) / 2, (ch - dh) / 2, dw, dh);
      g.restore();
    }
  }

  function drawBeats(g, clip, s0, cw, ch, pps, markerColor) {
    g.fillStyle = markerColor;
    for (const t of beatTimes(clip)) {
      const x = Math.round(((t - clip.start) / US) * pps - s0);
      if (x >= 0 && x <= cw) g.fillRect(x, ch - 6, 1, 6);
    }
  }

  function drawStripBackdrop(g, cw, yTop, waveH, c, rectified) {
    if (rectified) {
      g.fillStyle = c.waveBg;
      g.fillRect(0, yTop, cw, waveH);
      g.fillStyle = c.waveDivider;
      g.fillRect(0, yTop, cw, 1);
    }
  }

  function drawLoadingWave(g, cw, yTop, waveH, c, rectified, muted) {
    drawStripBackdrop(g, cw, yTop, waveH, c, rectified);
    g.save();
    if (muted) g.globalAlpha = 0.35;
    const baseY = rectified ? yTop + waveH - 1 : Math.round(yTop + waveH / 2);
    g.fillStyle = c.waveDivider;
    g.fillRect(0, baseY, cw, 1);
    if (typeof g.createLinearGradient === 'function') {
      const grad = g.createLinearGradient(0, yTop, cw, yTop);
      grad.addColorStop(0, 'rgba(0,0,0,0)');
      grad.addColorStop(0.5, c.waveShimmer);
      grad.addColorStop(1, 'rgba(0,0,0,0)');
      g.fillStyle = grad;
      const barH = Math.max(2, Math.round(waveH * 0.32));
      const barY = rectified ? yTop + waveH - barH - 1 : Math.round(yTop + (waveH - barH) / 2);
      g.fillRect(0, barY, cw, barH);
    } else {
      g.fillStyle = c.waveShimmer;
      g.fillRect(0, baseY - 2, cw, 2);
    }
    g.restore();
  }

  function drawFadeRamps(g, clip, s0, cw, yTop, waveH, pps, c) {
    const { dur, fadeIn, fadeOut } = clampedFades(clip);
    if (!(fadeIn > 0) && !(fadeOut > 0)) return;
    const yBot = yTop + waveH;
    g.save();
    g.beginPath();
    g.rect(0, yTop, cw, waveH);
    g.clip();

    if (fadeIn > 0) {
      const endPx = (fadeIn / US) * pps;
      if (s0 < endPx) {
        const pts = [];
        for (let i = 0; i <= FADE_STEPS; i++) {
          const frac = i / FADE_STEPS;
          const x = frac * endPx - s0;
          const y = yBot - sCurveFade(frac) * waveH;
          pts.push([x, y]);
        }
        g.beginPath();
        g.moveTo(-s0, yTop);
        g.lineTo(endPx - s0, yTop);
        for (let i = pts.length - 1; i >= 0; i--) g.lineTo(pts[i][0], pts[i][1]);
        g.closePath();
        g.fillStyle = 'rgba(0, 0, 0, 0.32)';
        g.fill();
        g.beginPath();
        for (let i = 0; i < pts.length; i++) {
          if (i === 0) g.moveTo(pts[i][0], pts[i][1]);
          else g.lineTo(pts[i][0], pts[i][1]);
        }
        g.strokeStyle = c.waveLine;
        g.lineWidth = 1.25;
        g.stroke();
      }
    }

    if (fadeOut > 0) {
      const startPx = ((dur - fadeOut) / US) * pps;
      const endPx = (dur / US) * pps;
      if (s0 + cw > startPx) {
        const spanPx = endPx - startPx;
        const pts = [];
        for (let i = 0; i <= FADE_STEPS; i++) {
          const frac = i / FADE_STEPS;
          const x = startPx + frac * spanPx - s0;
          const y = yBot - sCurveFade(1 - frac) * waveH;
          pts.push([x, y]);
        }
        g.beginPath();
        g.moveTo(startPx - s0, yTop);
        g.lineTo(endPx - s0, yTop);
        for (let i = pts.length - 1; i >= 0; i--) g.lineTo(pts[i][0], pts[i][1]);
        g.closePath();
        g.fillStyle = 'rgba(0, 0, 0, 0.32)';
        g.fill();
        g.beginPath();
        for (let i = 0; i < pts.length; i++) {
          if (i === 0) g.moveTo(pts[i][0], pts[i][1]);
          else g.lineTo(pts[i][0], pts[i][1]);
        }
        g.strokeStyle = c.waveLine;
        g.lineWidth = 1.25;
        g.stroke();
      }
    }

    g.restore();
  }

  function drawWave(g, clip, pk, s0, cw, yTop, waveH, pps, c, { rectified = false, muted = false } = {}) {
    drawStripBackdrop(g, cw, yTop, waveH, c, rectified);
    if (!pk || !pk.data?.length || !(pk.rate > 0) || waveH <= 0) return;

    const n = pk.data.length / 2;
    const hasRms = Boolean(pk.rms && pk.rms.length >= n);
    const vol = Math.max(0, Math.min(2, clip.volume ?? 1));
    const { dur, fadeIn, fadeOut } = clampedFades(clip);
    const map = clip.freeze ? (x) => x * (clip.speed || 1) : sourceMapper(clip);
    const yBot = yTop + waveH;
    const innerTop = rectified ? yTop + 1 : yTop;
    const innerH = Math.max(1, yBot - innerTop);
    const mid = innerTop + innerH / 2;
    const halfH = innerH / 2;
    const tipH = waveH >= 10 ? 2 : 1;

    const peakY0 = new Float32Array(cw);
    const peakY1 = new Float32Array(cw);
    const rmsY0 = hasRms ? new Float32Array(cw) : null;
    const rmsY1 = hasRms ? new Float32Array(cw) : null;
    const peakVisible = new Uint8Array(cw);
    const rmsVisible = hasRms ? new Uint8Array(cw) : null;
    const warnTips = [];
    const clipTips = [];

    for (let px = 0; px < cw; px++) {
      const a = ((s0 + px) / pps) * US;
      const b = ((s0 + px + 1) / pps) * US;
      const sa = (clip.in + map(a)) / US;
      const sb = (clip.in + map(b)) / US;
      let i0 = Math.floor(sa * pk.rate);
      let i1 = Math.max(i0 + 1, Math.ceil(sb * pk.rate));
      if (i0 < 0) i0 = 0;
      if (i0 >= n || i1 <= 0) continue;
      i1 = Math.min(n, i1);

      let lo = 0;
      let hi = 0;
      let rmsSq = 0;
      let count = 0;
      for (let i = i0; i < i1; i++) {
        const dLo = pk.data[i * 2];
        const dHi = pk.data[i * 2 + 1];
        if (dLo < lo) lo = dLo;
        if (dHi > hi) hi = dHi;
        if (hasRms) {
          const r = pk.rms[i];
          rmsSq += r * r;
          count++;
        }
      }

      const tLocal = (a + b) / 2;
      const gain = vol * fadeGainAt(tLocal, dur, fadeIn, fadeOut);
      if (gain <= 0) continue;

      const hiPos = Math.max(0, hi);
      const loPos = Math.max(0, -lo);
      const peakAmp = Math.max(hiPos, loPos) * gain;
      const rmsAmp = hasRms && count > 0 ? Math.sqrt(rmsSq / count) * gain : 0;

      if (rectified) {
        const ps = waveScale(peakAmp);
        if (ps > 0) {
          const h = Math.max(1, ps * innerH);
          const y0 = yBot - h;
          peakY0[px] = y0;
          peakY1[px] = yBot;
          peakVisible[px] = 1;
          if (peakAmp >= CLIP_PEAK) clipTips.push(px, y0, Math.min(tipH, h));
          else if (peakAmp >= WARN_PEAK) warnTips.push(px, y0, Math.min(tipH, h));
        }
        if (hasRms) {
          const rs = waveScale(rmsAmp);
          if (rs > 0) {
            const h = Math.max(1, rs * innerH);
            rmsY0[px] = yBot - h;
            rmsY1[px] = yBot;
            rmsVisible[px] = 1;
          }
        }
      } else {
        const hiAmp = hiPos * gain;
        const loAmp = loPos * gain;
        const hs = waveScale(hiAmp);
        const ls = waveScale(loAmp);
        if (hs > 0 || ls > 0) {
          const y0 = mid - hs * halfH;
          const y1 = mid + ls * halfH;
          const h = Math.max(1, y1 - y0);
          const top = h === 1 && y1 - y0 < 1 ? mid - 0.5 : y0;
          peakY0[px] = top;
          peakY1[px] = top + h;
          peakVisible[px] = 1;
          if (hiAmp >= CLIP_PEAK) clipTips.push(px, top, Math.min(tipH, h));
          else if (hiAmp >= WARN_PEAK) warnTips.push(px, top, Math.min(tipH, h));
          if (loAmp >= CLIP_PEAK) clipTips.push(px, top + h - Math.min(tipH, h), Math.min(tipH, h));
          else if (loAmp >= WARN_PEAK) warnTips.push(px, top + h - Math.min(tipH, h), Math.min(tipH, h));
        }
        if (hasRms) {
          const rs = waveScale(rmsAmp);
          if (rs > 0) {
            const rh = Math.max(1, rs * halfH * 2);
            rmsY0[px] = mid - rh / 2;
            rmsY1[px] = mid + rh / 2;
            rmsVisible[px] = 1;
          }
        }
      }
    }

    g.save();
    if (muted) g.globalAlpha = 0.35;

    // Pass 1: Outer peak hull (single-tone RMS color when legacy peaks lack rms data).
    g.fillStyle = hasRms ? c.wavePeak : c.waveRms;
    for (let px = 0; px < cw; px++) {
      if (!peakVisible[px]) continue;
      g.fillRect(px, peakY0[px], 1, peakY1[px] - peakY0[px]);
    }

    // Pass 2: Inner RMS core for dual-tone dynamic readability.
    if (hasRms) {
      g.fillStyle = c.waveRms;
      for (let px = 0; px < cw; px++) {
        if (!rmsVisible[px]) continue;
        g.fillRect(px, rmsY0[px], 1, rmsY1[px] - rmsY0[px]);
      }
    }

    // Pass 3: True peak warning (>= -1 dB) and clipping (>= 0 dB) tips.
    if (warnTips.length) {
      g.fillStyle = c.waveWarn;
      for (let i = 0; i < warnTips.length; i += 3) {
        g.fillRect(warnTips[i], warnTips[i + 1], 1, warnTips[i + 2]);
      }
    }
    if (clipTips.length) {
      g.fillStyle = c.waveClip;
      for (let i = 0; i < clipTips.length; i += 3) {
        g.fillRect(clipTips[i], clipTips[i + 1], 1, clipTips[i + 2]);
      }
    }

    // Subtle baseline when clip is silent so the strip always reads cleanly.
    if (vol <= 0) {
      g.fillStyle = c.waveDivider;
      g.fillRect(0, rectified ? yBot - 1 : Math.round(mid), cw, 1);
    }

    drawFadeRamps(g, clip, s0, cw, yTop, waveH, pps, c);
    g.restore();
  }

  function drawCanvases() {
    canvasQueued = false;
    rafId = 0;
    if (disposed) return;
    const dpr = Math.min(2, globalThis.devicePixelRatio || 1);
    const viewL = scroller.scrollLeft;
    const viewR = viewL + scroller.clientWidth;
    const pps = getPps();
    const rows = getRows();
    const clipEls = getClipEls();
    const c = colors();
    const anySolo = store.project.tracks.some((t) => t.solo);
    const globalWavePref = prefs().showVideoWaveforms !== false;

    for (const row of rows) {
      const track = row.track;
      const trackMutedBySolo = anySolo && !track.solo;
      const trackShowWave = track.showWaveform !== false;
      const isMutedTrack = Boolean(track.muted || trackMutedBySolo);

      for (const clip of track.clips) {
        const e = clipEls.get(clip.id);
        if (!e || !e.node.isConnected) continue;
        const x = timeToX(clip.start);
        const w = (clip.duration / US) * pps;
        const vis0 = Math.max(0, viewL - x);
        const vis1 = Math.min(w, viewR - x);
        const cv = e.cv;
        if (Math.min(w, viewR - x + 50) <= Math.max(0, viewL - x - 50) || (clip.type !== 'video' && clip.type !== 'image' && clip.type !== 'audio')) {
          if (cv.width !== 0) cv.width = 0;
          e._cvSig = '';
          e._cvBaseSig = '';
          e._cvS0 = 0;
          e._cvS1 = 0;
          e._cvTargetW = 0;
          e._cvTargetH = 0;
          continue;
        }
        const ch = row.h - (clip.type === 'audio' ? 16 : 18);
        if (ch <= 0) continue;
        const asset = store.project.assets[clip.assetId];
        if (!asset) continue;

        const audioDetached = Boolean(clip.audioDetached);
        const isMuted = Boolean(clip.muted || isMutedTrack);
        const preStatus = typeof media.peaksStatus === 'function' ? media.peaksStatus(asset) : undefined;
        let pk = null;
        let waveH = 0;
        let peaksStatus = 'idle';

        if (clip.type === 'audio') {
          waveH = ch;
          if (preStatus === 'empty') {
            peaksStatus = 'empty';
          } else {
            pk = media.peaksNow(asset);
            peaksStatus = resolvePeaksStatus(media, asset, pk);
          }
        } else if (clip.type === 'video') {
          const canShowWave = asset.hasAudio !== false && !clip.freeze && !audioDetached && trackShowWave && globalWavePref && preStatus !== 'empty';
          waveH = videoWaveHeight(row.h, {
            trackSize: track.size,
            hasAudio: canShowWave,
            showWaveform: trackShowWave && globalWavePref,
            audioDetached,
          });
          if (waveH > 0) {
            pk = media.peaksNow(asset);
            peaksStatus = resolvePeaksStatus(media, asset, pk);
            if (peaksStatus === 'empty') waveH = 0;
          } else {
            peaksStatus = preStatus || (asset.hasAudio === false ? 'empty' : 'idle');
          }
        }

        // Cache key excludes sub-pixel scroll offset; reuse while the visible slice stays inside the overscanned tile.
        const pic = pictureSizeFor(clip, asset);
        const picSig = pic ? `${pic.width}x${pic.height}` : `${asset.width || 0}x${asset.height || 0}`;
        const curveSig = clip.speedCurve ? JSON.stringify(clip.speedCurve) : '';
        const baseSig = `${ch}|${waveH}|${dpr}|${pps}|${clip.in}|${clip.duration}|${clip.speed || 1}|${curveSig}|${clip.freeze ? 1 : 0}|${clip.volume ?? 1}|${clip.fadeIn || 0}|${clip.fadeOut || 0}|${clip.muted ? 1 : 0}|${track.muted ? 1 : 0}|${trackMutedBySolo ? 1 : 0}|${trackShowWave ? 1 : 0}|${globalWavePref ? 1 : 0}|${peaksStatus}|${audioDetached ? 1 : 0}|${beatsSig(clip.beats)}|${picSig}|${asset.id}|${mediaEpoch}|${assetEpochFor(asset)}`;
        if (
          e._cvBaseSig === baseSig &&
          cv.width === e._cvTargetW &&
          cv.height === e._cvTargetH &&
          vis0 >= e._cvS0 &&
          vis1 <= e._cvS1
        ) {
          continue;
        }
        const overscan = vis1 - vis0 > 3072 ? 64 : OVERSCAN_PX;
        const s0 = Math.max(0, Math.floor(Math.max(0, vis0 - overscan) / TILE_PX) * TILE_PX);
        const s1 = Math.min(w, Math.ceil(Math.min(w, vis1 + overscan) / TILE_PX) * TILE_PX);
        const cw = Math.max(1, Math.ceil(s1 - s0));
        const targetW = Math.ceil(cw * dpr);
        const targetH = Math.ceil(ch * dpr);
        const sig = `${s0}|${cw}|${baseSig}`;
        e._cvBaseSig = baseSig;
        e._cvS0 = s0;
        e._cvS1 = s0 + cw;
        e._cvTargetW = targetW;
        e._cvTargetH = targetH;
        if (e._cvSig === sig && cv.width === targetW && cv.height === targetH) continue;
        e._cvSig = sig;
        cv.style.left = `${s0}px`;
        cv.style.width = `${cw}px`;
        cv.style.height = `${ch}px`;
        const g = cv.getContext('2d');
        if (cv.width !== targetW || cv.height !== targetH) {
          cv.width = targetW;
          cv.height = targetH;
        } else if (g) {
          g.setTransform(1, 0, 0, 1, 0, 0);
          g.clearRect(0, 0, targetW, targetH);
        }
        if (!g) continue;
        g.setTransform(dpr, 0, 0, dpr, 0, 0);
        if (clip.type === 'audio') {
          if (peaksStatus === 'loading' || (!pk && peaksStatus !== 'empty')) {
            drawLoadingWave(g, cw, 0, ch, c, false, isMuted);
          } else if (peaksStatus === 'ready' && pk?.data?.length) {
            drawWave(g, clip, pk, s0, cw, 0, ch, pps, c, { rectified: false, muted: isMuted });
          }
          if (clip.beats) drawBeats(g, clip, s0, cw, ch, pps, c.marker);
        } else if (clip.type === 'video' && waveH > 0) {
          const filmH = ch - waveH;
          if (filmH > 0) {
            g.save();
            g.beginPath();
            g.rect(0, 0, cw, filmH);
            g.clip();
            drawFilm(g, clip, asset, s0, cw, filmH, pps);
            g.restore();
          }
          if (peaksStatus === 'loading' || (!pk && peaksStatus !== 'empty')) {
            drawLoadingWave(g, cw, filmH, waveH, c, true, isMuted);
          } else if (peaksStatus === 'ready' && pk?.data?.length) {
            drawWave(g, clip, pk, s0, cw, filmH, waveH, pps, c, { rectified: true, muted: isMuted });
          }
        } else {
          drawFilm(g, clip, asset, s0, cw, ch, pps);
        }
      }
    }
  }

  function queueCanvases() {
    if (canvasQueued || disposed) return;
    canvasQueued = true;
    rafId = requestAnimationFrame(drawCanvases);
  }

  const onMediaUpdated = (ev) => {
    if (ev?.hash) {
      const k = `h:${ev.hash}`;
      assetEpochs.set(k, (assetEpochs.get(k) || 0) + 1);
    } else if (ev?.assetId) {
      const k = `i:${ev.assetId}`;
      assetEpochs.set(k, (assetEpochs.get(k) || 0) + 1);
    } else {
      mediaEpoch++;
    }
    queueCanvases();
  };
  const mediaOffs = [media.on('thumb', onMediaUpdated), media.on('peaks', onMediaUpdated)];

  function warmPeaks() {
    const viewL = scroller.scrollLeft;
    const viewR = viewL + (scroller.clientWidth || 0);
    const hasViewport = viewR > viewL;
    const pps = getPps();
    const globalWavePref = prefs().showVideoWaveforms !== false;
    const rows = getRows();

    if (!rows.length) {
      for (const track of store.project.tracks) {
        if (track.kind !== 'audio') continue;
        for (const clip of track.clips) {
          if (hasViewport) {
            const x = timeToX(clip.start);
            const w = (clip.duration / US) * pps;
            if (x + w < viewL - OVERSCAN_PX || x > viewR + OVERSCAN_PX) continue;
          }
          const asset = store.project.assets[clip.assetId];
          if (asset) media.peaks(asset);
        }
      }
      return;
    }

    for (const row of rows) {
      const track = row.track;
      if (track.kind !== 'audio' && track.kind !== 'video') continue;
      const trackShowWave = track.showWaveform !== false;
      for (const clip of track.clips) {
        if (hasViewport) {
          const x = timeToX(clip.start);
          const w = (clip.duration / US) * pps;
          if (x + w < viewL - OVERSCAN_PX || x > viewR + OVERSCAN_PX) continue;
        } else if (clip.type === 'video') {
          continue;
        }
        const asset = store.project.assets[clip.assetId];
        if (!asset) continue;
        if (clip.type === 'audio') {
          media.peaks(asset);
        } else if (clip.type === 'video') {
          if (!globalWavePref || !trackShowWave || clip.audioDetached || clip.freeze || asset.hasAudio === false) continue;
          const waveH = videoWaveHeight(row.h, {
            trackSize: track.size,
            hasAudio: true,
            showWaveform: true,
            audioDetached: false,
          });
          if (waveH > 0) media.peaks(asset);
        }
      }
    }
  }

  return {
    queueCanvases,
    warmPeaks,
    colors,
    invalidateTheme,
    dispose() {
      disposed = true;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      canvasQueued = false;
      mediaOffs.forEach((f) => f());
    },
  };
}
