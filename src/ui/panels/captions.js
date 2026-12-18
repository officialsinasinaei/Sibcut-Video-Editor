/**
 * Captions tab: captions generated from speech, an editable list of the
 * project's captions, and .srt / .vtt import and .srt export. Captions are
 * text clips marked caption: true.
 */
import { h, announce } from '../../lib/dom.js';
import { icon } from '../../lib/icons.js';
import { US } from '../../lib/time.js';
import { uid } from '../../lib/ids.js';
import { makeClip, DEFAULT_TEXT_STYLE } from '../../model/project.js';
import { TEXT_PRESETS } from '../../model/catalog.js';
import * as T from '../../model/timeline.js';
import { tabLayout, emptyState } from './common.js';
import { selectField, segmented, sliderField, switchField } from '../controls.js';
import { createFontPicker, createWeightPicker } from '../font-picker.js';
import { closestFontWeight } from '../../engine/font-registry.js';
import { openDialog, toast } from '../dialog.js';
import { showMenu } from '../menu.js';
import { prefs, setPref } from '../prefs.js';
import {
  LANGUAGES, CAPTION_POSITIONS, STT_RATE, groupWords, buildCaptionClips, lineCharsFor, captionCues,
  parseSubtitles, segmentsToWords, subtitleText, toSrt, mixdown, clipsForScope, errorMessage, wrapCaption,
  splitForTranscription,
} from '../../media/transcribe.js';
import { GEMINI_APP_URL, GEMINI_SRT_PROMPT, createAutoPanel } from './captions-generate.js';
export { GEMINI_APP_URL, GEMINI_SRT_PROMPT };
import { transcriptPanel } from './transcript.js';
import { CAPTION_STYLES, applyCaptionStyle } from '../../model/caption-styles.js';
import { pickKeywords } from '../../model/text-marks.js';
import { lookCanvas, hoverAnimateLook } from '../text-thumbs.js';
import { applyTextDir } from '../../engine/text-layout.js';
import { tileGrid, tile } from './common.js';
import '../../styles/audio.css';

const DEFAULT_OPTS = { language: 'auto', scope: 'main', preset: 'yellow-caption', font: null, fontWeight: null, fontSize: null, maxWords: 5, position: 'bottom' };

const isCaption = (c) => c.type === 'text' && c.caption;
const editingContext = (store) => JSON.stringify([store.project.id, store.project.timelineId, ...(store.nest || []).map((f) => f.id)]);
const CONTEXT_CHANGED = 'Captions cancelled because the open timeline changed.';

/** "0:03.5": captions are often shorter than a second, so tenths matter. */
function shortTime(t) {
  const s = Math.max(0, Math.floor(t / 100_000) / 10);
  const m = Math.floor(s / 60);
  return `${m}:${(s - m * 60).toFixed(1).padStart(4, '0')}`;
}

function captionClips(project) {
  const out = [];
  for (const t of project.tracks) for (const c of t.clips) if (isCaption(c)) out.push(c);
  return out.sort((a, b) => a.start - b.start);
}

/** Ask what to do with existing captions: 'replace', 'keep' or null (cancel). */
async function askReplace(store, { signal } = {}) {
  if (signal?.aborted) return null;
  const n = captionClips(store.project).length;
  if (!n) return 'keep';
  const replace = h('button.btn.primary', { type: 'button' }, 'Replace');
  const keep = h('button.btn', { type: 'button' }, 'Keep both');
  const cancel = h('button.btn.ghost', { type: 'button' }, 'Cancel');
  const d = openDialog({
    title: 'Replace existing captions?',
    body: h('p.dialog-text', `This project already has ${n} caption${n === 1 ? '' : 's'}. Replace them with the new ones, or keep both on separate tracks?`),
    actions: [cancel, keep, replace],
    className: 'small',
    labelledBody: true,
  });
  replace.addEventListener('click', () => d.close('replace'));
  keep.addEventListener('click', () => d.close('keep'));
  cancel.addEventListener('click', () => d.close(null));
  replace.focus();
  const cancelPrompt = () => d.close(null);
  signal?.addEventListener('abort', cancelPrompt, { once: true });
  try {
    const v = await d.result;
    return !signal?.aborted && (v === 'replace' || v === 'keep') ? v : null;
  } finally {
    signal?.removeEventListener('abort', cancelPrompt);
  }
}

