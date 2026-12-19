/**
 * Right-click "Render in place" dialog and pure clip-baking helpers.
 * Renders a single isolated clip (with optional alpha) into the app-managed
 * project render cache and swaps the clip in place as ONE undoable step.
 */
import { h, announce } from '../lib/dom.js';
import { DEFAULT_ADJUST, DEFAULT_TRANSFORM } from '../model/project.js';
import { sliceProject } from '../model/slice.js';
import * as T from '../model/timeline.js';
import { audibleClips } from '../engine/scene.js';
import {
  FRAME_RATES,
  describeError,
  outputSize,
  safeFileName,
} from '../engine/export-spec.js';
import { exportWithFfmpeg, isNativeFfmpegAvailable } from '../engine/ffmpeg-exporter.js';
import { renderCachePath } from '../desktop/bridge.js';
import { openDialog, toast } from './dialog.js';
import { nextExportId, secondsLabel, selectField } from './export-helpers.js';
import { createProgressView } from './export-runner-ui.js';

export const SUPPORTED_CLIP_TYPES = new Set(['video', 'image', 'compound', 'text', 'sticker', 'avatar']);

export const RENDER_FORMAT_PRESETS = [
  {
    id: 'webm_vp9',
    label: 'WebM / VP9 (with alpha)',
    format: 'webm',
    codec: 'vp9',
    ext: 'webm',
    alpha: true,
    qualityMode: 'crf',
    crf: 24,
    speedPreset: 'balanced',
    note: 'Recommended for smooth in-app preview with transparency.',
  },
  {
    id: 'mov_prores_4444',
    label: 'MOV / ProRes 4444 (alpha master)',
    format: 'mov',
    codec: 'prores_4444',
    ext: 'mov',
    alpha: true,
    qualityMode: 'crf',
    crf: 18,
    speedPreset: 'max',
    note: '10-bit alpha master. WebM VP9 is recommended for smooth in-app preview.',
  },
  {
    id: 'mp4_h264',
    label: 'MP4 / H.264',
    format: 'mp4',
    codec: 'avc',
    ext: 'mp4',
    alpha: false,
    qualityMode: 'crf',
    crf: 20,
    speedPreset: 'balanced',
    note: 'Fast opaque render with wide compatibility.',
  },
  {
    id: 'mp4_hevc',
    label: 'MP4 / HEVC',
    format: 'mp4',
    codec: 'hevc',
    ext: 'mp4',
    alpha: false,
    qualityMode: 'crf',
    crf: 20,
    speedPreset: 'balanced',
    note: 'Smaller opaque file with high quality.',
  },
];

const PRESET_BY_ID = Object.fromEntries(RENDER_FORMAT_PRESETS.map((p) => [p.id, p]));

const KEEP_TRANSFORM_TYPES = new Set(['video', 'image']);
const KEEP_KEYFRAME_PROPS = (prop) => prop === 'opacity' || prop.startsWith('transform.');

/** Whether a clip has transparency that should default to an alpha-capable format. */
export function clipNeedsAlpha(clip) {
  if (!clip) return false;
  if (clip.type === 'text' || clip.type === 'sticker' || clip.type === 'avatar') return true;
  if (clip.cutout || clip.chroma) return true;
  if (Array.isArray(clip.masks) && clip.masks.length > 0) return true;
  return false;
}

export function defaultRenderPreset(clip) {
  return clipNeedsAlpha(clip) ? 'webm_vp9' : 'mp4_h264';
}

export function shouldBakeTransform(clip) {
  return !KEEP_TRANSFORM_TYPES.has(clip?.type);
}

/** Whether the isolated clip contributes audible sound. */
export function clipHasAudio(project, clip) {
  if (!project || !clip) return false;
  if (clip.type === 'video') {
    return Boolean(!clip.muted && !clip.audioDetached && project.assets?.[clip.assetId]?.hasAudio);
  }
  if (clip.type === 'compound') {
    const slice = sliceProject(project, clip.start, T.clipEnd(clip), {
      keep: new Set([clip.id]),
      includeLookTracks: false,
    });
    return audibleClips(slice).length > 0;
  }
  return false;
}

/**
 * Isolate a single clip on a standalone project slice starting at 0,
 * excluding look tracks above it. For video/image clips, live transform,
 * opacity, blend, and animations are stripped so they remain editable on
 * the replacement clip afterwards.
 */
