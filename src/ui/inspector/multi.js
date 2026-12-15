/**
 * Several clips selected: a summary plus the properties every selected
 * clip that has them can share (opacity, volume), and Delete.
 */
import { h } from '../../lib/dom.js';
import { icon } from '../../lib/icons.js';
import { sliderField } from '../controls.js';
import { createFontPicker, createWeightPicker } from '../font-picker.js';
import { styleWeight } from '../../model/catalog.js';
import { closestFontWeight } from '../../engine/font-registry.js';
import { DEFAULT_TEXT_STYLE } from '../../model/project.js';
import { toast } from '../dialog.js';
import { createScope, propSection } from './common.js';
import { DB_MIN, DB_MAX, gainToDb, dbToGain } from './audio.js';

const TYPE_NAMES = { video: 'video', image: 'image', audio: 'audio', text: 'text', sticker: 'graphic', effect: 'effect', filter: 'filter', adjust: 'color layer' };

export function multiView(ctx) {
  const { store, actions } = ctx;
  const scope = createScope();
  // One pass over the tracks, in selection order: a search per id is quadratic with thousands selected.
  const clips = () => {
    const sel = store.selection;
    const found = new Map();
    for (const t of store.project.tracks) for (const c of t.clips) if (sel.has(c.id)) found.set(c.id, c);
    const out = [];
    for (const id of sel) if (found.has(id)) out.push(found.get(id));
    return out;
  };
  /** The first selected clip that passes test. */
  const first = (test) => clips().find(test) || null;
  const list = clips();
  const counts = {};
  for (const c of list) counts[c.type] = (counts[c.type] || 0) + 1;
  const breakdown = Object.entries(counts).map(([t, n]) => `${n} ${TYPE_NAMES[t] || t}`).join(', ');

  const fields = [];
  const withOpacity = list.filter((c) => 'opacity' in c);
  if (withOpacity.length) {
    const f = sliderField({
      label: 'Opacity',
      min: 0,
      max: 100,
      value: Math.round(withOpacity[0].opacity * 100),
      onInput: (v, final) => {
        actions.editSelected('Opacity', (c) => {
          if (!('opacity' in c)) return false;
          c.opacity = v / 100;
          if (c.keyframes) delete c.keyframes.opacity;
        }, { coalesce: 'multi-opacity' });
        if (final) store.seal();
      },
    });
    f.el.querySelector('.num-input')?.after(h('span.num-unit', { 'aria-hidden': 'true' }, '%'));
    scope.bind(() => {
      const c = first((x) => 'opacity' in x);
      if (c) f.set(Math.round(c.opacity * 100));
    });
    fields.push(f.el);
  }
  const withVolume = list.filter((c) => 'volume' in c);
  if (withVolume.length) {
    const f = sliderField({
      label: 'Volume',
      min: DB_MIN,
      max: DB_MAX,
      step: 0.1,
      value: gainToDb(withVolume[0].volume),
      onInput: (v, final) => {
        actions.editSelected('Volume', (c) => {
          if (!('volume' in c)) return false;
          c.volume = dbToGain(v);
          if (c.keyframes) delete c.keyframes.volume;
        }, { coalesce: 'multi-volume' });
        if (final) store.seal();
      },
    });
    f.el.querySelector('.num-input')?.after(h('span.num-unit', { 'aria-hidden': 'true' }, 'dB'));
    scope.bind(() => {
      const c = first((x) => 'volume' in x);
      if (c) f.set(gainToDb(c.volume));
    });
    fields.push(f.el);
  }
  const withTextStyle = list.filter((c) => c.type === 'text' && c.style);
  if (withTextStyle.length) {
    const font = createFontPicker({
      label: 'Font',
      project: () => store.project,
      value: withTextStyle[0].style.font || DEFAULT_TEXT_STYLE.font,
      onChange: (v) => {
        actions.editSelected('Font', (c) => {
          if (c.type !== 'text' || !c.style) return false;
          c.style.font = v;
          const w = closestFontWeight(styleWeight(c.style), v);
          c.style.weight = w;
          c.style.bold = w >= 700;
        });
      },
    });
    const weight = createWeightPicker({
      label: 'Weight',
      font: () => first((x) => x.type === 'text' && x.style)?.style.font || DEFAULT_TEXT_STYLE.font,
      value: () => {
        const c = first((x) => x.type === 'text' && x.style);
        return c ? styleWeight(c.style) : 400;
      },
      onChange: (w) => {
        actions.editSelected('Font weight', (c) => {
          if (c.type !== 'text' || !c.style) return false;
          c.style.weight = w;
          c.style.bold = w >= 700;
        });
      },
    });
    scope.bind(() => {
      const c = first((x) => x.type === 'text' && x.style);
      if (c) font.set(c.style.font || DEFAULT_TEXT_STYLE.font);
      weight.sync();
    });
    fields.push(font.el, weight.el);

    const size = sliderField({
      label: 'Font size',
      min: 12,
      max: 200,
      value: Math.round(withTextStyle[0].style.size || DEFAULT_TEXT_STYLE.size),
      onInput: (v, final) => {
        actions.editSelected('Font size', (c) => {
          if (c.type !== 'text' || !c.style) return false;
          c.style.size = v;
          if (c.keyframes) delete c.keyframes.size;
        }, { coalesce: 'multi-font-size' });
        if (final) store.seal();
      },
    });
    size.el.querySelector('.num-input')?.after(h('span.num-unit', { 'aria-hidden': 'true' }, 'px'));
    scope.bind(() => {
      const c = first((x) => x.type === 'text' && x.style);
      if (c) size.set(Math.round(c.style.size || DEFAULT_TEXT_STYLE.size));
    });
    fields.push(size.el);
  }
  const withTransform = list.filter((c) => c.transform);
  if (withTransform.length) {
    const axes = [
      { axis: 'x', label: 'Position X', sign: 1, dim: () => store.project.settings.width },
      { axis: 'y', label: 'Position Y', sign: -1, dim: () => store.project.settings.height },
    ];
    for (const { axis, label, sign, dim } of axes) {
      const f = sliderField({
        label,
        min: -dim(),
        max: dim(),
        value: Math.round(sign * (withTransform[0].transform[axis] || 0) * dim()),
        onInput: (v, final) => {
          actions.editSelected('Move', (c) => {
            if (!c.transform) return false;
            c.transform[axis] = (sign * v) / dim();
            if (c.keyframes) delete c.keyframes[axis];
          }, { coalesce: `multi-${axis}` });
          if (final) store.seal();
        },
      });
      f.el.classList.add('centered');
      f.el.querySelector('.num-input')?.after(h('span.num-unit', { 'aria-hidden': 'true' }, 'px'));
      const range = f.el.querySelector('input[type=range]');
      scope.bind(() => {
        const d = dim();
        if (range) {
          range.min = String(-d);
          range.max = String(d);
        }
        const c = first((x) => x.transform);
        if (c) f.set(Math.round(sign * (c.transform[axis] || 0) * d));
      });
      fields.push(f.el);
    }
  }
  const selectedCaptions = list.filter((c) => c.type === 'text' && c.caption);
  const closeGaps = selectedCaptions.length >= 2 ? h('button.btn.small', { type: 'button' }, 'Close subtitle gaps') : null;
  if (closeGaps) {
    closeGaps.addEventListener('click', () => {
      const sel = store.selection;
      let closed = 0;
      store.update('Close subtitle gaps', (proj) => {
        for (const t of proj.tracks) {
          if (t.locked) continue;
          const caps = t.clips.filter((c) => sel.has(c.id) && c.type === 'text' && c.caption).sort((a, b) => a.start - b.start);
          if (caps.length < 2) continue;
          const unselected = t.clips.filter((c) => !sel.has(c.id));
          let cursor = caps[0].start + caps[0].duration;
          for (let i = 1; i < caps.length; i++) {
            const cur = caps[i];
            if (cur.start > cursor) {
              const blockerEnd = unselected
                .filter((u) => u.start + u.duration <= cur.start)
                .reduce((maxEnd, u) => Math.max(maxEnd, u.start + u.duration), 0);
              const nextStart = Math.max(cursor, blockerEnd);
              if (nextStart < cur.start) {
                cur.start = nextStart;
                closed++;
              }
            }
            cursor = Math.max(cursor, cur.start + cur.duration);
          }
        }
      });
      toast(closed ? `Closed ${closed} subtitle gap${closed === 1 ? '' : 's'}.` : 'No gaps between selected subtitles.', { kind: closed ? 'success' : 'info' });
    });
  }
  const resetPos = withTransform.length ? h('button.btn.small', { type: 'button' }, icon('rotateLeft', 14), 'Reset position') : null;
  if (resetPos) {
    resetPos.addEventListener('click', () => {
      actions.editSelected('Reset position', (c) => {
        if (!c.transform) return false;
        c.transform.x = 0;
        c.transform.y = 0;
        if (c.keyframes) {
          delete c.keyframes.x;
          delete c.keyframes.y;
        }
      });
    });
  }
  const del = h('button.btn.small.danger', { type: 'button' }, icon('trash', 14), `Delete ${list.length} clips`);
  del.addEventListener('click', () => actions.deleteSelected());

  const el = h('div.multi-view',
    h('div.multi-summary', icon('layers', 20), h('div', h('p.multi-count', `${list.length} clips selected`), h('p.muted', breakdown))),
    fields.length ? propSection('Shared settings', [...fields, h('p.insp-empty', 'Changes apply to every selected clip and replace their keyframes for that setting.')]) : null,
    h('div.insp-actions', resetPos, closeGaps, del),
  );
  return { el, scope };
}
