/**
 * Video > Retouch, for people in the shot (model/retouch.js), in segments:
 *  - Face: skin smoothing, even tone, brighten, sharpen, pore preserve,
 *    blemish, dark circle, teeth, eye whitening and sparkle fixes, and a
 *    gentle reshape of the face, eyes, nose, smile and chin
 *  - Body: slimmer body and waist, longer legs, head size, shoulder width
 *    and slimmer arms, placed by pose landmarks
 *  - Makeup: lips, eyes (eyeshadow, eyeliner, brow tint) and cheeks (blush,
 *    contour, highlight), each with an amount and its own shades
 *  - Hair: hair color with shine and root feather, placed around faces
 *  - Looks: one-click looks (built-in and saved), search, favorites, part
 *    badges, update-in-place and lazy-cached previews
 *
 * Includes Master intensity, per-section Bypass toggles, Reset all, live
 * detection badges, per-model status lines, and view-only Before/After
 * Compare (press-and-hold or `\` hotkey) + draggable Split wipe.
 */
import { h, announce } from '../../lib/dom.js';
import { icon } from '../../lib/icons.js';
import { slider, propSection, tabSet, choiceGrid } from './common.js';
import { segmented } from '../controls.js';
import { toast, promptDialog, confirmDialog } from '../dialog.js';
import {
  LIP_COLOR_DEFAULT, LIP_SWATCHES, FACE_SHAPE_DEFAULT, HAIR_COLOR_DEFAULT, HAIR_SWATCHES, BODY_SHAPE_DEFAULT, MAKEUP_PARTS,
  RETOUCH_TARGET_KEYS,
  normalizeRetouch, retouchAmounts, skinFixAmounts, eyeFixAmounts, skinFixNoLipsOn, retouchMaster, isRetouchBypassed,
  normalizeBypass, retouchTargetFor, normalizeFaceShape, faceShapeAmounts, normalizeHairColor, hairColorOn,
  normalizeBodyShape, bodyShapeAmounts, normalizeMakeup, makeupAmounts, faceModelsFor,
} from '../../model/retouch.js';
import { RETOUCH_LOOKS, applyLook, lookMatches, hasRetouch, lookPartBadges } from '../../model/retouch-looks.js';
import { userLooks, saveLookWithStatus, renameLook, removeLook, toggleFavoriteLook, updateLook, lookBadges, onLooksChanged, MAX_LOOKS } from '../retouch-looks.js';
import { ready, segmenterState, segmenterError, onSegmenterChange } from '../../media/segmenter.js';
import { faceModelReady, faceModelState, faceModelError, onFaceModelChange } from '../../media/face-landmarks.js';
import { hairModelReady, hairModelState, hairModelError, onHairModelChange } from '../../media/hair-segmenter.js';
import { poseModelReady, poseModelState, poseModelError, onPoseModelChange } from '../../media/pose-landmarks.js';
import { modelStatusLine, retouchModelMessage, hasDesktopFaceParse } from './model-status.js';
import * as faceRender from '../../engine/face-render.js';
import * as bodyRender from '../../engine/body-render.js';

const SKIN = [
  { key: 'smooth', label: 'Smooth skin' },
  { key: 'even', label: 'Even tone' },
  { key: 'brighten', label: 'Brighten' },
  { key: 'sharpen', label: 'Sharpen' },
  { key: 'porePreserve', label: 'Pore preserve', tip: 'Keeps natural skin texture and pores visible while smoothing' },
];
const FIXES = [
  { key: 'blemishes', label: 'Blemishes' },
  { key: 'darkCircles', label: 'Dark circles' },
  { key: 'teeth', label: 'Whiten teeth' },
  { key: 'eyeWhiten', label: 'Eye whitening' },
  { key: 'eyeSparkle', label: 'Eye sparkle', tip: 'Adds subtle iris clarity and catchlight brightness to eyes' },
];
const SHAPE = [
  { key: 'slim', label: 'Slimmer face' },
  { key: 'eyes', label: 'Eye size' },
  { key: 'nose', label: 'Slimmer nose' },
  { key: 'smile', label: 'Smile' },
  { key: 'chin', label: 'Chin length' },
];
const BODY = [
  { key: 'slim', label: 'Slimmer body' },
  { key: 'waist', label: 'Slimmer waist' },
  { key: 'legs', label: 'Longer legs', min: 0 },
  { key: 'head', label: 'Head size' },
  { key: 'shoulders', label: 'Shoulder width' },
  { key: 'arms', label: 'Slimmer arms' },
];
const part = (key) => MAKEUP_PARTS.find((p) => p.key === key);
const isLocked = (view) => Boolean(view.found?.track.locked);

/** Subscribe via view scope (immediate teardown on tab/clip change) and disconnect guard. */
function follow(view, el, subscribe, render) {
  if (typeof subscribe !== 'function') return;
  let active = true;
  const off = subscribe(() => {
    if (!active || !el.isConnected) {
      active = false;
      off?.();
    } else render();
  });
  if (typeof off === 'function') view.scope.onDispose(() => { active = false; off(); });
}

/** Enable/disable all editing controls inside a container based on track lock. */
function applyLock(root, locked) {
  root.classList.toggle('is-locked', locked);
  root.querySelectorAll('input, button, select').forEach((node) => {
    if (node.dataset.alwaysEnabled === 'true') return;
    if (node.classList.contains('section-toggle')) return;
    if (node.classList.contains('reset-btn')) {
      if (locked) node.disabled = true;
      return;
    }
    node.disabled = locked;
  });
}

/** Attach a concise tooltip to a slider field and its range input. */
function withTip(field, tip) {
  if (!tip) return field;
  field.el.title = tip;
  field.input?.setAttribute('title', tip);
  return field;
}

/** Start loading every model a clip's retouch needs (never on a locked track). */
function loadModelsFor(view, clip) {
  if (isLocked(view)) return;
  const n = faceModelsFor(clip);
  if (retouchAmounts(clip?.retouch) && !hasDesktopFaceParse()) ready();
  if (n.face) faceModelReady();
  if (n.hair) hairModelReady();
  if (n.pose) poseModelReady();
}

/** Whether a retouch object still carries any meaningful field. */
function retouchHasData(r) {
  if (!r) return false;
  if (retouchAmounts(r) || skinFixAmounts(r) || eyeFixAmounts(r)) return true;
  if ((r.porePreserve || 0) > 0 || r.lipColor) return true;
  if (r.master !== undefined && r.master !== 100) return true;
  if (normalizeBypass(r.bypass)) return true;
  return RETOUCH_TARGET_KEYS.some((k) => r[k] === 'largest');
}