function presetFont(presetId) {
  const p = TEXT_PRESETS.find((x) => x.id === presetId);
  return p?.style?.font || DEFAULT_TEXT_STYLE.font;
}

function presetSize(presetId) {
  const p = TEXT_PRESETS.find((x) => x.id === presetId);
  return Math.round(p?.style?.size || DEFAULT_TEXT_STYLE.size);
}

function resolvePreset(presetId, { font = null, fontSize = null, fontWeight = null } = {}) {
  const p = TEXT_PRESETS.find((x) => x.id === presetId);
  if (!p) return null;
  return {
    ...p,
    style: {
      ...(p.style || {}),
      ...(font ? { font } : {}),
      ...(fontWeight != null ? { weight: fontWeight, bold: fontWeight >= 700 } : {}),
      ...(fontSize ? { size: fontSize } : {}),
    },
  };
}

function clampWords(n) {
  return Math.min(8, Math.max(1, n || 5));
}

/** Put caption cues (seconds) on one new text track in a single undo step. */
function applyCaptions(ctx, cues, { mode, preset, position, font = null, fontWeight = null, fontSize = null, wrap = true, label = 'Generate captions', captionStyle = null, offset = 0 }) {
  const { store } = ctx;
  const effectivePreset = resolvePreset(preset, { font, fontSize, fontWeight });
  const clips = buildCaptionClips(cues, { presetId: preset, position, lineChars: wrap ? lineCharsFor(effectivePreset, store.project.settings.width) : 0, offset });
  if (!clips.length) return 0;
  const look = CAPTION_STYLES.find((x) => x.id === captionStyle);
  if (look) for (const c of clips) applyCaptionStyle(c, look, DEFAULT_TEXT_STYLE, store.project.settings.width);
  if (font || fontSize || fontWeight != null) {
    for (const c of clips) {
      if (!c.style) continue;
      if (font) c.style.font = font;
      if (fontWeight != null) {
        c.style.weight = fontWeight;
        c.style.bold = fontWeight >= 700;
      }
      if (fontSize) c.style.size = fontSize;
    }
  }
  store.update(label, (proj) => {
    if (mode === 'replace') for (const t of proj.tracks) t.clips = t.clips.filter((c) => !isCaption(c) || t.locked);
    const track = T.addTrack(proj, 'text');
    track.clips.push(...clips);
  });
  store.clearSelection();
  announce(`${clips.length} caption${clips.length === 1 ? '' : 's'} added`);
  return clips.length;
}

/**
 * Captions from the project's speech: mix the sound (opts.scope), turn it
 * into timed words, group them into lines and put them on a new text track
 * (mode 'replace' drops existing captions first).
 * onStep(index, fraction) follows the three stages. Returns how many
 * captions were added (0 when no speech was found).
 */
export async function generateCaptions(ctx, opts, steps = {}) {
  return (await prepareCaptions(ctx, opts, steps))();
}

/**
 * generateCaptions in two parts: does the slow listening and resolves to a
 * function that adds the captions (one store step, synchronous) and returns
 * how many it added.
 */
