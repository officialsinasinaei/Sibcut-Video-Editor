/**
 * Captions list sub-panel: editable caption rows, merge/delete, add caption,
 * keyword highlighting, and playhead follow/selection sync.
 */
import { h, announce } from '../../lib/dom.js';
import { icon } from '../../lib/icons.js';
import { US } from '../../lib/time.js';
import { makeClip, DEFAULT_TEXT_STYLE } from '../../model/project.js';
import { TEXT_PRESETS } from '../../model/catalog.js';
import * as T from '../../model/timeline.js';
import { emptyState } from './common.js';
import { toast } from '../dialog.js';
import { showMenu } from '../menu.js';
import { CAPTION_POSITIONS, lineCharsFor, wrapCaption } from '../../media/transcribe.js';
import { pickKeywords } from '../../model/text-marks.js';
import { applyTextDir } from '../../engine/text-layout.js';

export const isCaption = (c) => c.type === 'text' && c.caption;

export function captionClips(project) {
  const out = [];
  for (const t of project.tracks) for (const c of t.clips) if (isCaption(c)) out.push(c);
  return out.sort((a, b) => a.start - b.start);
}

/** "0:03.5": captions are often shorter than a second, so tenths matter. */
function shortTime(t) {
  const s = Math.max(0, Math.floor(t / 100_000) / 10);
  const m = Math.floor(s / 60);
  return `${m}:${(s - m * 60).toFixed(1).padStart(4, '0')}`;
}

const fieldSizing = typeof CSS !== 'undefined' && CSS.supports?.('field-sizing', 'content');

/** Grow a caption textarea to its content (CSS field-sizing where supported). */
function fit(ta) {
  if (fieldSizing || !ta.isConnected) return;
  ta.style.height = 'auto';
  ta.style.height = `${ta.scrollHeight + 2}px`;
}

/** Mark the key words of every caption locally (drawn in the caption's highlight color). */
export async function highlightKeywords(ctx, editingContext) {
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

export function createListPanel(ctx, opts, { editingContext }) {
  const { store, actions } = ctx;
  const addBtn = h('button.btn.primary.small', { type: 'button' }, icon('plus', 14), 'Add caption');
  addBtn.addEventListener('click', addCaption);
  const list = h('div.cap-list', { role: 'list', 'aria-label': 'Captions' });
  const body = h('div.cap-list-body');
  const markBtn = h('button.btn.small', { type: 'button', 'aria-haspopup': 'menu' }, icon('highlighter', 14), 'Highlight', icon('chevronDown', 12));
  markBtn.addEventListener('click', () => showMenu(markBtn, [
    { label: 'Highlight key words', icon: 'highlighter', onSelect: () => highlightKeywords(ctx, editingContext) },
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
  return {
    el,
    render,
    dispose() {
      offs.forEach((off) => off());
    },
  };
}