/** Edit a bypass flag without creating no-op undo entries. */
function toggleBypass(view, partKey, label) {
  if (isLocked(view)) return;
  const ok = view.edit(`Toggle ${label} bypass`, (c) => {
    const cur = Boolean(c.retouch?.bypass?.[partKey]);
    const nextBypass = { ...c.retouch?.bypass, [partKey]: !cur };
    const clean = normalizeBypass(nextBypass);
    if (!c.retouch && !clean) return false;
    const next = normalizeRetouch({ ...c.retouch, bypass: clean });
    if (retouchHasData(next)) c.retouch = next;
    else delete c.retouch;
  });
  if (ok === false) return;
  const bypassed = isRetouchBypassed(view.clip?.retouch, partKey);
  announce(bypassed ? `${label} bypassed` : `${label} active`);
}

/** Eye button for section/master bypass. */
function bypassButton(view, partKey, label, targetSection = null) {
  const btn = h('button.icon-btn.small.retouch-bypass', {
    type: 'button',
    'aria-label': `Bypass ${label}`,
    'aria-pressed': 'false',
    'data-tip': `Bypass ${label}`,
  }, icon('eye', 14));
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleBypass(view, partKey, label);
  });
  const sync = () => {
    const c = view.clip;
    if (!c) return;
    const on = partKey === 'all'
      ? Boolean(c.retouch?.bypass?.all)
      : Boolean(c.retouch?.bypass?.[partKey]);
    const effective = partKey === 'all' ? on : Boolean(on || c.retouch?.bypass?.all);
    btn.setAttribute('aria-pressed', String(on));
    btn.setAttribute('data-tip', on ? `Enable ${label}` : `Bypass ${label}`);
    btn.replaceChildren(icon(effective ? 'eyeOff' : 'eye', 14));
    btn.disabled = isLocked(view);
    if (targetSection) targetSection().classList.toggle('is-bypassed', effective);
  };
  view.bind(sync);
  queueMicrotask(sync);
  return btn;
}

/** Live detection status badge for face/hair/body tools. */
function detectionBadge(view, kind) {
  const el = h('div.retouch-detect-badge', { role: 'status', 'aria-live': 'polite', hidden: true });
  const render = () => {
    const c = view.clip;
    if (!c) {
      el.hidden = true;
      return;
    }
    const getFace = faceRender.getRetouchDetection;
    const getBody = bodyRender.getBodyDetection;
    let det = null;
    if (kind === 'body') det = typeof getBody === 'function' ? getBody(c.id) : null;
    else det = typeof getFace === 'function' ? getFace(c.id) : null;
    if (!det) {
      el.hidden = true;
      return;
    }
    el.hidden = false;
    el.classList.remove('is-warn', 'is-ok', 'is-loading', 'is-hint');
    if (kind === 'body') {
      const n = Number(det.people) || 0;
      if (n === 0) {
        el.classList.add('is-warn');
        el.textContent = 'No person detected in frame';
      } else {
        el.classList.add('is-ok');
        el.textContent = `${n} ${n === 1 ? 'person' : 'people'} detected${det.capped ? ' · max 3 shown' : ''}`;
      }
      return;
    }
    const n = Number(det.faces) || 0;
    const parseHasFace = det.parseHasFace === true;
    const loading = det.parseState === 'loading' || det.faceModelState === 'loading';
    const cappedSuffix = det.capped ? ' · max 3 shown' : '';

    if (kind === 'faceShape') {
      if (n > 0) {
        el.classList.add('is-ok');
        el.textContent = `${n} ${n === 1 ? 'face' : 'faces'} detected${parseHasFace ? ' · HD mask' : ''}${cappedSuffix}`;
      } else if (parseHasFace) {
        el.classList.add('is-hint');
        el.textContent = 'Landmarks needed for reshape';
      } else if (loading) {
        el.classList.add('is-loading');
        el.textContent = 'Analyzing frame...';
      } else {
        el.classList.add('is-warn');
        el.textContent = 'No face detected in frame';
      }
      return;
    }

    if (parseHasFace) {
      if (kind === 'hair') {
        if (det.hasHair === false) {
          el.classList.add('is-warn');
          el.textContent = `${n > 0 ? `${n} ${n === 1 ? 'face' : 'faces'}` : 'Face mask ready'} · No hair detected`;
        } else if (n > 0) {
          el.classList.add('is-ok');
          el.textContent = `${n} ${n === 1 ? 'face' : 'faces'} detected · Hair mask ready${cappedSuffix}`;
        } else {
          el.classList.add('is-ok');
          el.textContent = det.hasHair ? 'Hair mask ready' : 'Face mask ready';
        }
      } else if (n > 0) {
        el.classList.add('is-ok');
        el.textContent = `${n} ${n === 1 ? 'face' : 'faces'} detected · HD mask${cappedSuffix}`;
      } else {
        el.classList.add('is-ok');
        el.textContent = 'Face mask ready';
      }
      return;
    }

    if (n > 0) {
      if (kind === 'hair' && det.hasHair === false) {
        el.classList.add('is-warn');
        el.textContent = `${n} ${n === 1 ? 'face' : 'faces'} · No hair detected`;
      } else {
        el.classList.add('is-ok');
        el.textContent = `${n} ${n === 1 ? 'face' : 'faces'} detected${cappedSuffix}`;
      }
      return;
    }

    if (kind === 'hair' && det.hasHair === true) {
      el.classList.add('is-ok');
      el.textContent = 'Hair mask ready';
      return;
    }

    if (loading) {
      el.classList.add('is-loading');
      el.textContent = 'Analyzing frame...';
      return;
    }

    el.classList.add('is-warn');
    el.textContent = kind === 'hair' ? 'No face detected in frame (needed for hair)' : 'No face detected in frame';
  };
  follow(view, el, kind === 'body' ? bodyRender.onBodyDetection : faceRender.onRetouchDetection, render);
  view.bind(render);
  render();
  return el;
}

/** Keyboard roving focus for a radio group of swatches. */
function swatchKeys(group, btns) {
  const sync = () => {
    const on = Math.max(0, btns.findIndex((b) => b.getAttribute('aria-checked') === 'true'));
    btns.forEach((b, i) => (b.tabIndex = i === on ? 0 : -1));
  };
  group.addEventListener('keydown', (e) => {
    const i = btns.indexOf(document.activeElement);
    const d = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (i < 0 || !d) return;
    e.preventDefault();
    e.stopPropagation();
    const j = (i + d + btns.length) % btns.length;
    btns[j].focus();
    btns[j].click();
  });
  sync();
  return sync;
}

/**
 * Row of round shade swatches ending in a custom color well. Highlights the
 * custom well whenever a non-swatch custom color is active.
 */
