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
  };
}

const TILE_PX = 256;
const OVERSCAN_PX = 256;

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

  function drawWave(g, clip, asset, s0, cw, ch, pps, waveColor) {
    const pk = media.peaksNow(asset);
    if (!pk || !pk.data.length) return;
    g.fillStyle = waveColor;
    const mid = ch / 2;
    if (pk.max === undefined) {
      let m = 0;
      for (let i = 0; i < pk.data.length; i++) m = Math.max(m, Math.abs(pk.data[i]));
      pk.max = m || 1;
    }
    const gain = (Math.min(2, clip.volume ?? 1) * 0.95) / Math.max(0.25, pk.max);
    const n = pk.data.length / 2;
    const map = clip.freeze ? (x) => x * (clip.speed || 1) : sourceMapper(clip);
    for (let px = 0; px < cw; px++) {
      const a = ((s0 + px) / pps) * US;
      const b = ((s0 + px + 1) / pps) * US;
      const sa = (clip.in + map(a)) / US;
      const sb = (clip.in + map(b)) / US;
      let i0 = Math.floor(sa * pk.rate);
      let i1 = Math.max(i0 + 1, Math.ceil(sb * pk.rate));
      if (i0 >= n) break;
      i1 = Math.min(n, i1);
      let lo = 0;
      let hi = 0;
      for (let i = i0; i < i1; i++) {
        lo = Math.min(lo, pk.data[i * 2]);
        hi = Math.max(hi, pk.data[i * 2 + 1]);
      }
      const y0 = mid - hi * mid * gain;
      const y1 = mid - lo * mid * gain;
      g.fillRect(px, y0, 1, Math.max(1, y1 - y0));
    }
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

    for (const row of rows) {
      for (const clip of row.track.clips) {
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
        const asset = store.project.assets[clip.assetId];
        if (!asset) continue;
        // Cache key excludes sub-pixel scroll offset; reuse while the visible slice stays inside the overscanned tile.
        const pic = pictureSizeFor(clip, asset);
        const picSig = pic ? `${pic.width}x${pic.height}` : `${asset.width || 0}x${asset.height || 0}`;
        const curveSig = clip.speedCurve ? JSON.stringify(clip.speedCurve) : '';
        const baseSig = `${ch}|${dpr}|${pps}|${clip.in}|${clip.duration}|${clip.speed || 1}|${curveSig}|${clip.freeze ? 1 : 0}|${clip.volume ?? 1}|${beatsSig(clip.beats)}|${picSig}|${asset.id}|${mediaEpoch}|${assetEpochFor(asset)}`;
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
          drawWave(g, clip, asset, s0, cw, ch, pps, c.wave);
          if (clip.beats) drawBeats(g, clip, s0, cw, ch, pps, c.marker);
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
    for (const t of store.project.tracks) {
      if (t.kind !== 'audio') continue;
      for (const c of t.clips) {
        const a = store.project.assets[c.assetId];
        if (a) media.peaks(a);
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
