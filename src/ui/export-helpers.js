/**
 * Shared helpers, form control builders, and browser GIF encoder for the
 * Export dialog.
 */
import { h } from '../lib/dom.js';
import { US, clock } from '../lib/time.js';
import { projectDuration } from '../model/timeline.js';
import { safeFileName, renderFrames } from '../engine/exporter.js';
import { GifWriter } from '../media/gif.js';
import { setPref } from './prefs.js';

let seq = 0;

export function nextExportId() {
  return `exp-${++seq}`;
}

/** Frame rates picked in the dialog this session, by project and timeline; otherwise exports use the timeline's own. */
export const pickedFps = new Map();

export const GIF_WIDTHS = [240, 320, 480, 640, 800, 1080];
export const GIF_FPS = [8, 10, 12, 15, 20, 25];
export const EXTRA_DEFAULTS = { scope: 'all', gif: false, gifWidth: 480, gifFps: 12, gifLoop: true, captions: false };

const BACKEND_LABELS = {
  webcodecs: 'WebCodecs GPU',
  ffmpeg_hw: 'FFmpeg Hardware',
  ffmpeg_sw: 'FFmpeg Software',
  gif: 'FFmpeg GIF',
  gif_browser: 'Browser GIF',
  captions: 'SRT Captions',
};

/**
 * Settings worth remembering on this device: not the per-project name, and not what to
 * export. A remembered "Selected clip" would quietly export only part of the next video.
 */
export function rememberExportSettings(s) {
  const { name, scope, ...rest } = s;
  void name;
  void scope;
  setPref('exportSettings', rest);
}

export function secondsLabel(sec) {
  if (!Number.isFinite(sec)) return '--:--';
  return clock(Math.max(0, sec) * US);
}

export function formatBackendBadge(backend, encoder) {
  const label = BACKEND_LABELS[backend] || backend || 'Auto';
  return encoder ? `${label} · ${encoder}` : label;
}

export function formatSpeed({ fps, targetFps, fraction, durationUs, elapsed }) {
  if (fps > 0 && targetFps > 0) {
    const nx = fps / targetFps;
    return `${nx.toFixed(1)}x (${fps.toFixed(0)} fps)`;
  }
  if (elapsed > 0 && fraction > 0 && durationUs > 0) {
    const nx = (fraction * (durationUs / US)) / elapsed;
    return `${nx.toFixed(1)}x`;
  }
  return '--';
}

/** A labeled native select with stable id. */
export function selectField(label, options, value, onChange) {
  const id = nextExportId();
  const el = h('select.select', { id }, options.map((o) => h('option', { value: String(o.value) }, o.label)));
  el.value = String(value);
  el.addEventListener('change', () => onChange(el.value));
  const row = h('div.export-row', h('label.export-label', { for: id }, label), el);
  return {
    row,
    el,
    setOptions(opts, v) {
      el.replaceChildren(...opts.map((o) => h('option', { value: String(o.value) }, o.label)));
      el.value = String(v);
    },
    set(v) {
      el.value = String(v);
    },
  };
}

/** Section with a checkbox heading (Video, Audio) that turns that output on or off. */
export function checkSection(title, checked, onChange, body) {
  const id = nextExportId();
  const box = h('input.export-check', { type: 'checkbox', id, checked });
  const content = h('div.export-section-body', { id: `${id}-body` }, body);
  box.setAttribute('aria-controls', `${id}-body`);
  box.addEventListener('change', () => {
    content.classList.toggle('off', !box.checked);
    content.inert = !box.checked;
    onChange(box.checked);
  });
  content.classList.toggle('off', !checked);
  content.inert = !checked;
  const el = h('section.export-section', h('div.export-section-head', box, h('label.export-section-title', { for: id }, title)), content);
  return { el, box };
}

/** Encode [project] as an animated GIF. */
export async function exportGif(project, library, s, { signal, onProgress }) {
  const { width: pw, height: ph } = project.settings;
  const width = Math.min(s.gifWidth, pw);
  const height = Math.max(2, Math.round((ph * width) / pw / 2) * 2);
  const gif = new GifWriter(width, height, { loop: s.gifLoop ? 0 : null });
  const scratch = document.createElement('canvas');
  scratch.width = width;
  scratch.height = height;
  const g = scratch.getContext('2d', { willReadFrequently: true });
  const started = performance.now();
  const duration = projectDuration(project);
  let n = 0;
  for await (const f of renderFrames(project, library, { width, height, fps: s.gifFps, signal })) {
    g.drawImage(f.canvas, 0, 0, width, height);
    gif.addFrame(g.getImageData(0, 0, width, height).data, 1000 / s.gifFps);
    n = f.index + 1;
    const elapsed = (performance.now() - started) / 1000;
    let preview = null;
    if (onProgress && n % 10 === 1 && typeof createImageBitmap === 'function') {
      try {
        preview = await createImageBitmap(scratch);
      } catch {
        // A progress thumbnail is optional; the encoded GIF is still valid.
      }
    }
    onProgress?.({ fraction: n / f.total, done: n, total: f.total, elapsed, remaining: (elapsed / n) * (f.total - n), fps: n / Math.max(0.001, elapsed), preview });
  }
  const blob = new Blob([gif.finish()], { type: 'image/gif' });
  return { kind: 'gif', blob, fileName: `${safeFileName(s.name || project.name)}.gif`, width, height, duration, elapsed: (performance.now() - started) / 1000 };
}