function swatchRow({ label, swatches, onPick }) {
  const btns = swatches.map((s) => {
    const b = h('button.marker-swatch', {
      type: 'button',
      role: 'radio',
      'aria-checked': 'false',
      'aria-label': s.label,
      'data-tip': s.label,
      style: { '--swatch': s.color },
    });
    b.addEventListener('click', () => {
      if (b.disabled) return;
      const changed = onPick(s.color, true);
      if (changed !== false) announce(`${label} ${s.label}`);
    });
    return b;
  });
  const custom = h('input.swatch-custom', {
    type: 'color',
    value: swatches[0].color,
    'aria-label': `${label} custom color`,
    'data-tip': 'Custom color',
  });
  custom.addEventListener('input', () => {
    if (!custom.disabled) onPick(custom.value, false);
  });
  custom.addEventListener('change', () => {
    if (!custom.disabled) onPick(custom.value, true);
  });
  const group = h('div.retouch-swatch-group', { role: 'radiogroup', 'aria-label': `${label} shades` }, btns);
  const sync = swatchKeys(group, btns);
  const el = h('div.marker-swatches.retouch-swatches', group, custom);
  return {
    el,
    set(hex, on) {
      const norm = String(hex || '').toLowerCase();
      const matchIdx = swatches.findIndex((s) => s.color.toLowerCase() === norm);
      btns.forEach((b, i) => b.setAttribute('aria-checked', String(Boolean(on && i === matchIdx))));
      sync();
      const customOn = Boolean(on && norm && matchIdx < 0);
      custom.classList.toggle('is-active', customOn);
      custom.setAttribute('data-custom-active', String(customOn));
      if (document.activeElement !== custom && norm) custom.value = norm;
    },
  };
}

/** View-only compare helpers (works whether player-view is mounted or headless). */
function compareApi(view) {
  const player = view.ctx?.player;
  return {
    get: () => (typeof player?.getRetouchCompare === 'function' ? player.getRetouchCompare() : player?.retouchCompare || null),
    set: (next) => {
      if (typeof player?.setRetouchCompare === 'function') {
        player.setRetouchCompare(next);
        return;
      }
      if (player && typeof player === 'object') {
        player.retouchCompare = next || null;
        player.invalidate?.();
      }
    },
    subscribe: (fn) => (typeof player?.onRetouchCompare === 'function' ? player.onRetouchCompare(fn) : null),
  };
}

/* Global toolbar (Master, Compare, Split, Reset all) ------------------------- */

function retouchHeader(view) {
  const master = slider(view, {
    label: 'Master intensity',
    min: 0,
    max: 100,
    unit: '%',
    resetTo: 100,
    get: (c) => Math.round(retouchMaster(c.retouch) * 100),
    set: (v, final) => {
      if (isLocked(view)) return;
      view.edit('Retouch master intensity', (c) => {
        const next = normalizeRetouch({ ...c.retouch, master: v });
        if (retouchHasData(next)) c.retouch = next;
        else delete c.retouch;
      }, { key: 'retouch-master', final });
    },
  });

  const api = compareApi(view);
  let holdPrev = null;
  let holding = false;

  const compareBtn = h('button.btn.small.ghost.retouch-compare-btn', {
    type: 'button',
    'data-always-enabled': 'true',
    'aria-pressed': 'false',
    'data-tip': 'Hold to compare original (or hold \\)',
  }, icon('eye', 14), 'Compare');

  const splitBtn = h('button.btn.small.ghost.retouch-split-btn', {
    type: 'button',
    'data-always-enabled': 'true',
    'aria-pressed': 'false',
    'data-tip': 'Toggle draggable before/after split wipe',
  }, icon('split', 14), 'Split');

  const syncCompareBtns = () => {
    const st = api.get();
    compareBtn.setAttribute('aria-pressed', String(Boolean(st?.bypass)));
    splitBtn.setAttribute('aria-pressed', String(Boolean(st && st.split !== null && !st.bypass)));
  };

  const startHold = () => {
    if (holding) return;
    holding = true;
    holdPrev = api.get();
    api.set({ bypass: true, split: null });
    syncCompareBtns();
  };
  const endHold = () => {
    if (!holding) return;
    holding = false;
    const prev = holdPrev;
    holdPrev = null;
    api.set(prev);
    syncCompareBtns();
  };
  compareBtn.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    e.preventDefault();
    compareBtn.setPointerCapture?.(e.pointerId);
    startHold();
  });
  compareBtn.addEventListener('pointerup', endHold);
  compareBtn.addEventListener('pointercancel', endHold);
  compareBtn.addEventListener('lostpointercapture', endHold);
  compareBtn.addEventListener('keydown', (e) => {
    if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) {
      e.preventDefault();
      startHold();
    }
  });
  compareBtn.addEventListener('keyup', (e) => {
    if (e.key === ' ' || e.key === 'Enter') endHold();
  });
  compareBtn.addEventListener('blur', endHold);

  splitBtn.addEventListener('click', () => {
    const cur = api.get();
    const next = cur && cur.split !== null ? null : { bypass: false, split: 0.5 };
    api.set(next);
    syncCompareBtns();
    announce(next ? 'Split compare on' : 'Split compare off');
  });

  const resetAll = h('button.btn.small.ghost.retouch-reset-all', {
    type: 'button',
    'data-tip': 'Reset all retouch, shape, makeup and hair',
  }, icon('rotateLeft', 14), 'Reset all');
  resetAll.addEventListener('click', () => {
    if (isLocked(view)) return;
    const ok = view.edit('Reset all retouch', (c) => {
      if (!c.retouch && !c.faceShape && !c.bodyShape && !c.makeup && !c.hairColor) return false;
      delete c.retouch;
      delete c.faceShape;
      delete c.bodyShape;
      delete c.makeup;
      delete c.hairColor;
    });
    if (ok === false) return;
    announce('All retouch reset');
  });

  const el = h('div.retouch-toolbar',
    master.el,
    h('div.retouch-toolbar-actions', compareBtn, splitBtn, h('span.spacer'), bypassButton(view, 'all', 'all retouch', () => el), resetAll),
  );
  const offCompare = api.subscribe(syncCompareBtns);
  if (typeof offCompare === 'function') view.scope.onDispose(offCompare);
  const sync = () => {
    const c = view.clip;
    if (!c) return;
    const locked = isLocked(view);
    applyLock(el, locked);
    resetAll.disabled = locked || !hasRetouch(c);
    syncCompareBtns();
  };
  sync();
  view.bind(sync);
  return el;
}

/* Face ----------------------------------------------------------------------- */

