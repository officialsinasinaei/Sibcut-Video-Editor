/**
 * Color > Wheels: shadows (lift), midtones (gamma), highlights (gain) and
 * offset. Drag a wheel's puck toward a hue to tint that tonal range (arrow
 * keys nudge it, double-click resets it); the slider under each wheel sets
 * its brightness. An overall intensity scales all four.
 */
import { h } from '../../lib/dom.js';
import { icon } from '../../lib/icons.js';
import { WHEELS, wheelVector, wheelHue, neutralWheel } from '../../model/color.js';
import { parseNumber } from '../controls.js';
import { slider, uidFor, keepFocus } from './common.js';
import { gradeSection, editGrade } from './color-common.js';

const wheelOf = (clip, id) => clip?.grade?.wheels?.[id] || neutralWheel();
const isNeutral = (w) => !w.x && !w.y && !w.l;
const DBLCLICK_SEAL_MS = 500;

/** Hue ring as a CSS conic gradient: hue h sits at math angle h (0 = right, counterclockwise). */
const RING = (() => {
  const stops = [];
  for (let a = 0; a <= 360; a += 15) stops.push(`hsl(${((90 - a) % 360 + 360) % 360} 85% 55%) ${a}deg`);
  return `conic-gradient(${stops.join(', ')})`;
})();

