/**
 * Several clips selected: a summary plus the properties every selected
 * clip that has them can share (opacity, volume, typography, position,
 * fill/color, animation, effects), and Delete.
 */
import { h, announce } from '../../lib/dom.js';
import { icon } from '../../lib/icons.js';
import { US } from '../../lib/time.js';
import { sliderField, colorField } from '../controls.js';
import { createFontPicker, createWeightPicker } from '../font-picker.js';
import { styleWeight, ANIMATIONS, EFFECTS, EFFECT_CATEGORIES } from '../../model/catalog.js';
import { closestFontWeight } from '../../engine/font-registry.js';
import { DEFAULT_TEXT_STYLE } from '../../model/project.js';
import { dropColorKeys } from '../../model/text-style.js';
import { resetContentTiming } from '../../model/inherited-motion.js';
import { MAX_CLIP_EFFECTS, canHaveEffects, addClipEffect, clearClipEffects, removeClipEffect, setClipEffectOn } from '../../model/clip-effects.js';
import { STACKED_REVEAL_PRESET, applyStackedReveal } from '../../model/subtitle-stack.js';
import { moveClipsToTop } from '../../model/timeline.js';
import { defaultLength } from '../preferences-dialog.js';
import { toast } from '../dialog.js';
import { createScope, propSection, row, tabSet, uidFor } from './common.js';
import { DB_MIN, DB_MAX, gainToDb, dbToGain } from './audio.js';
import { animKey, maxAnimDuration } from './animation.js';
import { favoriteColorsRow } from './favorite-colors.js';

const TYPE_NAMES = { video: 'video', image: 'image', audio: 'audio', text: 'text', sticker: 'graphic', effect: 'effect', filter: 'filter', adjust: 'color layer' };
const ANIM_KINDS = [
  { id: 'in', label: 'In' },
  { id: 'out', label: 'Out' },
  { id: 'loop', label: 'Loop' },
];
const effectLabel = (id) => EFFECTS.find((e) => e.id === id)?.label || id;

const syncPct = (input) => {
  const min = Number(input.min);
  const max = Number(input.max);
  input.style.setProperty('--pct', `${((Number(input.value) - min) / (max - min || 1)) * 100}%`);
};

function sharedValue(items, read) {
  if (!items.length) return { value: undefined, mixed: false };
  const firstVal = read(items[0]);
  for (let i = 1; i < items.length; i++) {
    if (read(items[i]) !== firstVal) return { value: firstVal, mixed: true };
  }
  return { value: firstVal, mixed: false };
}