function skinSection(view) {
  let el = null;
  const edit = (label, key, patch, final) => {
    if (isLocked(view)) return false;
    return view.edit(label, (c) => {
      c.retouch = normalizeRetouch({ ...c.retouch, ...patch });
    }, { key: `retouch-${key}`, final });
  };
  const field = (f, needsFace) => withTip(slider(view, {
    label: f.label,
    min: 0,
    max: 100,
    unit: '%',
    resetTo: 0,
    get: (c) => Math.round(c.retouch?.[f.key] || 0),
    set: (v, final) => {
      if (isLocked(view)) return;
      edit('Retouch', f.key, { [f.key]: v }, final);
      if (v > 0) {
        if (needsFace) faceModelReady();
        else if (!hasDesktopFaceParse()) ready();
      }
    },
  }), f.tip);
  const sliders = SKIN.map((f) => field(f, false));
  const fixes = FIXES.map((f) => field(f, true));
  const which = segmented({
    label: 'Which faces for skin fixes',
    options: [{ value: 'all', label: 'All faces' }, { value: 'largest', label: 'Largest face' }],
    value: retouchTargetFor(view.clip?.retouch, 'skinTarget'),
    onChange: (v) => {
      if (isLocked(view)) return;
      view.edit('Skin target faces', (c) => {
        const cur = retouchTargetFor(c.retouch, 'skinTarget');
        if (cur === v) return false;
        const next = normalizeRetouch({ ...c.retouch, skinTarget: v });
        if (retouchHasData(next)) c.retouch = next;
        else delete c.retouch;
      });
    },
  });
  const desktopParse = hasDesktopFaceParse();
  const status = modelStatusLine({ models: desktopParse ? ['face'] : ['segmenter', 'face'], rewrite: retouchModelMessage });
  const detect = detectionBadge(view, 'skin');
  const tip = h('p.asset-hint', desktopParse
    ? 'Targets skin only; eyes, hair, hijab and background stay untouched.'
    : 'Works on the skin of people in the shot; the background is left alone. The fixes below the line find faces first.');
  const render = () => {
    const c = view.clip;
    if (!c) return;
    which.set(retouchTargetFor(c.retouch, 'skinTarget'));
    const entries = [];
    if (retouchAmounts(c.retouch) && !hasDesktopFaceParse()) {
      entries.push({ model: 'segmenter', state: segmenterState(), error: segmenterError(), loading: 'Finding people in the shot...' });
    }
    if (skinFixNoLipsOn(c.retouch)) {
      entries.push({ model: 'face', state: faceModelState(), error: faceModelError(), loading: 'Finding faces...' });
    }
    status.set(entries);
    applyLock(el, isLocked(view));
  };
  el = propSection('Skin', [
    ...sliders.map((s) => s.el),
    h('hr.retouch-rule', { 'aria-hidden': 'true' }),
    h('div.field.insp-row.retouch-target-row', h('span.field-label', 'Skin target'), which.el),
    ...fixes.map((s) => s.el),
    detect,
    status.el,
    tip,
  ], {
    actions: bypassButton(view, 'skin', 'Skin', () => el),
    onReset: () => {
      if (isLocked(view)) return;
      // Preserve Lip color (even when lips === 0), master, bypass and targeting.
      const ok = view.edit('Reset skin retouch', (c) => {
        if (!c.retouch) return false;
        const { lips, lipColor, master, bypass, target, skinTarget, makeupTarget } = c.retouch;
        const kept = {};
        if (lips) kept.lips = lips;
        if (lipColor) kept.lipColor = lipColor;
        if (master !== undefined) kept.master = master;
        if (bypass) kept.bypass = bypass;
        if (target === 'largest') kept.target = 'largest';
        if (skinTarget === 'largest') kept.skinTarget = 'largest';
        if (makeupTarget === 'largest') kept.makeupTarget = 'largest';
        if (retouchHasData(kept)) c.retouch = normalizeRetouch(kept);
        else delete c.retouch;
      });
      if (ok === false) return;
      announce('Skin retouch reset');
    },
  });
  render();
  view.bind(render);
  follow(view, el, onSegmenterChange, render);
  follow(view, el, onFaceModelChange, render);
  return el;
}

function faceSection(view) {
  let el = null;
  const cur = (c) => c.faceShape || FACE_SHAPE_DEFAULT;
  const edit = (label, key, patch, final) => {
    if (isLocked(view)) return false;
    return view.edit(label, (c) => {
      c.faceShape = normalizeFaceShape({ ...cur(c), ...patch });
    }, { key: `face-${key}`, final });
  };
  const which = segmented({
    label: 'Which faces',
    options: [{ value: 'all', label: 'All faces' }, { value: 'largest', label: 'Largest face' }],
    value: cur(view.clip || {}).faces,
    onChange: (v) => {
      if (isLocked(view)) return;
      view.edit('Which faces', (c) => {
        if (cur(c).faces === v) return false;
        c.faceShape = normalizeFaceShape({ ...cur(c), faces: v });
      });
    },
  });
  const sliders = SHAPE.map((f) => slider(view, {
    label: f.label,
    min: -100,
    max: 100,
    unit: '%',
    resetTo: 0,
    className: 'centered',
    get: (c) => Math.round(c.faceShape?.[f.key] || 0),
    set: (v, final) => {
      if (isLocked(view)) return;
      edit('Face shape', f.key, { [f.key]: v }, final);
      if (v) faceModelReady();
    },
  }));
  const status = modelStatusLine({ models: ['face'] });
  const detect = detectionBadge(view, 'faceShape');
  const tip = h('p.asset-hint', 'Small amounts look most natural. Negative values go the other way (fuller face, smaller eyes, a frown).');
  const render = () => {
    const c = view.clip;
    if (!c) return;
    which.set(cur(c).faces);
    status.set(faceShapeAmounts(c.faceShape) ? [{ model: 'face', state: faceModelState(), error: faceModelError(), loading: 'Finding faces...' }] : []);
    applyLock(el, isLocked(view));
  };
  el = propSection('Face shape', [h('div.field.insp-row.retouch-target-row', h('span.field-label', 'Which faces'), which.el), ...sliders.map((s) => s.el), detect, status.el, tip], {
    actions: bypassButton(view, 'faceShape', 'Face shape', () => el),
    onReset: () => {
      if (isLocked(view)) return;
      const ok = view.edit('Reset face shape', (c) => {
        if (!c.faceShape) return false;
        if (c.faceShape.faces === 'largest') {
          if (!faceShapeAmounts(c.faceShape)) return false;
          c.faceShape = normalizeFaceShape({ faces: 'largest' });
        } else delete c.faceShape;
      });
      if (ok === false) return;
      announce('Face shape reset');
    },
  });
  render();
  view.bind(render);
  follow(view, el, onFaceModelChange, render);
  return el;
}