export function buildIsolatedClipSlice(project, clip) {
  const slice = sliceProject(project, clip.start, T.clipEnd(clip), {
    keep: new Set([clip.id]),
    includeLookTracks: false,
  });
  const bakeTransform = shouldBakeTransform(clip);
  for (const track of slice.tracks) {
    const target = track.clips.find((c) => c.id === clip.id);
    if (!target) continue;
    target.transition = null;
    if (!bakeTransform) {
      target.transform = { ...DEFAULT_TRANSFORM };
      target.opacity = 1;
      target.blend = 'normal';
      target.animIn = null;
      target.animOut = null;
      target.animLoop = null;
      if (target.keyframes && typeof target.keyframes === 'object') {
        const bakedKeys = {};
        for (const [prop, list] of Object.entries(target.keyframes)) {
          if (!KEEP_KEYFRAME_PROPS(prop)) bakedKeys[prop] = list;
        }
        target.keyframes = bakedKeys;
      }
    }
    break;
  }
  return { slice, bakeTransform };
}

/**
 * Replace a clip's properties in place with its rendered video asset while
 * resetting every baked field. Keeps id, start, duration, group, label,
 * transition, and (when `!bakeTransform`) live transform/opacity/blend/anims.
 */
export function applyRenderedClip(clip, assetId, { bakeTransform = false, bakedAudio = false } = {}) {
  const keptTransform = bakeTransform ? { ...DEFAULT_TRANSFORM } : (clip.transform ? structuredClone(clip.transform) : { ...DEFAULT_TRANSFORM });
  const keptOpacity = bakeTransform ? 1 : (clip.opacity ?? 1);
  const keptBlend = bakeTransform ? 'normal' : (clip.blend || 'normal');
  const keptAnimIn = bakeTransform ? null : (clip.animIn ?? null);
  const keptAnimOut = bakeTransform ? null : (clip.animOut ?? null);
  const keptAnimLoop = bakeTransform ? null : (clip.animLoop ?? null);
  const keptKeyframes = {};
  if (!bakeTransform && clip.keyframes && typeof clip.keyframes === 'object') {
    for (const [prop, list] of Object.entries(clip.keyframes)) {
      if (KEEP_KEYFRAME_PROPS(prop)) keptKeyframes[prop] = list;
    }
  }

  // Drop clip-type-specific / baked fields before rewriting.
  for (const key of [
    'speedCurve', 'speedRamp',
    'sequence', 'text', 'style', 'sticker', 'color', 'avatar', 'multicam',
    'grade', 'cutout', 'chroma', 'removal',
    'retouch', 'faceShape', 'hairColor', 'bodyShape', 'makeup',
    'stylize', 'motionBlur', 'denoise', 'relight', 'enhance',
  ]) {
    delete clip[key];
  }

  clip.type = 'video';
  clip.assetId = assetId;
  clip.in = 0;
  clip.speed = 1;
  clip.adjust = { ...DEFAULT_ADJUST };
  clip.grade = null;
  clip.filter = null;
  clip.effects = [];
  clip.cutout = null;
  clip.chroma = null;
  clip.removal = null;
  clip.retouch = null;
  clip.faceShape = null;
  clip.hairColor = null;
  clip.bodyShape = null;
  clip.makeup = null;
  clip.stylize = null;
  clip.motionBlur = null;
  clip.denoise = null;
  clip.relight = null;
  clip.enhance = null;
  clip.masks = [];
  clip.crop = { l: 0, t: 0, r: 0, b: 0 };
  clip.reversed = false;
  clip.freeze = false;

  clip.transform = keptTransform;
  clip.opacity = keptOpacity;
  clip.blend = keptBlend;
  clip.animIn = keptAnimIn;
  clip.animOut = keptAnimOut;
  clip.animLoop = keptAnimLoop;
  clip.keyframes = keptKeyframes;

  if (bakedAudio) {
    clip.volume = 1;
    clip.fadeIn = 0;
    clip.fadeOut = 0;
    clip.muted = false;
    clip.audioDetached = false;
  } else {
    clip.volume = clip.volume ?? 1;
    clip.fadeIn = clip.fadeIn ?? 0;
    clip.fadeOut = clip.fadeOut ?? 0;
    clip.muted = Boolean(clip.muted);
    clip.audioDetached = Boolean(clip.audioDetached);
  }
  return clip;
}

/**
 * Commit the newly imported rendered asset and clip replacement in a single
 * undoable `store.update` step. Guards against clip deletion or track lock.
 */
export function commitRenderInPlace(store, clipId, asset, { projectId, bakeTransform = false, bakedAudio = false } = {}) {
  if (projectId && store.project.id !== projectId) return false;
  return store.update('Render in place', (p) => {
    const f = T.findClip(p, clipId);
    if (!f || f.track.locked) return false;
    if (!SUPPORTED_CLIP_TYPES.has(f.clip.type)) return false;
    p.assets[asset.id] = {
      ...asset,
      origin: 'render',
      renderedFor: projectId || p.id,
    };
    applyRenderedClip(f.clip, asset.id, { bakeTransform, bakedAudio });
    return true;
  });
}