function wheelCard(view, def) {
  const label = def.label;
  const puck = h('span.wheel-puck', { 'aria-hidden': 'true' });
  const disk = h('div.wheel-disk', { tabindex: '0', role: 'slider', 'aria-label': `${label} color`, 'aria-valuemin': '0', 'aria-valuemax': '100', style: { '--ring': RING } }, puck);
  const set = (w, final, what = 'color') => editGrade(view, `${label} ${what}`, (g) => {
    g.wheels[def.id] = w;
  }, { key: `wheel-${def.id}-${what}`, final, enable: 'wheels' });

  const fromPointer = (e) => {
    const r = disk.getBoundingClientRect();
    const rad = r.width / 2 || 1;
    let x = (e.clientX - (r.left + rad)) / rad;
    let y = -(e.clientY - (r.top + r.height / 2)) / rad;
    const m = Math.hypot(x, y);
    if (m > 1) {
      x /= m;
      y /= m;
    }
    return [Math.round(x * 1000) / 1000, Math.round(y * 1000) / 1000];
  };
  let dragging = false;
  let moved = false;
  let downChanged = false;
  let clickSealTimer = 0;
  let fine = null; // Shift held: { px, py, x, y } where fine dragging started
  const clearClickSeal = () => {
    if (clickSealTimer) {
      clearTimeout(clickSealTimer);
      clickSealTimer = 0;
    }
  };
  view.scope.onDispose(clearClickSeal);
  disk.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    clearClickSeal();
    disk.focus({ preventScroll: true });
    dragging = true;
    moved = false;
    downChanged = false;
    fine = null;
    disk.setPointerCapture?.(e.pointerId);
    // The second press of a double-click (which centers the wheel) moves nothing.
    if (e.detail >= 2) return;
    const [x, y] = fromPointer(e);
    const cur = wheelOf(view.clip, def.id);
    if (cur.x !== x || cur.y !== y) {
      downChanged = true;
      set({ ...cur, x, y }, false);
    }
  });
  disk.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    moved = true;
    let [x, y] = fromPointer(e);
    if (e.shiftKey) {
      // Shift: a quarter of the pointer's movement, for fine adjustments.
      const cur = wheelOf(view.clip, def.id);
      fine ||= { px: x, py: y, x: cur.x, y: cur.y };
      x = fine.x + (x - fine.px) * 0.25;
      y = fine.y + (y - fine.py) * 0.25;
      const m = Math.hypot(x, y);
      if (m > 1) {
        x /= m;
        y /= m;
      }
    } else fine = null;
    set({ ...wheelOf(view.clip, def.id), x, y }, false);
  });
  const end = () => {
    if (!dragging) return;
    dragging = false;
    if (moved) view.store.seal();
    else if (downChanged) {
      // Keep the step open briefly so a double-click's centering joins it, then seal.
      clearClickSeal();
      clickSealTimer = setTimeout(() => {
        clickSealTimer = 0;
        view.store.seal();
      }, DBLCLICK_SEAL_MS);
    }
    downChanged = false;
  };
  disk.addEventListener('pointerup', end);
  disk.addEventListener('pointercancel', end);
  disk.addEventListener('lostpointercapture', end);
  disk.addEventListener('dblclick', () => {
    clearClickSeal();
    set({ ...wheelOf(view.clip, def.id), x: 0, y: 0 }, true);
  });
  let diskKeyMoved = false;
  disk.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 0.05 : 0.01;
    const w = wheelOf(view.clip, def.id);
    let { x, y } = w;
    if (e.key === 'ArrowLeft') x -= step;
    else if (e.key === 'ArrowRight') x += step;
    else if (e.key === 'ArrowUp') y += step;
    else if (e.key === 'ArrowDown') y -= step;
    else if (e.key === 'Home' || e.key === 'Delete' || e.key === 'Backspace') {
      x = 0;
      y = 0;
    } else return;
    e.preventDefault();
    e.stopPropagation();
    const m = Math.hypot(x, y);
    if (m > 1) {
      x /= m;
      y /= m;
    }
    const nx = Math.round(x * 1000) / 1000;
    const ny = Math.round(y * 1000) / 1000;
    if (nx !== w.x || ny !== w.y) {
      diskKeyMoved = true;
      set({ ...w, x: nx, y: ny }, false);
    }
  });
  const endDiskKeys = (e) => {
    if (!diskKeyMoved) return;
    if (e?.type === 'keyup' && !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'Delete', 'Backspace'].includes(e.key)) return;
    diskKeyMoved = false;
    view.store.seal();
  };
  disk.addEventListener('keyup', endDiskKeys);
  disk.addEventListener('blur', () => {
    endDiskKeys();
    if (clickSealTimer) {
      clearClickSeal();
      view.store.seal();
    }
  });

  const levelId = uidFor('level');
  const level = h('input.wheel-level', { type: 'range', id: levelId, min: -100, max: 100, step: 1, value: 0, 'aria-label': `${label} brightness`, 'data-tip': 'Double-click to reset brightness' });
  const levelNum = h('input.num-input.wheel-level-num', { type: 'text', inputMode: 'decimal', value: '0', 'aria-label': `${label} brightness value`, spellcheck: false });
  // Only an active drag holds the slider; a focused one follows undo.
  let levelDrag = false;
  level.addEventListener('pointerdown', () => (levelDrag = true));
  const releaseLevel = () => (levelDrag = false);
  level.addEventListener('pointerup', releaseLevel);
  level.addEventListener('pointercancel', releaseLevel);
  level.addEventListener('lostpointercapture', releaseLevel);
  // Keys held on the slider make one undo step, ended on key up, as a drag does.
  let levelKeys = false;
  level.addEventListener('keydown', (e) => {
    if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End'].includes(e.key)) levelKeys = true;
  });
  const endLevelKeys = () => {
    if (!levelKeys) return;
    levelKeys = false;
    view.store.seal();
  };
  level.addEventListener('keyup', endLevelKeys);
  level.addEventListener('blur', endLevelKeys);
  level.addEventListener('input', () => {
    levelNum.value = String(Math.round(Number(level.value)));
    set({ ...wheelOf(view.clip, def.id), l: Number(level.value) }, false, 'brightness');
  });
  level.addEventListener('change', () => {
    levelDrag = false;
    set({ ...wheelOf(view.clip, def.id), l: Number(level.value) }, !levelKeys, 'brightness');
  });
  level.addEventListener('dblclick', () => set({ ...wheelOf(view.clip, def.id), l: 0 }, true, 'brightness'));

  const commitLevelNum = () => {
    const raw = parseNumber(levelNum.value);
    const cur = wheelOf(view.clip, def.id).l;
    if (!Number.isFinite(raw)) {
      levelNum.value = String(Math.round(cur));
      return;
    }
    const v = Math.min(100, Math.max(-100, Math.round(raw)));
    levelNum.value = String(v);
    level.value = String(v);
    level.style.setProperty('--pct', `${(v + 100) / 2}%`);
    if (v !== cur) set({ ...wheelOf(view.clip, def.id), l: v }, true, 'brightness');
  };
  levelNum.addEventListener('change', commitLevelNum);
  levelNum.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      commitLevelNum();
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      const cur = wheelOf(view.clip, def.id).l;
      const step = (e.key === 'ArrowUp' ? 1 : -1) * (e.shiftKey ? 10 : 1);
      const v = Math.min(100, Math.max(-100, Math.round(cur + step)));
      levelNum.value = String(v);
      level.value = String(v);
      level.style.setProperty('--pct', `${(v + 100) / 2}%`);
      if (v !== cur) set({ ...wheelOf(view.clip, def.id), l: v }, false, 'brightness');
    }
  });
  levelNum.addEventListener('keyup', (e) => {
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') view.store.seal();
  });

  const vals = ['R', 'G', 'B'].map((c) => h(`span.wheel-val.${c.toLowerCase()}`));
  const reset = h('button.icon-btn.small', { type: 'button', 'aria-label': `Reset ${label}`, 'data-tip': 'Reset' }, icon('rotateLeft', 13));
  // The button turns off once the wheel is neutral; focus goes to the wheel.
  reset.addEventListener('click', () => keepFocus(() => set(neutralWheel(), true, 'reset'), () => disk));

  const paint = () => {
    const w = wheelOf(view.clip, def.id);
    puck.style.left = `${50 + w.x * 50}%`;
    puck.style.top = `${50 - w.y * 50}%`;
    const amount = Math.round(Math.min(1, Math.hypot(w.x, w.y)) * 100);
    disk.setAttribute('aria-valuenow', String(amount));
    disk.setAttribute('aria-valuetext', amount ? `hue ${Math.round(wheelHue(w))} degrees, strength ${amount} percent` : 'neutral');
    if (!levelDrag) level.value = String(w.l);
    if (document.activeElement !== levelNum) levelNum.value = String(Math.round(w.l));
    level.style.setProperty('--pct', `${(w.l + 100) / 2}%`);
    const v = wheelVector(def.id, w, view.clip?.grade?.wheels?.intensity ?? 100);
    vals.forEach((el, i) => (el.textContent = `${v[i] >= 0 ? '+' : ''}${v[i].toFixed(2)}`));
    reset.disabled = isNeutral(w);
    card.classList.toggle('changed', !isNeutral(w));
  };
  const card = h('div.wheel-card',
    h('div.wheel-head', h('span.wheel-title', def.label, h('span.wheel-hint', def.hint)), reset),
    disk,
    h('label.sr-only', { for: levelId }, `${label} brightness`),
    h('div.wheel-level-row', level, levelNum),
    h('div.wheel-vals', { 'aria-label': `${label} red, green and blue change` }, vals),
  );
  paint();
  view.bind(paint);
  return card;
}

export function wheelsTab(view) {
  const intensity = slider(view, {
    label: 'Intensity',
    min: 0,
    max: 100,
    unit: '%',
    resetTo: 100,
    get: (c) => Math.round(c.grade?.wheels?.intensity ?? 100),
    set: (v, final) => editGrade(view, 'Wheels intensity', (g) => {
      g.wheels.intensity = v;
    }, { key: 'wheels-intensity', final, enable: 'wheels' }),
  });
  return h('div.wheels-tab', gradeSection(view, {
    id: 'wheels',
    title: 'Color wheels',
    children: [
      intensity.el,
      h('div.wheel-grid', WHEELS.map((w) => wheelCard(view, w))),
      h('p.curve-help', 'Drag toward a color to tint that range; hold Shift for finer control. Double-click a wheel or brightness slider to reset it.'),
    ],
    onReset: () => editGrade(view, 'Reset color wheels', (g) => {
      g.wheels = { intensity: 100, shadows: neutralWheel(), midtones: neutralWheel(), highlights: neutralWheel(), offset: neutralWheel() };
    }),
  }));
}