/* Body ----------------------------------------------------------------------- */

function bodySection(view) {
  let el = null;
  const cur = (c) => c.bodyShape || BODY_SHAPE_DEFAULT;
  const edit = (label, key, patch, final) => {
    if (isLocked(view)) return false;
    return view.edit(label, (c) => {
      c.bodyShape = normalizeBodyShape({ ...cur(c), ...patch });
    }, { key: `body-${key}`, final });
  };
  const which = segmented({
    label: 'Which people',
    options: [{ value: 'all', label: 'Everyone' }, { value: 'largest', label: 'Largest person' }],
    value: cur(view.clip || {}).people,
    onChange: (v) => {
      if (isLocked(view)) return;
      view.edit('Which people', (c) => {
        if (cur(c).people === v) return false;
        c.bodyShape = normalizeBodyShape({ ...cur(c), people: v });
      });
    },
  });
  const sliders = BODY.map((f) => slider(view, {
    label: f.label,
    min: f.min ?? -100,
    max: 100,
    unit: '%',
    resetTo: 0,
    className: (f.min ?? -100) < 0 ? 'centered' : '',
    get: (c) => Math.round(c.bodyShape?.[f.key] || 0),
    set: (v, final) => {
      if (isLocked(view)) return;
      edit('Body shape', f.key, { [f.key]: v }, final);
      if (v) poseModelReady();
    },
  }));
  const status = modelStatusLine({ models: ['pose'] });
  const detect = detectionBadge(view, 'body');
  const tip = h('p.asset-hint', 'Small amounts look most natural; negative values go the other way. Straight lines stay straight except right next to the body, and longer legs stretch the rows below the hips evenly.');
  const render = () => {
    const c = view.clip;
    if (!c) return;
    which.set(cur(c).people);
    status.set(bodyShapeAmounts(c.bodyShape) ? [{ model: 'pose', state: poseModelState(), error: poseModelError(), loading: 'Finding people in the shot...' }] : []);
    applyLock(el, isLocked(view));
  };
  el = propSection('Body shape', [h('div.field.insp-row.retouch-target-row', h('span.field-label', 'Which people'), which.el), ...sliders.map((s) => s.el), detect, status.el, tip], {
    actions: bypassButton(view, 'bodyShape', 'Body shape', () => el),
    onReset: () => {
      if (isLocked(view)) return;
      const ok = view.edit('Reset body shape', (c) => {
        if (!c.bodyShape) return false;
        if (c.bodyShape.people === 'largest') {
          if (!bodyShapeAmounts(c.bodyShape)) return false;
          c.bodyShape = normalizeBodyShape({ people: 'largest' });
        } else delete c.bodyShape;
      });
      if (ok === false) return;
      announce('Body shape reset');
    },
  });
  render();
  view.bind(render);
  follow(view, el, onPoseModelChange, render);
  return el;
}

/* Makeup --------------------------------------------------------------------- */

/** Amount slider and shades of one makeup part (clip.makeup). */
function makeupItem(view, p) {
  const edit = (label, patch, final, { guard = false } = {}) => {
    if (isLocked(view)) return false;
    const ok = view.edit(label, (c) => {
      const next = normalizeMakeup({ ...c.makeup, ...patch });
      if (guard && JSON.stringify(next) === JSON.stringify(normalizeMakeup(c.makeup))) return false;
      c.makeup = next;
    }, { key: guard ? null : `makeup-${p.key}`, final });
    if (ok !== false && !isLocked(view) && makeupAmounts(view.clip?.makeup)) faceModelReady();
    return ok;
  };
  const amount = slider(view, {
    label: p.label,
    min: 0,
    max: 100,
    unit: '%',
    resetTo: 0,
    get: (c) => Math.round(c.makeup?.[p.key] || 0),
    set: (v, final) => edit(p.label, { [p.key]: v }, final),
  });
  const shades = swatchRow({
    label: p.label,
    swatches: p.swatches,
    onPick: (hex, final) => {
      const curAmt = view.clip?.makeup?.[p.key] || 0;
      const curCol = (view.clip?.makeup?.[p.colorKey] || p.color).toLowerCase();
      if (final && curAmt > 0 && curCol === String(hex).toLowerCase()) return false;
      return edit(p.label, { [p.colorKey]: hex, [p.key]: curAmt || 50 }, final, { guard: final });
    },
  });
  view.bind(() => {
    const c = view.clip;
    if (c) shades.set(c.makeup?.[p.colorKey] || p.color, (c.makeup?.[p.key] || 0) > 0);
  });
  return h('div.makeup-item', amount.el, shades.el);
}

function lipsSection(view) {
  const edit = (patch, final, { guard = false } = {}) => {
    if (isLocked(view)) return false;
    const ok = view.edit('Lip color', (c) => {
      const next = normalizeRetouch({ ...c.retouch, ...patch });
      if (guard && JSON.stringify(next) === JSON.stringify(c.retouch || {})) return false;
      c.retouch = next;
    }, { key: guard ? null : 'retouch-lips', final });
    if (ok !== false && !isLocked(view) && view.clip?.retouch?.lips) faceModelReady();
    return ok;
  };
  const amount = slider(view, {
    label: 'Lip color',
    min: 0,
    max: 100,
    unit: '%',
    resetTo: 0,
    get: (c) => Math.round(c.retouch?.lips || 0),
    set: (v, final) => edit({ lips: v }, final),
  });
  // Single color control (swatches + highlighted custom well); duplicate hex row removed.
  const shades = swatchRow({
    label: 'Lip color',
    swatches: LIP_SWATCHES,
    onPick: (hex, final) => {
      const curAmt = view.clip?.retouch?.lips || 0;
      const curCol = (view.clip?.retouch?.lipColor || LIP_COLOR_DEFAULT).toLowerCase();
      if (final && curAmt > 0 && curCol === String(hex).toLowerCase()) return false;
      return edit({ lipColor: hex, lips: curAmt || 50 }, final, { guard: final });
    },
  });
  view.bind(() => {
    const c = view.clip;
    if (c) shades.set(c.retouch?.lipColor || LIP_COLOR_DEFAULT, (c.retouch?.lips || 0) > 0);
  });
  return propSection('Lips', [h('div.makeup-item', amount.el, shades.el)], {
    onReset: () => {
      if (isLocked(view)) return;
      const ok = view.edit('Reset lip color', (c) => {
        if (!c.retouch || (!c.retouch.lips && !c.retouch.lipColor)) return false;
        const { lips, lipColor, ...rest } = c.retouch;
        if (retouchHasData(rest)) c.retouch = normalizeRetouch(rest);
        else delete c.retouch;
      });
      if (ok === false) return;
      announce('Lip color reset');
    },
  });
}