function buildResolutionOptions(projW, projH) {
  const sourceRes = Math.min(projW, projH);
  const opts = [{ value: 'source', label: `Source (${sourceRes}p)` }];
  for (const res of [720, 1080, 2160]) {
    const label = res === 2160 ? '4K (2160p)' : `${res}p`;
    opts.push({ value: String(res), label });
  }
  return opts;
}

function buildFpsOptions(projectFps) {
  const set = new Set([...FRAME_RATES, Math.round(projectFps || 30)].filter((n) => n > 0));
  return [...set].sort((a, b) => a - b).map((fps) => ({ value: String(fps), label: `${fps} fps` }));
}

export function openRenderInPlaceDialog(ctx, id) {
  const { store, library } = ctx;
  const f = id ? T.findClip(store.project, id) : null;
  if (!f || !SUPPORTED_CLIP_TYPES.has(f.clip.type)) {
    toast('This clip type cannot be rendered in place.', { kind: 'info' });
    return null;
  }
  if (f.track.locked) {
    toast('Unlock the track before rendering this clip in place.', { kind: 'info' });
    return null;
  }
  if (!isNativeFfmpegAvailable()) {
    toast('Render in place is only available in the desktop app.', { kind: 'info' });
    return null;
  }

  const projectId = store.project.id;
  const clip = f.clip;
  const { width: projW, height: projH } = store.project.settings;
  const sourceRes = Math.min(projW, projH);
  const audible = clipHasAudio(store.project, clip);

  const state = {
    presetId: defaultRenderPreset(clip),
    resolution: 'source',
    fps: Math.round(store.fps || 30),
    crf: PRESET_BY_ID[defaultRenderPreset(clip)].crf,
    includeAudio: audible,
  };

  const presetNote = h('p.export-hint.export-codec-note', { role: 'status' });
  const crfValueEl = h('span.export-hint', String(state.crf));
  const crfId = nextExportId();
  const crfInput = h('input', {
    id: crfId,
    type: 'range',
    min: '0',
    max: '45',
    step: '1',
    value: String(state.crf),
    'aria-label': 'Quality (CRF)',
  });
  const crfRow = h(
    'div.export-row',
    h('label.export-label', { for: crfId }, 'Quality (CRF)'),
    h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flex: '1' } }, crfInput, crfValueEl),
  );
  const syncCrf = () => {
    const preset = PRESET_BY_ID[state.presetId];
    const isProres = preset.codec === 'prores_4444';
    crfInput.disabled = isProres;
    crfValueEl.textContent = isProres ? 'Master (auto)' : `${state.crf} (lower = better)`;
    presetNote.textContent = preset.note;
  };
  crfInput.addEventListener('input', () => {
    state.crf = Math.max(0, Math.min(51, Number(crfInput.value) || 20));
    syncCrf();
  });

  const formatField = selectField(
    'Format / Codec',
    RENDER_FORMAT_PRESETS.map((p) => ({ value: p.id, label: p.label })),
    state.presetId,
    (v) => {
      state.presetId = v;
      state.crf = PRESET_BY_ID[v].crf;
      crfInput.value = String(state.crf);
      syncCrf();
    },
  );
  const resField = selectField(
    'Resolution',
    buildResolutionOptions(projW, projH),
    state.resolution,
    (v) => { state.resolution = v; },
  );
  const fpsField = selectField(
    'Frame Rate',
    buildFpsOptions(store.fps),
    state.fps,
    (v) => { state.fps = Number(v) || 30; },
  );

  const audioId = nextExportId();
  const audioBox = h('input.export-check', {
    id: audioId,
    type: 'checkbox',
    checked: state.includeAudio,
    disabled: !audible,
  });
  audioBox.addEventListener('change', () => { state.includeAudio = audioBox.checked; });
  const audioRow = h(
    'div.export-row',
    h('label.export-label', { for: audioId }, 'Include audio'),
    h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } }, audioBox, h('span.export-hint', audible ? 'Bake clip audio into rendered file' : 'Clip has no audio')),
  );

  syncCrf();

  const clipName = T.clipLabel(store.project, clip);
  const form = h(
    'form.export-form',
    { novalidate: true },
    h('p.export-hint', `Renders "${clipName}" to the project cache and replaces it in place. Press Ctrl+Z to restore the original clip.`),
    formatField.row,
    presetNote,
    resField.row,
    crfRow,
    fpsField.row,
    audioRow,
  );

  const body = h('div', form);
  const cancelBtn = h('button.btn', { type: 'button' }, 'Cancel');
  const renderBtn = h('button.btn.primary', { type: 'button' }, 'Render');
  let controller = null;
  let running = false;

  const dlg = openDialog({
    title: 'Render in place',
    body,
    actions: [cancelBtn, renderBtn],
    className: 'small',
    closeOnBackdrop: false,
    beforeClose: () => {
      if (running && controller) {
        controller.abort();
      }
      return true;
    },
    onClose: () => {
      controller?.abort();
    },
  });

  cancelBtn.addEventListener('click', () => {
    if (controller) controller.abort();
    else dlg.close();
  });

  const startRender = async () => {
    if (running) return;
    running = true;
    renderBtn.disabled = true;
    renderBtn.hidden = true;
    cancelBtn.textContent = 'Cancel';

    const preset = PRESET_BY_ID[state.presetId];
    const resolution = state.resolution === 'source' ? sourceRes : Number(state.resolution) || sourceRes;
    const { width: outW, height: outH } = outputSize(projW, projH, resolution);
    const { slice, bakeTransform } = buildIsolatedClipSlice(store.project, clip);
    const bakedAudio = Boolean(state.includeAudio && audible);
    const settings = {
      name: clipName,
      format: preset.format,
      codec: preset.codec,
      alpha: preset.alpha,
      resolution,
      fps: state.fps,
      qualityMode: preset.qualityMode,
      crf: state.crf,
      speedPreset: preset.speedPreset,
      bitDepth: preset.codec === 'prores_4444' ? 10 : 8,
      includeAudio: bakedAudio,
    };

    const pv = createProgressView(outW, outH);
    pv.phaseEl.textContent = `Rendering ${preset.label}`;
    pv.backendBadge.textContent = preset.alpha ? 'Alpha' : 'Opaque';
    body.replaceChildren(pv.el);

    controller = new AbortController();
    if (ctx.player?.playing && typeof ctx.player.pause === 'function') {
      ctx.player.pause();
    }

    try {
      const fileName = `${safeFileName(clipName || 'clip')}.${preset.ext}`;
      const outputPath = await renderCachePath(projectId, fileName);
      const res = await exportWithFfmpeg(slice, library, settings, {
        kind: 'video',
        outputPath,
        signal: controller.signal,
        onProgress: (p) => {
          if (p.preview) {
            pv.progressCanvas.width = p.preview.width;
            pv.progressCanvas.height = p.preview.height;
            pv.progressCanvas.getContext('2d').drawImage(p.preview, 0, 0);
            p.preview.close();
          }
          const n = Math.min(100, Math.floor((p.fraction || 0) * 100));
          pv.pct.textContent = p.phase === 'finalizing' ? 'Finishing...' : `${n}%`;
          pv.bar.style.width = `${(p.fraction || 0) * 100}%`;
          pv.barEl.setAttribute('aria-valuenow', String(n));
          pv.stFrames.dd.textContent = p.phase === 'audio' ? 'Audio' : `${p.done} / ${p.total}`;
          pv.stElapsed.dd.textContent = secondsLabel(p.elapsed);
          pv.stRemain.dd.textContent = p.done > 0 ? secondsLabel(p.remaining) : '--:--';
          if (p.fps > 0) pv.stSpeed.dd.textContent = `${(p.fps / state.fps).toFixed(1)}x (${p.fps.toFixed(0)} fps)`;
        },
      });
      if (controller.signal.aborted) throw new DOMException('Render canceled', 'AbortError');
      const asset = await library.importPath(res.filePath, { origin: 'render' });
      if (controller.signal.aborted) throw new DOMException('Render canceled', 'AbortError');
      const committed = commitRenderInPlace(store, id, asset, {
        projectId,
        bakeTransform,
        bakedAudio,
      });
      running = false;
      if (committed) {
        toast('Clip rendered in place. Press Ctrl+Z to restore the original.', { kind: 'info' });
        announce('Clip rendered in place');
      } else {
        toast('Could not replace clip because it was removed or locked.', { kind: 'info' });
      }
      dlg.close(committed);
    } catch (err) {
      running = false;
      const canceled = err?.name === 'AbortError';
      if (canceled) {
        announce('Render in place canceled');
        dlg.close(false);
        return;
      }
      console.error(err);
      toast(describeError(err, settings) || 'Render in place failed.', { kind: 'error' });
      dlg.close(false);
    }
  };

  renderBtn.addEventListener('click', startRender);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    startRender();
  });

  return dlg;
}