export async function prepareCaptions(ctx, opts, { mode = 'keep', signal, onStep } = {}) {
  const source = editingContext(ctx.store);
  const check = () => {
    if (signal?.aborted) throw new DOMException('Captions cancelled.', 'AbortError');
    if (editingContext(ctx.store) !== source) throw new DOMException(CONTEXT_CHANGED, 'AbortError');
  };
  check();
  const o = { ...DEFAULT_OPTS, ...opts };
  onStep?.(0, 0);
  // Work on a copy so edits made meanwhile do not shift what is being mixed.
  const project = structuredClone(ctx.store.project);
  const mix = await mixdown(project, ctx.library, { scope: o.scope, signal, onProgress: (f) => onStep?.(0, f) });
  check();
  onStep?.(1, 0);
  const fake = import.meta.env.DEV ? globalThis.__vsFakeTranscript : null;
  if (!fake) throw new Error('Automatic speech transcription is not available in this build.');
  const words = await fake(mix, STT_RATE);
  check();
  onStep?.(2, 0);
  const preset = TEXT_PRESETS.find((p) => p.id === o.preset);
  const lineChars = lineCharsFor(preset, project.settings.width);
  const cues = groupWords(words, { maxWords: o.maxWords, maxChars: Math.min(lineChars * 2, 84), maxGap: 0.8 });
  return () => {
    // The assistant can defer applying prepared captions until its next edit step.
    check();
    return cues.length ? applyCaptions(ctx, cues, { mode, preset: o.preset, position: o.position, captionStyle: o.captionStyle || null }) : 0;
  };
}

function fieldRow(label, control, id) {
  return h('div.field', h('span.field-label', { id }, label), control);
}

/** Style, font, size and position controls bound to opts. */
function styleControls(opts, save, project = null) {
  const size = sliderField({
    label: 'Size',
    min: 12,
    max: 200,
    value: opts.fontSize || presetSize(opts.preset),
    onInput: (v) => {
      opts.fontSize = v;
      save();
    },
  });
  size.el.querySelector('.num-input')?.after(h('span.num-unit', { 'aria-hidden': 'true' }, 'px'));
  const style = selectField({
    label: 'Style',
    options: TEXT_PRESETS.map((p) => ({ value: p.id, label: p.label })),
    value: opts.preset,
    onChange: (v) => {
      opts.preset = v;
      opts.fontSize = null;
      opts.fontWeight = null;
      size.set(presetSize(v));
      weight.sync();
      save();
    },
  });
  const weight = createWeightPicker({
    label: 'Weight',
    font: () => opts.font || presetFont(opts.preset),
    value: () => opts.fontWeight ?? '',
    includeDefault: true,
    rowClass: '',
    onChange: (w) => {
      opts.fontWeight = w;
      save();
    },
  });
  const font = createFontPicker({
    label: 'Font',
    project,
    includeDefault: true,
    value: opts.font || '',
    rowClass: '',
    onChange: (v) => {
      opts.font = v || null;
      if (opts.fontWeight != null) {
        opts.fontWeight = closestFontWeight(opts.fontWeight, opts.font || presetFont(opts.preset));
      }
      weight.sync();
      save();
    },
  });
  const posId = `cap-pos-${Math.random().toString(36).slice(2, 7)}`;
  const pos = segmented({
    label: 'Position',
    options: Object.keys(CAPTION_POSITIONS).map((k) => ({ value: k, label: k[0].toUpperCase() + k.slice(1) })),
    value: opts.position,
    onChange: (v) => {
      opts.position = v;
      save();
    },
  });
  return {
    els: [style.el, font.el, weight.el, size.el, fieldRow('Position', pos.el, posId)],
    sync() {
      style.set(opts.preset);
      font.set(opts.font || '');
      weight.sync();
      size.set(opts.fontSize || presetSize(opts.preset));
      pos.set(opts.position);
    },
  };
}