/** A makeup group (Eyes, Cheeks): its parts, and a Reset that clears only them. */
function makeupGroup(view, title, keys) {
  const parts = keys.map(part);
  return propSection(title, parts.map((p) => makeupItem(view, p)), {
    onReset: () => {
      if (isLocked(view)) return;
      const ok = view.edit(`Reset ${title.toLowerCase()} makeup`, (c) => {
        if (!c.makeup || !parts.some((p) => p.key in c.makeup || p.colorKey in c.makeup)) return false;
        const rest = { ...c.makeup };
        for (const p of parts) {
          delete rest[p.key];
          delete rest[p.colorKey];
        }
        if (makeupAmounts(rest)) c.makeup = normalizeMakeup(rest);
        else delete c.makeup;
      });
      if (ok === false) return;
      announce(`${title} makeup reset`);
    },
  });
}

function makeupSections(view) {
  const which = segmented({
    label: 'Which faces for makeup',
    options: [{ value: 'all', label: 'All faces' }, { value: 'largest', label: 'Largest face' }],
    value: retouchTargetFor(view.clip?.retouch, 'makeupTarget'),
    onChange: (v) => {
      if (isLocked(view)) return;
      view.edit('Makeup target faces', (c) => {
        if (retouchTargetFor(c.retouch, 'makeupTarget') === v) return false;
        const next = normalizeRetouch({ ...c.retouch, makeupTarget: v });
        if (retouchHasData(next)) c.retouch = next;
        else delete c.retouch;
      });
    },
  });
  const wrap = h('div.retouch-makeup-wrap');
  const topBar = h('div.retouch-section-top',
    h('div.field.insp-row.retouch-target-row', h('span.field-label', 'Which faces'), which.el),
    bypassButton(view, 'makeup', 'Makeup', () => wrap),
  );
  const status = modelStatusLine({ models: ['face'] });
  const detect = detectionBadge(view, 'makeup');
  const render = () => {
    const c = view.clip;
    if (!c) return;
    which.set(retouchTargetFor(c.retouch, 'makeupTarget'));
    status.set(makeupAmounts(c.makeup) || c.retouch?.lips ? [{ model: 'face', state: faceModelState(), error: faceModelError(), loading: 'Finding faces...' }] : []);
    applyLock(wrap, isLocked(view));
  };
  wrap.append(
    topBar,
    lipsSection(view),
    makeupGroup(view, 'Eyes', ['eyeshadow', 'eyeliner', 'brows']),
    makeupGroup(view, 'Cheeks', ['blush', 'contour', 'highlight']),
    detect,
    status.el,
    h('p.asset-hint', 'Placed on each face the landmarks find and follows it as it moves. Pick a shade to start at a medium amount.'),
  );
  render();
  view.bind(render);
  follow(view, wrap, onFaceModelChange, render);
  return [wrap];
}

/* Hair ----------------------------------------------------------------------- */

function hairSection(view) {
  let el = null;
  const cur = (c) => c.hairColor || HAIR_COLOR_DEFAULT;
  const edit = (label, key, patch, final, { guard = false } = {}) => {
    if (isLocked(view)) return false;
    const ok = view.edit(label, (c) => {
      const next = normalizeHairColor({ ...cur(c), ...patch });
      if (guard && JSON.stringify(next) === JSON.stringify(normalizeHairColor(cur(c)))) return false;
      c.hairColor = next;
    }, { key: guard ? null : `hair-${key}`, final });
    if (ok !== false && !isLocked(view) && hairColorOn(view.clip?.hairColor)) {
      faceModelReady();
      hairModelReady();
    }
    return ok;
  };
  const which = segmented({
    label: 'Which faces for hair color',
    options: [{ value: 'all', label: 'All faces' }, { value: 'largest', label: 'Largest face' }],
    value: cur(view.clip || {}).faces || 'all',
    onChange: (v) => {
      if (isLocked(view)) return;
      view.edit('Hair target faces', (c) => {
        if ((cur(c).faces || 'all') === v) return false;
        c.hairColor = normalizeHairColor({ ...cur(c), faces: v });
      });
    },
  });
  const swatches = swatchRow({
    label: 'Hair color',
    swatches: HAIR_SWATCHES,
    onPick: (hex, final) => {
      const hc = cur(view.clip);
      const curStr = hc.strength || 0;
      const curCol = (hc.color || HAIR_COLOR_DEFAULT.color).toLowerCase();
      if (final && curStr > 0 && curCol === String(hex).toLowerCase()) return false;
      return edit('Hair color', 'color', { color: hex, strength: curStr || 60 }, final, { guard: final });
    },
  });
  const strength = slider(view, {
    label: 'Strength',
    min: 0,
    max: 100,
    unit: '%',
    resetTo: 0,
    get: (c) => Math.round(cur(c).strength || 0),
    set: (v, final) => edit('Hair color strength', 'strength', { strength: v }, final),
  });
  const shine = withTip(slider(view, {
    label: 'Hair shine',
    min: 0,
    max: 100,
    unit: '%',
    resetTo: 0,
    get: (c) => Math.round(cur(c).shine || 0),
    set: (v, final) => edit('Hair shine', 'shine', { shine: v }, final),
  }), 'Boosts natural glossy highlights along hair strands');
  const rootFeather = withTip(slider(view, {
    label: 'Root feather',
    min: 0,
    max: 100,
    unit: '%',
    resetTo: 0,
    get: (c) => Math.round(cur(c).rootFeather || 0),
    set: (v, final) => edit('Root feather', 'rootFeather', { rootFeather: v }, final),
  }), 'Softens the hair color transition near roots and hairline');
  const status = modelStatusLine({ models: ['face', 'hair'] });
  const detect = detectionBadge(view, 'hair');
  const render = () => {
    const c = view.clip;
    if (!c) return;
    const hc = cur(c);
    which.set(hc.faces || 'all');
    swatches.set(hc.color, hairColorOn(c.hairColor));
    const entries = [];
    if (hairColorOn(c.hairColor)) {
      entries.push({ model: 'face', state: faceModelState(), error: faceModelError(), loading: 'Finding faces...' });
      entries.push({ model: 'hair', state: hairModelState(), error: hairModelError(), loading: 'Finding hair...' });
    }
    status.set(entries);
    applyLock(el, isLocked(view));
  };
  const tip = h('p.asset-hint', 'Recolors the hair around each face in the shot while preserving strands.');
  el = propSection('Hair', [
    h('div.field.insp-row.retouch-target-row', h('span.field-label', 'Which faces'), which.el),
    h('div.makeup-item', strength.el, swatches.el),
    shine.el,
    rootFeather.el,
    detect,
    status.el,
    tip,
  ], {
    actions: bypassButton(view, 'hair', 'Hair', () => el),
    onReset: () => {
      if (isLocked(view)) return;
      const ok = view.edit('Reset hair color', (c) => {
        if (!c.hairColor) return false;
        if (c.hairColor.faces === 'largest') {
          if (!hairColorOn(c.hairColor) && !c.hairColor.shine && !c.hairColor.rootFeather) return false;
          c.hairColor = normalizeHairColor({ faces: 'largest' });
        } else delete c.hairColor;
      });
      if (ok === false) return;
      announce('Hair color reset');
    },
  });
  render();
  view.bind(render);
  follow(view, el, onHairModelChange, render);
  follow(view, el, onFaceModelChange, render);
  return el;
}