function attachMixedBadge(fieldEl) {
  const badge = h('span.mixed-badge', { hidden: true }, 'Mixed');
  const label = fieldEl.querySelector('.field-label');
  if (label) label.after(badge);
  else fieldEl.append(badge);
  return (on) => {
    badge.hidden = !on;
    fieldEl.classList.toggle('is-mixed', Boolean(on));
  };
}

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
    const readOpacity = (x) => Math.round(x.opacity * 100);
    const f = sliderField({
      label: 'Opacity',
      min: 0,
      max: 100,
      unit: '%',
      resetTo: 100,
      value: readOpacity(withOpacity[0]),
      onInput: (v, final) => {
        actions.editSelected('Opacity', (c) => {
          if (!('opacity' in c)) return false;
          c.opacity = v / 100;
          if (c.keyframes) delete c.keyframes.opacity;
        }, { coalesce: 'multi-opacity' });
        if (final) store.seal();
      },
    });
    const syncOp = () => {
      const items = clips().filter((x) => 'opacity' in x);
      if (!items.length) return;
      const s = sharedValue(items, readOpacity);
      f.set(s.value);
      f.setMixed(s.mixed);
    };
    syncOp();
    scope.bind(syncOp);
    fields.push(f.el);
  }
  const withVolume = list.filter((c) => 'volume' in c);
  if (withVolume.length) {
    const readVol = (x) => gainToDb(x.volume);
    const f = sliderField({
      label: 'Volume',
      min: DB_MIN,
      max: DB_MAX,
      step: 0.1,
      unit: 'dB',
      resetTo: 0,
      value: readVol(withVolume[0]),
      onInput: (v, final) => {
        actions.editSelected('Volume', (c) => {
          if (!('volume' in c)) return false;
          c.volume = dbToGain(v);
          if (c.keyframes) delete c.keyframes.volume;
        }, { coalesce: 'multi-volume' });
        if (final) store.seal();
      },
    });
    const syncVol = () => {
      const items = clips().filter((x) => 'volume' in x);
      if (!items.length) return;
      const s = sharedValue(items, readVol);
      f.set(s.value);
      f.setMixed(s.mixed);
    };
    syncVol();
    scope.bind(syncVol);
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
    const setFontMixed = attachMixedBadge(font.el);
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
    const setWeightMixed = attachMixedBadge(weight.el);
    const syncTextPickers = () => {
      const items = clips().filter((x) => x.type === 'text' && x.style);
      if (items.length) {
        const fs = sharedValue(items, (x) => x.style.font || DEFAULT_TEXT_STYLE.font);
        font.set(fs.value);
        setFontMixed(fs.mixed);
        const ws = sharedValue(items, (x) => styleWeight(x.style));
        setWeightMixed(ws.mixed);
      }
      weight.sync();
    };
    syncTextPickers();
    scope.bind(syncTextPickers);
    fields.push(font.el, weight.el);

    const readSize = (x) => Math.round(x.style.size || DEFAULT_TEXT_STYLE.size);
    const size = sliderField({
      label: 'Font size',
      min: 4,
      max: 300,
      unit: 'px',
      value: readSize(withTextStyle[0]),
      onInput: (v, final) => {
        actions.editSelected('Font size', (c) => {
          if (c.type !== 'text' || !c.style) return false;
          c.style.size = v;
          if (c.keyframes) delete c.keyframes.size;
        }, { coalesce: 'multi-font-size' });
        if (final) store.seal();
      },
    });
    size.setLimits(4, 600);
    const syncSize = () => {
      const items = clips().filter((x) => x.type === 'text' && x.style);
      if (!items.length) return;
      const s = sharedValue(items, readSize);
      size.set(s.value);
      size.setMixed(s.mixed);
    };
    syncSize();
    scope.bind(syncSize);
    fields.push(size.el);
  }
  const withTransform = list.filter((c) => c.transform);
  if (withTransform.length) {
    const axes = [
      { axis: 'x', label: 'Position X', sign: 1, dim: () => store.project.settings.width },
      { axis: 'y', label: 'Position Y', sign: -1, dim: () => store.project.settings.height },
    ];
    for (const { axis, label, sign, dim } of axes) {
      const readAxis = (x, d = dim()) => Math.round(sign * (x.transform[axis] || 0) * d);
      const f = sliderField({
        label,
        min: -dim(),
        max: dim(),
        unit: 'px',
        resetTo: 0,
        value: readAxis(withTransform[0]),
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
      const range = f.el.querySelector('input[type=range]');
      const syncAxis = () => {
        const d = dim();
        if (range) {
          range.min = String(-d);
          range.max = String(d);
        }
        const items = clips().filter((x) => x.transform);
        if (items.length) {
          const s = sharedValue(items, (x) => readAxis(x, d));
          f.set(s.value);
          f.setMixed(s.mixed);
        }
        if (range) syncPct(range);
      };
      syncAxis();
      scope.bind(syncAxis);
      fields.push(f.el);
    }
  }
  const selectedTextClips = list.filter((c) => c.type === 'text');
  const moveTopBtn = selectedTextClips.length >= 2
    ? h('button.btn.small', { type: 'button', 'data-tip': 'Move selected subtitles onto a new track above all video layers' }, icon('arrowUp', 14), 'Move to top')
    : null;
  if (moveTopBtn) {
    moveTopBtn.addEventListener('click', () => {
      let moved = 0;
      store.update('Move subtitles to top', (proj) => {
        moved = moveClipsToTop(proj, store.selection);
        if (!moved) return false;
      });
      if (moved) {
        const msg = `Moved ${moved} clip${moved === 1 ? '' : 's'} to top above video.`;
        toast(msg, { kind: 'success' });
        announce(msg);
      } else {
        toast('Selected clips are already on top.', { kind: 'info' });
      }
    });
  }
  const presetsSection = (() => {
    if (selectedTextClips.length < 2) return null;
    const descId = uidFor('preset-desc');
    const presetBtn = h('button.multi-preset-card', { type: 'button', 'aria-describedby': descId },
      h('span.multi-preset-icon', { 'aria-hidden': 'true' }, icon('layers', 16)),
      h('span.multi-preset-body',
        h('span.multi-preset-title', STACKED_REVEAL_PRESET.label),
        h('span.multi-preset-sub', { id: descId }, 'Doran 109 · Black · Rise → Slide right'),
      ),
    );
    presetBtn.addEventListener('click', () => {
      let res = null;
      store.update(`Apply ${STACKED_REVEAL_PRESET.label} preset`, (proj) => {
        res = applyStackedReveal(proj, store.selection);
        if (!res.applied) return false;
      });
      if (res?.applied) {
        const lockNote = res.skippedLocked ? ` (${res.skippedLocked} locked skipped)` : '';
        const msg = `Stacked ${res.applied} subtitle${res.applied === 1 ? '' : 's'} (${STACKED_REVEAL_PRESET.font} ${STACKED_REVEAL_PRESET.size} Black)${lockNote}.`;
        toast(msg, { kind: 'success' });
        announce(msg);
        scope.update();
      } else {
        const msg = res?.skippedLocked
          ? 'Unlock at least 2 text clips to apply Stacked reveal.'
          : 'Select at least 2 text clips to apply Stacked reveal.';
        toast(msg, { kind: 'info' });
        announce(msg);
      }
    });
    return propSection('Presets', [presetBtn]);
  })();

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

  const fillSection = (() => {
    if (!withTextStyle.length) return null;
    const applyColor = (hex, final = true) => {
      const lower = String(hex || '').toLowerCase();
      actions.editSelected('Fill color', (c) => {
        if (c.type !== 'text' || !c.style) return false;
        c.style.color = lower;
        if (c.style.fillType && c.style.fillType !== 'solid') c.style.fillType = 'solid';
        dropColorKeys(c);
        if (c.keyframes && !Object.keys(c.keyframes).length) delete c.keyframes;
      }, { coalesce: 'multi-fill-color' });
      if (final) store.seal();
      fav.sync();
    };
    const fillColor = colorField({
      label: 'Fill color',
      value: withTextStyle[0].style.color || DEFAULT_TEXT_STYLE.color,
      onInput: (v, final) => applyColor(v, final),
    });
    const fav = favoriteColorsRow({
      store,
      getColor: () => first((x) => x.type === 'text' && x.style)?.style.color || DEFAULT_TEXT_STYLE.color,
      onPick: (hex) => {
        fillColor.set(hex, true);
        applyColor(hex, true);
      },
    });
    const syncFill = () => {
      const items = clips().filter((x) => x.type === 'text' && x.style);
      if (items.length) {
        const s = sharedValue(items, (x) => (x.style.color || DEFAULT_TEXT_STYLE.color).toLowerCase());
        fillColor.set(s.value);
        fillColor.setMixed(s.mixed);
      }
      fav.sync();
    };
    syncFill();
    scope.bind(syncFill);
    return propSection('Fill / Color', [fillColor.el, fav.el]);
  })();

  const withAnim = list.filter((c) => 'animIn' in c);
  const animSection = (() => {
    if (!withAnim.length) return null;
    const allText = withAnim.every((c) => c.type === 'text');
    let kind = 'in';
    const animOptionsFor = (k) => {
      const all = ANIMATIONS[k].filter((a) => !a.textOnly || allText);
      return allText ? [...all.filter((a) => a.textOnly), ...all.filter((a) => !a.textOnly)] : all;
    };
    const selId = uidFor('multi-anim');
    const animSelect = h('select.select', { id: selId, 'aria-label': 'Animation' });
    const animRow = row('Preset', animSelect, { id: selId });
    const setAnimMixed = attachMixedBadge(animRow);
    const dur = sliderField({
      label: 'Duration',
      min: 0.1,
      max: 5,
      step: 0.1,
      unit: 's',
      value: 0.5,
      onInput: (v, final) => {
        const key = animKey(kind);
        actions.editSelected('Animation duration', (c) => {
          if (!('animIn' in c) || !c[key]) return false;
          resetContentTiming(c, key);
          c[key].duration = Math.round(Math.min(v * US, maxAnimDuration(c, kind)));
        }, { coalesce: `multi-anim-${kind}` });
        if (final) store.seal();
      },
    });
    const durRange = dur.el.querySelector('input[type=range]');

    let shownExtraId = '';
    const populateOptions = (keepId = '') => {
      const opts = animOptionsFor(kind);
      const extra = keepId && !opts.some((a) => a.id === keepId) ? ANIMATIONS[kind].find((a) => a.id === keepId) : null;
      shownExtraId = extra ? extra.id : '';
      animSelect.replaceChildren(
        h('option', { value: '' }, 'None'),
        ...(extra ? [h('option', { value: extra.id }, `${extra.label} (text only)`)] : []),
        ...opts.map((a) => h('option', { value: a.id }, a.label)),
      );
    };

    const syncAnim = () => {
      const key = animKey(kind);
      const compat = clips().filter((c) => 'animIn' in c);
      const active = compat.filter((c) => c[key]);
      const sample = active[0] || compat[0] || null;
      const sampleAnim = sample?.[key] || null;
      const currentId = sampleAnim?.id || '';
      const opts = animOptionsFor(kind);
      const neededExtra = currentId && !opts.some((a) => a.id === currentId) ? currentId : '';
      if (neededExtra !== shownExtraId) populateOptions(neededExtra);
      animSelect.value = currentId;
      const animMixed = sharedValue(compat, (c) => c[key]?.id || '').mixed;
      setAnimMixed(animMixed);
      const def = ANIMATIONS[kind].find((a) => a.id === sampleAnim?.id);
      dur.el.hidden = !active.length || Boolean(def?.whole);
      if (active.length && durRange) {
        const maxUs = active.reduce((m, c) => Math.max(m, maxAnimDuration(c, kind)), 0);
        const maxSec = Math.max(0.1, Math.floor((maxUs / US) * 10) / 10);
        durRange.max = String(Math.min(5, maxSec));
      }
      if (active.length) {
        const readDur = (c) => Math.min(5, Math.max(0.1, Math.round((c[key].duration / US) * 10) / 10));
        const ds = sharedValue(active, readDur);
        const shownUs = active.reduce((m, c) => Math.max(m, c[key].duration), 0);
        dur.set(Math.min(5, Math.max(0.1, Math.round((shownUs / US) * 10) / 10)));
        dur.setMixed(ds.mixed);
      }
      if (durRange) syncPct(durRange);
    };

    const tabs = tabSet({
      label: 'Animation type',
      className: 'subtabs multi-anim-tabs',
      items: ANIM_KINDS,
      value: kind,
      onChange: (next) => {
        kind = next;
        populateOptions();
        syncAnim();
      },
    });

    animSelect.addEventListener('change', () => {
      const animId = animSelect.value || null;
      const key = animKey(kind);
      const defaultDur = kind === 'loop' ? 2 * US : defaultLength.animation();
      actions.editSelected(animId ? 'Add animation' : 'Remove animation', (c) => {
        if (!('animIn' in c)) return false;
        resetContentTiming(c, key);
        if (!animId) {
          c[key] = null;
        } else {
          const baseDur = c[key]?.duration ?? defaultDur;
          const clamped = Math.round(Math.min(baseDur, maxAnimDuration(c, kind)));
          c[key] = { id: animId, duration: clamped };
          if (kind === 'loop') {
            c.animIn = null;
            c.animOut = null;
            resetContentTiming(c, 'animIn');
            resetContentTiming(c, 'animOut');
          } else {
            c.animLoop = null;
            resetContentTiming(c, 'animLoop');
          }
        }
      });
      syncAnim();
    });

    populateOptions();
    syncAnim();
    scope.bind(syncAnim);
    return propSection('Animation', [tabs.list, animRow, dur.el]);
  })();

  const withEffects = list.filter((c) => canHaveEffects(c));
  const fxSection = (() => {
    if (!withEffects.length) return null;
    const addSel = h('select.select.clipfx-add', { 'aria-label': 'Add effect to selected clips' },
      h('option', { value: '' }, 'Add effect…'),
      EFFECT_CATEGORIES.map((g) => h('optgroup', { label: g.label }, EFFECTS.filter((e) => e.cat === g.id).map((e) => h('option', { value: e.id }, e.label)))),
    );
    const removeAllBtn = h('button.btn.small', { type: 'button' }, icon('trash', 14), 'Remove all');
    const fxList = h('div.multi-fx-list', { role: 'list', 'aria-label': 'Shared effects' });

    addSel.addEventListener('change', () => {
      const fxId = addSel.value;
      addSel.value = '';
      if (!fxId) return;
      let added = 0;
      let skipped = 0;
      actions.editSelected('Add effect', (c) => {
        if (!canHaveEffects(c)) return false;
        if (addClipEffect(c, fxId) >= 0) {
          added++;
          return true;
        }
        skipped++;
        return false;
      });
      if (skipped && !added) toast(`Selected clips already have the maximum of ${MAX_CLIP_EFFECTS} effects.`, { kind: 'info' });
      else if (skipped) toast(`Added to ${added} clip${added === 1 ? '' : 's'}; ${skipped} at the ${MAX_CLIP_EFFECTS}-effect limit.`, { kind: 'info' });
      syncFx();
    });

    removeAllBtn.addEventListener('click', () => {
      actions.editSelected('Remove all effects', (c) => (canHaveEffects(c) ? clearClipEffects(c) : false));
      syncFx();
    });

    let lastSig = null;
    const syncFx = () => {
      const compat = clips().filter((c) => canHaveEffects(c));
      const total = compat.length;
      const summary = new Map();
      let anyEffects = false;
      for (const c of compat) {
        if (!c.effects?.length) continue;
        anyEffects = true;
        const seen = new Set();
        for (const e of c.effects) {
          let entry = summary.get(e.id);
          if (!entry) {
            entry = { id: e.id, count: 0, anyOn: false };
            summary.set(e.id, entry);
          }
          if (!seen.has(e.id)) {
            seen.add(e.id);
            entry.count++;
          }
          if (!e.off) entry.anyOn = true;
        }
      }
      removeAllBtn.disabled = !anyEffects;
      const items = [...summary.values()];
      const sig = `${total}|${items.map((x) => `${x.id}:${x.count}:${x.anyOn ? 1 : 0}`).join(',')}`;
      if (sig === lastSig) return;
      lastSig = sig;
      fxList.replaceChildren(...items.map((item) => {
        const name = effectLabel(item.id);
        const sw = h('button.switch.small.clipfx-on', {
          type: 'button',
          role: 'switch',
          'aria-checked': String(item.anyOn),
          'aria-label': `${name} on`,
        });
        sw.addEventListener('click', () => {
          const nextOn = !item.anyOn;
          actions.editSelected('Toggle effect', (c) => {
            if (!canHaveEffects(c) || !c.effects?.length) return false;
            let changed = false;
            for (let i = 0; i < c.effects.length; i++) {
              if (c.effects[i].id === item.id) changed = setClipEffectOn(c, i, nextOn) || changed;
            }
            return changed;
          });
          syncFx();
        });
        const rm = h('button.icon-btn.small', {
          type: 'button',
          'aria-label': `Remove ${name}`,
          'data-tip': `Remove ${name}`,
        }, icon('trash', 14));
        rm.addEventListener('click', () => {
          actions.editSelected('Remove effect', (c) => {
            if (!canHaveEffects(c) || !c.effects?.length) return false;
            let changed = false;
            for (let i = c.effects.length - 1; i >= 0; i--) {
              if (c.effects[i].id === item.id) changed = removeClipEffect(c, i) || changed;
            }
            return changed;
          });
          syncFx();
        });
        return h(`div.multi-fx-row${item.anyOn ? '' : '.off'}`, { role: 'listitem' },
          sw,
          h('span.multi-fx-name', name),
          item.count < total ? h('span.multi-fx-count', `${item.count}/${total}`) : null,
          rm,
        );
      }));
    };

    syncFx();
    scope.bind(syncFx);
    return propSection('Effects', [h('div.multi-fx-controls', addSel, removeAllBtn), fxList]);
  })();

  const el = h('div.multi-view',
    h('div.multi-summary', icon('layers', 20), h('div', h('p.multi-count', `${list.length} clips selected`), h('p.muted', breakdown))),
    presetsSection,
    fields.length ? propSection('Shared settings', [...fields, h('p.insp-empty', 'Changes apply to every selected clip and replace their keyframes for that setting.')]) : null,
    fillSection,
    animSection,
    fxSection,
    h('div.insp-actions', moveTopBtn, resetPos, closeGaps, del),
  );
  return { el, scope };
}