/** Steps with a progress bar and Cancel, for long caption jobs. setStep(i, fraction). */
function stepProgress(steps, label) {
  const stepEls = steps.map((s) => h('li.cap-step', h('span.cap-step-icon', { 'aria-hidden': 'true' }), h('span', s)));
  const bar = h('div.cap-bar', { role: 'progressbar', 'aria-label': `${label} progress`, 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': '0' }, h('div.cap-bar-fill'));
  const cancel = h('button.btn.small', { type: 'button' }, 'Cancel');
  const el = h('div.cap-progress', { hidden: true, role: 'group', 'aria-label': label }, h('ol.cap-steps', stepEls), bar, h('div.cap-progress-foot', cancel));
  const setStep = (i, frac = 0) => {
    stepEls.forEach((li, j) => {
      li.dataset.state = j < i ? 'done' : j === i ? 'active' : 'todo';
      li.querySelector('.cap-step-icon').replaceChildren(j < i ? icon('check', 12) : j === i ? h('span.spinner.small') : '');
    });
    const pct = Math.round(((i + Math.min(1, frac)) / steps.length) * 100);
    bar.setAttribute('aria-valuenow', String(pct));
    bar.firstChild.style.width = `${pct}%`;
  };
  return { el, cancel, setStep };
}

function autoPanel(ctx, opts, save) {
  return createAutoPanel(ctx, opts, save, {
    editingContext, CONTEXT_CHANGED, askReplace, applyCaptions, styleControls, stepProgress, clampWords, resolvePreset,
  });
}

const fieldSizing = typeof CSS !== 'undefined' && CSS.supports?.('field-sizing', 'content');

/** Grow a caption textarea to its content (CSS field-sizing where supported). */
function fit(ta) {
  if (fieldSizing || !ta.isConnected) return;
  ta.style.height = 'auto';
  ta.style.height = `${ta.scrollHeight + 2}px`;
}

function listPanel(ctx, opts) {
  const { store, actions } = ctx;
  const addBtn = h('button.btn.primary.small', { type: 'button' }, icon('plus', 14), 'Add caption');
  addBtn.addEventListener('click', addCaption);
  const list = h('div.cap-list', { role: 'list', 'aria-label': 'Captions' });
  const body = h('div.cap-list-body');
  let disposed = false;
  const markBtn = h('button.btn.small', { type: 'button', 'aria-haspopup': 'menu' }, icon('highlighter', 14), 'Highlight', icon('chevronDown', 12));
  markBtn.addEventListener('click', () => showMenu(markBtn, [
    { label: 'Highlight key words', icon: 'highlighter', onSelect: () => highlightKeywords(ctx) },
    { label: 'Clear highlights', icon: 'close', onSelect: () => clearHighlights(ctx) },
  ], { label: 'Highlight words' }));
  const findBtn = h('button.icon-btn.small', { type: 'button', 'aria-label': 'Find and replace', 'data-tip': 'Find and replace' }, icon('search', 14));
  findBtn.addEventListener('click', () => import('../find-replace.js').then((m) => m.openFindReplace(ctx)));
  const el = h('div.cap-list-panel', h('div.cap-list-tools', addBtn, markBtn, findBtn), body);
  let sig = '';
  let rows = new Map(); // clip id -> { row, text, time }

  function addCaption() {
    const preset = TEXT_PRESETS.find((p) => p.id === opts.preset) || TEXT_PRESETS[0];
    const start = store.time;
    const clip = makeClip('text', { start, duration: 2 * US, text: 'Caption', style: { ...DEFAULT_TEXT_STYLE, ...preset.style }, preset: preset.id, caption: true });
    clip.transform.y = CAPTION_POSITIONS[opts.position] ?? CAPTION_POSITIONS.bottom;
    // Prefer the track that already holds captions.
    const host = store.project.tracks.find((t) => !t.locked && t.clips.some(isCaption) && T.trackFree(t, start, start + clip.duration));
    const ok = store.update('Add caption', (p) => {
      T.addClip(p, clip, { trackId: host?.id });
    });
    if (!ok) return;
    store.select(clip.id);
    announce('Caption added');
    render();
    const r = rows.get(clip.id);
    r?.text.focus();
    r?.text.select();
  }

  function edit(id, value) {
    actions.editClip(id, 'Edit caption', (c) => {
      c.text = value;
    }, { coalesce: `caption-${id}` });
  }

  function remove(id) {
    const ok = store.update('Delete caption', (p) => {
      const f = T.findClip(p, id);
      if (!f || f.track.locked) return false;
      f.track.clips.splice(f.index, 1);
    });
    if (ok === false) toast('Unlock the caption track to delete.', { kind: 'info' });
    else announce('Caption deleted');
    return ok !== false;
  }

  function mergeNext(id) {
    const all = captionClips(store.project);
    const i = all.findIndex((c) => c.id === id);
    const next = all[i + 1];
    if (!next) return;
    const ok = store.update('Merge captions', (p) => {
      const a = T.findClip(p, id);
      const b = T.findClip(p, next.id);
      if (!a || !b || a.track.locked || b.track.locked) return false;
      // Join as one sentence, then wrap again for the caption's style.
      const joined = `${a.clip.text} ${b.clip.text}`.replace(/\s+/g, ' ').trim();
      a.clip.text = wrapCaption(joined, lineCharsFor({ style: a.clip.style }, p.settings.width));
      a.clip.duration = Math.max(T.clipEnd(a.clip), T.clipEnd(b.clip)) - a.clip.start;
      b.track.clips = b.track.clips.filter((c) => c.id !== b.clip.id);
    });
    if (ok) announce('Captions merged');
    else toast('Unlock the caption track to merge.', { kind: 'info' });
  }

  function makeRow(c, i, all) {
    const label = shortTime(c.start);
    const time = h('button.cap-time', { type: 'button', 'aria-label': `Go to caption at ${label}` }, label);
    const text = h('textarea.cap-text', { rows: 1, 'aria-label': `Caption at ${label}`, spellcheck: true });
    text.value = c.text;
    applyTextDir(text, c.text);
    const merge = h('button.icon-btn.small', { type: 'button', 'aria-label': 'Merge with next caption', 'data-tip': 'Merge with next', disabled: i === all.length - 1 }, icon('link', 14));
    const del = h('button.icon-btn.small', { type: 'button', 'aria-label': 'Delete caption', 'data-tip': 'Delete' }, icon('trash', 14));
    const goTo = () => {
      store.seek(c.start);
      if (!store.selection.has(c.id) || store.selection.size !== 1) store.select(c.id);
    };
    time.addEventListener('click', goTo);
    text.addEventListener('focus', goTo);
    text.addEventListener('input', () => {
      applyTextDir(text, text.value);
      fit(text);
      edit(c.id, text.value);
    });
    text.addEventListener('blur', () => store.seal());
    text.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      // Enter moves to the next caption; Shift+Enter adds a line break.
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        const ids = [...rows.keys()];
        const nextId = ids[ids.indexOf(c.id) + 1];
        if (nextId) rows.get(nextId).text.focus();
        else text.blur();
      }
    });
    merge.addEventListener('click', () => mergeNext(c.id));
    del.addEventListener('click', () => {
      const ids = [...rows.keys()];
      const neighbor = ids[ids.indexOf(c.id) + 1] || ids[ids.indexOf(c.id) - 1];
      if (remove(c.id)) rows.get(neighbor)?.text.focus({ preventScroll: true });
    });
    const row = h('div.cap-row', { role: 'listitem', 'data-id': c.id }, time, text, h('div.cap-row-actions', merge, del));
    return { row, text, time };
  }

  function render() {
    const all = captionClips(store.project);
    const nextSig = all.map((c) => `${c.id}:${c.start}:${c.duration}`).join('|');
    if (nextSig !== sig) {
      sig = nextSig;
      const focused = document.activeElement?.closest?.('.cap-row')?.dataset.id;
      const caret = document.activeElement?.selectionStart;
      rows = new Map();
      list.replaceChildren(...all.map((c, i) => {
        const r = makeRow(c, i, all);
        rows.set(c.id, r);
        return r.row;
      }));
      if (!all.length) {
        const cta = h('button.btn.primary', { type: 'button' }, icon('plus', 16), 'Add caption');
        cta.addEventListener('click', addCaption);
        body.replaceChildren(emptyState('captions', 'No captions yet', 'Generate captions from speech, import a subtitle file, or add captions one by one.', cta));
      } else if (list.parentNode !== body) body.replaceChildren(list);
      const r = focused && rows.get(focused);
      for (const x of rows.values()) fit(x.text);
      if (r) {
        r.text.focus({ preventScroll: true });
        if (caret !== undefined) r.text.setSelectionRange(caret, caret);
      }
    } else {
      for (const c of all) {
        const r = rows.get(c.id);
        if (r && document.activeElement !== r.text && r.text.value !== c.text) {
          r.text.value = c.text;
          applyTextDir(r.text, c.text);
          fit(r.text);
        }
      }
    }
    marks();
  }

  let current = null;
  function marks() {
    const t = store.time;
    let now = null;
    // One pass over the clips, not a search of the whole project per caption: this runs on
    // every edit, and on every playhead move while it is between captions.
    const clips = new Map();
    for (const track of store.project.tracks) for (const c of track.clips) if (rows.has(c.id)) clips.set(c.id, c);
    for (const [id, r] of rows) {
      r.row.classList.toggle('selected', store.selection.has(id));
      const c = clips.get(id);
      if (c && t >= c.start && t < T.clipEnd(c)) now = id;
    }
    if (now !== current) {
      rows.get(current)?.row.classList.remove('current');
      current = now;
      const r = rows.get(now);
      r?.row.classList.add('current');
      // Follow playback without stealing focus.
      if (r && ctx.player?.playing) r.row.scrollIntoView({ block: 'nearest' });
    }
  }

  function timeMark() {
    const t = store.time;
    const r = current && rows.get(current);
    const f = current && T.findClip(store.project, current);
    if (r && f && t >= f.clip.start && t < T.clipEnd(f.clip)) return;
    marks();
  }

  const offs = [
    store.on('change', render),
    store.on('select', marks),
    store.on('time', timeMark),
  ];
  render();
  return { el, render, dispose() {
    disposed = true;
    offs.forEach((off) => off());
  } };
}