/* Looks ---------------------------------------------------------------------- */

const previewCache = new Map();

/** Apply a look (null: none) to the clip as one undo step and load what it needs. */
function useLook(view, look, name) {
  if (isLocked(view)) return;
  const ok = view.edit(look ? `Apply look ${name}` : 'Remove retouch look', (c) => {
    if (!look && !hasRetouch(c)) return false;
    applyLook(c, look);
  });
  if (ok === false) return;
  loadModelsFor(view, view.clip);
  announce(look ? `${name} look applied` : 'Retouch removed');
}

/** Lazy-cached preview tile: uses live clip-frame thumbnail when available, else crisp CSS oval. */
function lookPreview(view, id, accent, values = null) {
  const wrap = h('span.look-preview', { style: { '--look': accent || '#c89b82' }, 'aria-hidden': 'true' });
  const clip = view.clip;
  const renderStill = view.ctx?.player?.renderStill;
  if (typeof renderStill === 'function' && clip && id) {
    const key = `${clip.assetId || clip.id}:${Math.round(view.local() / 1e5)}:${id}`;
    const applyUrl = (url) => {
      if (!url || !wrap.isConnected) return;
      wrap.classList.add('has-thumb');
      wrap.style.backgroundImage = `url(${url})`;
    };
    if (previewCache.has(key)) {
      queueMicrotask(() => applyUrl(previewCache.get(key)));
    } else {
      queueMicrotask(() => {
        if (!wrap.isConnected) return;
        try {
          const maybe = renderStill({ clip, values, width: 96, height: 116 });
          Promise.resolve(maybe).then((res) => {
            const url = typeof res === 'string' ? res : res?.toDataURL?.('image/jpeg', 0.72);
            if (!url) return;
            if (previewCache.size > 80) previewCache.delete(previewCache.keys().next().value);
            previewCache.set(key, url);
            applyUrl(url);
          }).catch(() => {});
        } catch {
          // Keep CSS oval fallback when renderStill is unavailable.
        }
      });
    }
  }
  return wrap;
}

function lookSectionState(view) {
  if (!view.__lookSearch) view.__lookSearch = { query: '', subs: new Set() };
  return view.__lookSearch;
}

function looksSection(view) {
  const searchState = lookSectionState(view);
  const searchInput = h('input.input.look-search', {
    type: 'search',
    value: searchState.query,
    placeholder: 'Filter looks...',
    'aria-label': 'Filter looks',
  });
  const items = [
    { id: null, label: 'None', hint: 'Clear retouch, shape, makeup and hair', badges: [], preview: icon('close', 16) },
    ...RETOUCH_LOOKS.map((l) => ({
      id: l.id,
      label: l.label,
      hint: l.hint,
      badges: lookPartBadges(l.values),
      preview: lookPreview(view, l.id, l.accent, l.values),
    })),
  ];
  const grid = choiceGrid({
    label: 'Retouch looks',
    className: 'look-grid',
    items,
    value: undefined,
    onPick: (id) => {
      if (isLocked(view)) return;
      const look = RETOUCH_LOOKS.find((l) => l.id === id) || null;
      useLook(view, look, look?.label);
    },
  });
  grid.buttons.forEach((b, i) => {
    const it = items[i];
    if (it.hint) b.setAttribute('data-tip', it.hint);
  });
  const filter = () => {
    const q = searchState.query.trim().toLowerCase();
    grid.buttons.forEach((b, i) => {
      if (i === 0) {
        b.hidden = false;
        return;
      }
      const it = items[i];
      const hay = `${it.label} ${it.hint} ${it.badges.join(' ')}`.toLowerCase();
      b.hidden = Boolean(q && !hay.includes(q));
    });
  };
  searchInput.addEventListener('input', () => {
    searchState.query = searchInput.value;
    filter();
    searchState.subs.forEach((fn) => fn());
  });
  const render = () => {
    const c = view.clip;
    if (!c) return;
    const locked = isLocked(view);
    const hasAny = hasRetouch(c);
    const on = hasAny ? RETOUCH_LOOKS.find((l) => lookMatches(c, l))?.id : null;
    grid.buttons.forEach((b, i) => {
      b.setAttribute('aria-checked', String(on === undefined ? false : (items[i].id ?? null) === on));
      b.disabled = locked;
    });
    filter();
  };
  render();
  view.bind(render);
  return propSection('Looks', [
    searchInput,
    grid.el,
    h('p.asset-hint', 'Each look replaces skin, face, body, makeup and hair color at once; fine-tune it in the other segments.'),
  ]);
}

