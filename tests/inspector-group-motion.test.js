import { describe, it, expect, afterEach } from 'vitest';
import { fixture, clip, onMain, s } from './helpers.js';
import { createCompound, breakApart } from '../src/model/compound.js';
import { mainTrack, setSpeed } from '../src/model/timeline.js';
import { EditorStore } from '../src/model/store.js';
import { createActions } from '../src/ui/actions.js';
import { createInspector } from '../src/ui/inspector/index.js';
import { Compositor } from '../src/engine/compositor.js';
import { boxHalf } from '../src/lib/geometry.js';
import { evaluate } from '../src/engine/scene.js';

HTMLCanvasElement.prototype.getContext = () => null;
const FREE = { ripple: false, linkOverlays: false };
let env;
function setup({ nested = false } = {}) {
  const p = fixture();
  const [v] = onMain(p, clip('video', 0, 4), clip('video', 4, 2));
  let c = createCompound(p, [v.id], FREE);
  c.name = 'Opening motion';
  c.keyframes.x = [{ t: 0, v: 0, ease: 'linear' }, { t: s(4), v: 0.4, ease: 'linear' }];
  c.transform.scale = 0.5;
  if (nested) {
    const outer = createCompound(p, [c.id], FREE);
    outer.name = 'Outer motion'; outer.transform.x = 0.2; outer.transform.scale = 0.8; outer.opacity = 0.4;
    [c] = breakApart(p, outer.id, FREE);
  }
  const [child] = breakApart(p, c.id, FREE);
  setSpeed(p, child.id, 2, FREE);
  const store = new EditorStore(p);
  const ctx = { store }; ctx.actions = createActions(ctx);
  const inspector = createInspector(ctx);
  document.body.append(inspector.el);
  store.select(child.id);
  inspector.showTab('groupMotion');
  env = { ctx, store, inspector, el: inspector.el };
  return env;
}
const field = label => [...env.el.querySelectorAll('.field')].find(f => f.querySelector('.field-label')?.textContent === label);
const parent = () => env.store.selected.clip.inherited[0].parent;
function change(label, value) {
  const input = field(label).querySelector('.num-input');
  input.value = String(value); input.dispatchEvent(new Event('change', { bubbles: true }));
}
afterEach(() => { env?.inspector.dispose(); env?.el.remove(); env = null; document.querySelectorAll('.toast').forEach(t => t.remove()); });