/** Mark the key words of every caption locally (drawn in the caption's highlight color). */
export async function highlightKeywords(ctx) {
  const { store } = ctx;
  const clips = captionClips(store.project);
  if (!clips.length) {
    toast('There are no captions yet.', { kind: 'info' });
    return;
  }
  const source = editingContext(store);
  const sent = new Map(clips.map((c) => [c.id, c.text]));
  const picks = clips.map((c) => pickKeywords(c.text));
  if (editingContext(store) !== source) return;
  const byId = new Map(clips.map((c, i) => [c.id, picks[i]]));
  let n = 0;
  store.update('Highlight key words', (p) => {
    for (const t of p.tracks) for (const c of t.clips) {
      const m = byId.get(c.id);
      if (!m || t.locked || c.text !== sent.get(c.id)) continue;
      if (m.length) c.marks = m;
      else delete c.marks;
      n += m.length;
    }
  }, { structural: false });
  announce(`${n} word${n === 1 ? '' : 's'} highlighted`);
  toast(n ? `Highlighted ${n} word${n === 1 ? '' : 's'}. Change the color with Highlight color in the Text tab.` : 'No key words stood out.', { kind: n ? 'success' : 'info' });
}

function clearHighlights(ctx) {
  const ok = ctx.store.update('Clear highlights', (p) => {
    let any = false;
    for (const t of p.tracks) for (const c of t.clips) {
      if (isCaption(c) && c.marks && !t.locked) {
        delete c.marks;
        any = true;
      }
    }
    return any;
  }, { structural: false });
  if (ok) announce('Highlights cleared');
}