function yourLooksSection(view) {
  const searchState = lookSectionState(view);
  const list = h('div.look-list', { role: 'list', 'aria-label': 'Your looks' });
  const empty = h('p.asset-hint', 'No looks of your own yet. Retouch a clip, then save it as a look.');
  const save = h('button.btn.small', { type: 'button', 'data-tip': 'Keep this clip\'s retouch to reuse it on other clips' }, icon('bookmark', 14), 'Save as look');
  save.addEventListener('click', async () => {
    if (isLocked(view)) return;
    const clip = view.clip;
    if (!clip || !hasRetouch(clip)) {
      toast('Set some retouch first, then save it as a look.', { kind: 'info' });
      return;
    }
    const name = await promptDialog({ title: 'Save look', label: 'Look name', value: 'My look', confirm: 'Save', maxLength: 80 });
    if (!name) return;
    const { saved, evicted, remaining } = saveLookWithStatus(name, view.clip);
    if (!saved) return;
    if (evicted > 0) {
      toast(`Saved "${saved.name}". Reached ${MAX_LOOKS}-look limit — oldest look removed.`, { kind: 'warning' });
    } else if (remaining <= 5) {
      toast(`Saved "${saved.name}" (${remaining} of ${MAX_LOOKS} slots left).`, { kind: 'info' });
    } else {
      toast(`Saved look "${saved.name}". Find it under Retouch > Looks.`, { kind: 'success' });
    }
  });

  let lastSig = '';
  const render = (force = false) => {
    const c = view.clip;
    if (!c) return;
    const locked = isLocked(view);
    const clipHas = hasRetouch(c);
    save.disabled = locked || !clipHas;

    const q = searchState.query.trim().toLowerCase();
    const allLooks = userLooks();
    const sorted = [...allLooks].sort((a, b) => Number(Boolean(b.favorite)) - Number(Boolean(a.favorite)));
    const visible = q
      ? sorted.filter((l) => `${l.name} ${lookBadges(l).join(' ')}`.toLowerCase().includes(q))
      : sorted;

    const matches = visible.map((l) => (lookMatches(c, l) ? 1 : 0));
    const sig = JSON.stringify([visible.map((l) => [l.id, l.name, Boolean(l.favorite), lookBadges(l), l.values]), matches, locked, clipHas, q]);
    if (!force && sig === lastSig) return;
    lastSig = sig;

    list.hidden = !visible.length;
    empty.hidden = Boolean(visible.length);
    empty.textContent = allLooks.length && !visible.length
      ? 'No saved looks match your filter.'
      : 'No looks of your own yet. Retouch a clip, then save it as a look.';

    list.replaceChildren(...visible.map((l, idx) => {
      const badges = lookBadges(l);
      const fav = h('button.icon-btn.small.look-fav', {
        type: 'button',
        'aria-label': l.favorite ? `Unfavorite ${l.name}` : `Favorite ${l.name}`,
        'aria-pressed': String(Boolean(l.favorite)),
        'data-tip': l.favorite ? 'Remove favorite' : 'Favorite',
      }, icon('star', 13));
      fav.addEventListener('click', () => toggleFavoriteLook(l.id));

      const apply = h('button.btn.small.look-apply', {
        type: 'button',
        disabled: locked,
        'aria-pressed': String(Boolean(matches[idx])),
      },
        h('span.look-name', l.name),
      );
      apply.addEventListener('click', () => useLook(view, l, l.name));
      const badgeRow = badges.length
        ? h('span.look-badges', ...badges.map((b) => h('span.look-badge', b)))
        : null;

      const upd = h('button.icon-btn.small.look-update', {
        type: 'button',
        disabled: locked || !clipHas,
        'aria-label': `Update ${l.name}`,
        'data-tip': 'Update with current clip retouch',
      }, icon('refresh', 13));
      upd.addEventListener('click', () => {
        if (isLocked(view)) return;
        const updated = updateLook(l.id, view.clip);
        if (updated) toast(`Updated look "${updated.name}".`, { kind: 'success' });
      });

      const rename = h('button.icon-btn.small', {
        type: 'button',
        'aria-label': `Rename ${l.name}`,
        'data-tip': 'Rename',
      }, icon('pencil', 13));
      rename.addEventListener('click', async () => {
        const name = await promptDialog({ title: 'Rename look', label: 'Look name', value: l.name, confirm: 'Rename', maxLength: 80 });
        if (name === null) return;
        if (!renameLook(l.id, name)) toast('Look name cannot be blank.', { kind: 'warning' });
      });

      const del = h('button.icon-btn.small', {
        type: 'button',
        'aria-label': `Delete ${l.name}`,
        'data-tip': 'Delete',
      }, icon('trash', 13));
      del.addEventListener('click', async () => {
        if (await confirmDialog({ title: 'Delete look', message: `Delete the look "${l.name}"? Clips that use it keep their retouch.`, confirm: 'Delete', danger: true })) removeLook(l.id);
      });

      return h('div.look-row', { role: 'listitem' }, fav, apply, badgeRow, upd, rename, del);
    }));
  };

  render(true);
  view.bind(() => render(false));
  const el = propSection('Your looks', [list, empty], { actions: save });
  const filterFn = () => render(false);
  searchState.subs.add(filterFn);
  view.scope.onDispose(() => searchState.subs.delete(filterFn));
  follow(view, el, onLooksChanged, () => render(true));
  return el;
}

/* Segments ------------------------------------------------------------------- */

const SEGMENTS = [
  { id: 'face', label: 'Face', icon: 'retouch', make: (view) => [skinSection(view), faceSection(view)], on: (c) => Boolean(retouchAmounts(c.retouch) || skinFixNoLipsOn(c.retouch) || faceShapeAmounts(c.faceShape)) },
  { id: 'body', label: 'Body', icon: 'body', make: (view) => [bodySection(view)], on: (c) => Boolean(bodyShapeAmounts(c.bodyShape)) },
  { id: 'makeup', label: 'Makeup', icon: 'brush', make: makeupSections, on: (c) => Boolean(makeupAmounts(c.makeup) || c.retouch?.lips) },
  { id: 'hair', label: 'Hair', icon: 'scissors', make: (view) => [hairSection(view)], on: (c) => hairColorOn(c.hairColor) },
  { id: 'looks', label: 'Looks', icon: 'magic', make: (view) => [looksSection(view), yourLooksSection(view)], on: (c) => Boolean(hasRetouch(c) && (RETOUCH_LOOKS.some((l) => lookMatches(c, l)) || userLooks().some((l) => lookMatches(c, l)))) },
];

export function retouchTab(view, state = {}) {
  const segs = tabSet({
    label: 'Retouch',
    className: 'retouch-segs',
    more: true,
    items: SEGMENTS,
    value: state.retouchSub || 'face',
    onChange: (id) => {
      state.retouchSub = id;
      show(id);
    },
  });
  const marks = segs.list.querySelectorAll('.insp-tab');
  const dots = SEGMENTS.map((s, i) => {
    const dot = h('span.retouch-seg-dot', { 'aria-hidden': 'true', hidden: true });
    const sr = h('span.sr-only', '');
    marks[i].prepend(icon(s.icon, 14));
    marks[i].append(dot, sr);
    return { dot, sr };
  });
  const mark = () => {
    const c = view.clip;
    if (!c) return;
    SEGMENTS.forEach((s, i) => {
      const on = s.on(c);
      dots[i].dot.hidden = !on;
      dots[i].sr.textContent = on ? ' (in use)' : '';
    });
  };
  const headerHost = h('div.retouch-header-host');
  const show = (id) => {
    view.resetScope();
    headerHost.replaceChildren(retouchHeader(view));
    view.bind(mark);
    segs.panel.replaceChildren(...SEGMENTS.find((s) => s.id === id).make(view));
    mark();
  };
  show(segs.current);
  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(() => (segs.el.isConnected ? segs.fit() : ro.disconnect())) : null;
  ro?.observe(segs.el);
  queueMicrotask(() => segs.el.isConnected && segs.fit());
  return h('div.retouch-tab', headerHost, segs.el, segs.panel);
}