describe('retained group motion controls', () => {
  it('shows familiar units, edits retained motion, and follows undo and the playhead', () => {
    const { store } = setup();
    expect(field('Group').querySelector('select').selectedOptions[0].textContent).toBe('Opening motion');
    expect(field('Scale').querySelector('.num-input').value).toBe('50');
    store.seek(s(0.5));
    expect(Number(field('Position X').querySelector('.num-input').value)).toBeCloseTo(192);
    change('Scale', 75);
    expect(parent().transform.scale).toBe(0.75);
    expect(store.selected.clip.transform.scale).toBe(1);
    store.undo();
    expect(field('Scale').querySelector('.num-input').value).toBe('50');
    change('Position Y', 108);
    expect(parent().transform.y).toBeCloseTo(-0.1);
  });

  it('keys and navigates in the former compound clock after a speed change', () => {
    const { store } = setup();
    store.seek(s(0.5));
    change('Position X', 384);
    expect(parent().keyframes.x.map(k => k.t)).toEqual([0, s(1), s(4)]);
    field('Position X').querySelector('[aria-label="Next Position X keyframe"]').click();
    expect(store.time).toBe(s(2));
    field('Position X').querySelector('[aria-label="Previous Position X keyframe"]').click();
    expect(store.time).toBe(s(0.5));
    field('Position X').querySelector('.kf-btn').click();
    expect(parent().keyframes.x).toHaveLength(2);
  });

  it('refuses keyed edits off the clip and all edits on locked tracks', () => {
    const { store } = setup();
    store.seek(s(3));
    const before = JSON.stringify(parent().keyframes);
    change('Position X', 700);
    expect(JSON.stringify(parent().keyframes)).toBe(before);
    store.seek(s(0.5));
    store.update('Lock', p => { mainTrack(p).locked = true; });
    change('Scale', 200);
    expect(parent().transform.scale).toBe(0.5);
    expect(field('Scale').querySelector('.num-input').value).toBe('50');
  });

  it('removes group motion as one undoable edit and restores its tab on undo', () => {
    const { store, el } = setup();
    store.seek(s(0.5));
    const before = evaluate(store.project, store.time)[0];
    [...el.querySelectorAll('button')].find(b => b.textContent === 'Remove group motion').click();
    expect(store.selected.clip.inherited).toBeUndefined();
    expect([...el.querySelectorAll('[role=tab]')].some(t => t.textContent === 'Group motion')).toBe(false);
    store.undo();
    expect([...el.querySelectorAll('[role=tab]')].some(t => t.textContent === 'Group motion')).toBe(true);
    expect(evaluate(store.project, store.time)[0].x).toBe(before.x);
  });
  it('removes one nested group while retaining the outer group and its editable controls', () => {
    const { store, el } = setup({ nested: true });
    const remove = () => [...el.querySelectorAll('button')].find(b => b.textContent === 'Remove group motion').click();
    expect([...field('Group').querySelector('select').options].map(o => o.textContent)).toEqual(['Opening motion', 'Outer motion']);
    remove();
    expect([...field('Group').querySelector('select').options].map(o => o.textContent)).toEqual(['Outer motion']);
    const layer = evaluate(store.project, 0)[0];
    expect(layer.x).toBeCloseTo(0.2);
    expect(layer.scale).toBeCloseTo(0.8);
    expect(layer.opacity).toBeCloseTo(0.4);
    change('Scale', 90);
    expect(evaluate(store.project, 0)[0].scale).toBeCloseTo(0.9);
    remove();
    expect(store.selected.clip.inherited).toBeUndefined();
  });

  it('keeps media clock records out of the group picker and cleans them up on removal', () => {
    const { ctx, store, el, inspector } = setup();
    const id = store.selected.clip.id;
    ctx.actions.replaceClip(id, store.project.assets.silent);
    inspector.showTab('groupMotion');
    expect([...field('Group').querySelector('select').options].map(o => o.textContent)).toEqual(['Opening motion']);
    store.seek(s(0.5));
    change('Position X', 384);
    expect(store.selected.clip.inherited[0].parent.inherited[0].parent.keyframes.x.find(k => k.t === s(1)).v).toBe(0.2);
    [...el.querySelectorAll('button')].find(b => b.textContent === 'Remove group motion').click();
    expect(store.selected.clip.inherited).toBeUndefined();
  });

  it('uses preview-frame tolerance when toggling a sped-up group keyframe', () => {
    const { store } = setup();
    store.seek(s(0.5)); change('Position X', 384);
    store.seek(s(0.49));
    const key = field('Position X').querySelector('.kf-btn');
    expect(key.getAttribute('aria-pressed')).toBe('true');
    key.click();
    expect(parent().keyframes.x).toHaveLength(2);
  });

  it('does not offer controls for an empty timing-only record', () => {
    const { store, el } = setup();
    store.update('Empty timing', p => {
      mainTrack(p).clips[0].inherited[0].parent.clockOnly = true;
    });
    expect([...el.querySelectorAll('[role=tab]')].some(t => t.textContent === 'Group motion')).toBe(false);
  });

  it('edits, keys and resets the retained group axes with undo', () => {
    const { store, el } = setup();
    const uniform = () => field('Uniform scale').querySelector('[role=switch]');
    uniform().click();
    expect(parent().transform.uniform).toBe(false);
    expect(field('Scale X').hidden).toBe(false);
    change('Scale X', 170); change('Scale Y', 60);
    expect(parent().transform.sx).toBe(1.7);
    expect(parent().transform.sy).toBe(0.6);
    field('Scale X').querySelector('.kf-btn').click();
    store.seek(s(0.5)); change('Scale X', 230);
    expect(parent().keyframes.sx.map(k => k.t)).toEqual([0, s(1)]);
    uniform().click();
    expect(parent().keyframes.sx).toBeUndefined();
    expect(parent().transform.sx).toBeUndefined();
    store.undo();
    expect(parent().keyframes.sx).toHaveLength(2);
    expect(field('Scale X').hidden).toBe(false);
  });

  it('aligns the rendered sheared bounds and undoes both local position changes together', () => {
    const { ctx, store, inspector, el } = setup();
    store.update('Group axes', () => {
      Object.assign(parent().transform, { uniform: false, sx: 1.7, sy: 0.6, rotation: 35, flipH: true });
      store.selected.clip.transform.rotation = 23;
      store.selected.clip.transform.scale = 0.4;
    });
    const { width: W, height: H } = store.project.settings;
    const comp = Object.assign(Object.create(Compositor.prototype), { projW: W, projH: H });
    ctx.player = { boxFor: l => comp.layerBox(l, { width: W, height: H }) };
    inspector.showTab('video'); store.seek(s(0.5));
    const before = structuredClone(store.selected.clip.transform);
    for (const edge of ['left', 'right', 'top', 'bottom', 'hcenter', 'vcenter']) {
      el.querySelector(`[data-align=${edge}]`).click();
      const layer = evaluate(store.project, store.time)[0];
      const b = ctx.player.boxFor(layer), half = boxHalf(b, layer.rotation);
      const value = { left: b.cx - half.w, right: b.cx + half.w, top: b.cy - half.h, bottom: b.cy + half.h, hcenter: b.cx, vcenter: b.cy }[edge];
      expect(value).toBeCloseTo({ left: 0, right: W, top: 0, bottom: H, hcenter: W / 2, vcenter: H / 2 }[edge], 7);
      store.undo();
      expect(store.selected.clip.transform).toEqual(before);
    }
  });

  it('rounds getters so Enter on unchanged values creates no spurious undo step', () => {
    const { store } = setup();
    store.update('Unaligned floats', () => {
      const c = parent();
      c.transform.x = 0.10000000000000002;
      c.transform.scale = 0.5000000000000001;
      c.transform.rotation = 12.34;
      c.fadeIn = 1_040_000;
      c.animIn = { id: 'fade-in', duration: 1_040_000 };
    });
    const steps = store.history.undoStack.length;
    for (const label of ['Position X', 'Scale', 'Rotation', 'Fade in', 'In duration']) {
      const num = field(label).querySelector('.num-input');
      num.focus();
      num.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    }
    expect(store.history.undoStack.length).toBe(steps);
  });

  it('recomputes fade and animation max bounds dynamically and clamps durations in setters', () => {
    const { store } = setup();
    store.update('Set group media', () => {
      const c = parent();
      c.duration = 4 * 1e6;
      c.fadeIn = 1 * 1e6;
      c.fadeOut = 1 * 1e6;
      c.animIn = { id: 'fade-in', duration: 1 * 1e6 };
      c.animOut = { id: 'fade-out', duration: 1 * 1e6 };
    });
    const fadeInRange = field('Fade in').querySelector('input[type=range]');
    const inDurRange = field('In duration').querySelector('input[type=range]');
    expect(Number(fadeInRange.max)).toBe(3);
    expect(Number(inDurRange.max)).toBe(3);
    expect(parseFloat(inDurRange.style.getPropertyValue('--pct'))).toBeCloseTo(((1 - 0.1) / (3 - 0.1)) * 100, 1);

    // Increasing fadeOut/animOut shrinks fadeIn/inDur max and updates --pct
    change('Fade out', 2.5);
    change('Out duration', 2.5);
    expect(Number(fadeInRange.max)).toBe(1.5);
    expect(Number(inDurRange.max)).toBe(1.5);
    expect(parseFloat(fadeInRange.style.getPropertyValue('--pct'))).toBeCloseTo((1 / 1.5) * 100, 1);
    expect(parseFloat(inDurRange.style.getPropertyValue('--pct'))).toBeCloseTo(((1 - 0.1) / (1.5 - 0.1)) * 100, 1);

    // Clamping via setter prevents exceeding clip duration minus sibling
    store.update('Try oversized fade', () => { parent().fadeIn = 0; });
    change('Fade in', 10);
    expect(parent().fadeIn).toBe(1.5 * 1e6);
    change('In duration', 10);
    expect(parent().animIn.duration).toBe(1.5 * 1e6);
  });

});