/** Caption looks: click one to restyle every caption (and the ones made next). */
function stylesPanel(ctx, opts, save) {
  const { store } = ctx;
  const hint = h('p.asset-hint', { role: 'status' });
  const tiles = new Map();
  const apply = (look) => {
    opts.captionStyle = look.id;
    save();
    const n = captionClips(store.project).length;
    if (n) {
      store.update(`Caption style: ${look.label}`, (p) => {
        for (const t of p.tracks) for (const c of t.clips) if (isCaption(c) && !t.locked) applyCaptionStyle(c, look, DEFAULT_TEXT_STYLE, p.settings.width);
      }, { structural: false });
    }
    announce(n ? `${look.label} applied to ${n} caption${n === 1 ? '' : 's'}` : `${look.label} will be used for new captions`);
    sync();
  };
  const grid = tileGrid(CAPTION_STYLES.map((look) => {
    const sample = { text: look.sample, style: { ...(TEXT_PRESETS.find((p) => p.id === look.preset)?.style || {}), ...look.style }, marks: [0] };
    const canvas = lookCanvas(sample);
    const t = tile({ label: look.label, preview: canvas, onAdd: () => apply(look), addLabel: `Use the ${look.label} caption style` });
    const anim = look.loop || look.in;
    if (anim) hoverAnimateLook(t, canvas, sample, anim, look.loop ? 'loop' : 'in');
    tiles.set(look.id, t);
    return t;
  }), { label: 'Caption styles' });
  const el = h('div.cap-form', hint, grid);
  function sync() {
    const n = captionClips(store.project).length;
    hint.textContent = n
      ? `Click a style to restyle all ${n} caption${n === 1 ? '' : 's'}. Positions, timing and highlighted words stay.`
      : 'Pick a style for the captions you generate or import next.';
    for (const [id, t] of tiles) t.classList.toggle('selected', id === opts.captionStyle);
  }
  return { el, sync };
}

export function captionsTab(ctx) {
  const opts = { ...DEFAULT_OPTS, ...(prefs().captionOpts || {}) };
  const save = () => setPref('captionOpts', { ...opts });
  const panels = {};
  let activeCat = null;
  let captionJob = null, disposed = false;
  function cancelCaptionJob() {
    if (!captionJob) return;
    const task = captionJob;
    captionJob = null;
    task.off();
    task.controller.abort();
  }
  function applyTranscriptCaptions(cues, mode) {
    const n = applyCaptions(ctx, cues, { mode, preset: opts.preset, position: opts.position, font: opts.font, fontWeight: opts.fontWeight, fontSize: opts.fontSize, label: 'Captions from transcript', captionStyle: opts.captionStyle });
    toast(`Added ${n} caption${n === 1 ? '' : 's'}.`, { kind: 'success' });
  }
  async function captionsFromTranscript(cues) {
    if (captionJob || disposed) return;
    // Without a replacement choice, apply synchronously in the invoking context.
    if (!ctx.store.project.tracks.some((t) => t.clips.some(isCaption))) {
      applyTranscriptCaptions(cues, 'keep');
      return;
    }
    const task = { controller: new AbortController(), source: editingContext(ctx.store) };
    captionJob = task;
    task.off = ctx.store.on('change', () => {
      if (editingContext(ctx.store) === task.source) return;
      cancelCaptionJob();
      toast(CONTEXT_CHANGED, { kind: 'info' });
    });
    try {
      const mode = await askReplace(ctx.store, { signal: task.controller.signal });
      if (!mode || disposed || captionJob !== task || task.controller.signal.aborted || editingContext(ctx.store) !== task.source) return;
      applyTranscriptCaptions(cues, mode);
    } finally {
      if (captionJob === task) cancelCaptionJob();
    }
  }
  const make = {
    auto: () => autoPanel(ctx, opts, save),
    transcript: () => transcriptPanel(ctx, opts, save, { onCaptions: captionsFromTranscript }),
    list: () => listPanel(ctx, opts),
    styles: () => stylesPanel(ctx, opts, save),
  };
  const layout = tabLayout({
    title: 'Captions',
    search: false,
    categories: [
      { id: 'auto', label: 'Generate' },
      { id: 'transcript', label: 'Transcript' },
      { id: 'list', label: 'Captions' },
      { id: 'styles', label: 'Styles' },
    ],
    render(cat) {
      if (activeCat && activeCat !== cat) panels[activeCat]?.onHide?.();
      activeCat = cat;
      const p = (panels[cat] ||= make[cat]());
      p.sync?.();
      return p.el;
    },
  });
  layout.el.classList.add('wrap-cats');
  return {
    el: layout.el,
    dispose() {
      disposed = true;
      cancelCaptionJob();
      for (const p of Object.values(panels)) p.dispose?.();
    },
  };
}
