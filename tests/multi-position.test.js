// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { EditorStore } from '../src/model/store.js';
import { createActions } from '../src/ui/actions.js';
import { multiView } from '../src/ui/inspector/multi.js';
import { fixture, clip, onMain, s } from './helpers.js';
import * as T from '../src/model/timeline.js';

function setupMulti(clipsToAdd) {
  const p = fixture();
  p.settings.width = 1080;
  p.settings.height = 1920;
  for (const c of clipsToAdd) {
    if (c.type === 'video' || c.type === 'image') onMain(p, c);
    else T.addClip(p, c, { ripple: false });
  }
  const store = new EditorStore(p);
  const actions = createActions({ store, player: { playing: false, pause() {} }, media: {}, commands: {} });
  store.select(clipsToAdd.map((c) => c.id));
  const view = multiView({ store, actions });
  document.body.append(view.el);
  return { p, store, actions, view };
}

afterEach(() => {
  document.body.replaceChildren();
});

describe('multi-clip Position X and Position Y', () => {
  it('edits Position X and Position Y independently on selected clips and subtitles, clearing only that axis keyframes', () => {
    const a = clip('text', 0, 2, {
      text: 'One',
      caption: true,
      transform: { x: 0.1, y: 0.25, scale: 1, rotation: 0 },
      keyframes: { x: [{ t: 0, v: 0.1 }], y: [{ t: 0, v: 0.25 }] },
    });
    const b = clip('text', 2, 2, {
      text: 'Two',
      caption: true,
      transform: { x: -0.2, y: 0.1, scale: 1, rotation: 0 },
    });
    const { store, view } = setupMulti([a, b]);

    const xInput = view.el.querySelector('input[type=range][aria-label="Position X"]');
    const yInput = view.el.querySelector('input[type=range][aria-label="Position Y"]');
    expect(xInput).toBeTruthy();
    expect(yInput).toBeTruthy();
    expect(Number(xInput.min)).toBe(-1080);
    expect(Number(xInput.max)).toBe(1080);
    expect(Number(yInput.min)).toBe(-1920);
    expect(Number(yInput.max)).toBe(1920);
    // Reflects first selected clip: x = 0.1 * 1080 = 108, y = -0.25 * 1920 = -480
    expect(Number(xInput.value)).toBe(108);
    expect(Number(yInput.value)).toBe(-480);

    // Edit Position X -> updates x on both, leaves y untouched, clears keyframes.x only
    xInput.value = '270';
    xInput.dispatchEvent(new Event('input', { bubbles: true }));
    expect(a.transform.x).toBeCloseTo(270 / 1080, 6);
    expect(b.transform.x).toBeCloseTo(270 / 1080, 6);
    expect(a.transform.y).toBeCloseTo(0.25, 6);
    expect(b.transform.y).toBeCloseTo(0.1, 6);
    expect(a.keyframes.x).toBeUndefined();
    expect(a.keyframes.y).toHaveLength(1);

    // Edit Position Y -> updates y on both (Y grows upward, so +480px => y = -0.25), clears keyframes.y
    yInput.value = '480';
    yInput.dispatchEvent(new Event('input', { bubbles: true }));
    expect(a.transform.y).toBeCloseTo(-480 / 1920, 6);
    expect(b.transform.y).toBeCloseTo(-480 / 1920, 6);
    expect(a.keyframes.y).toBeUndefined();

    // Reset position resets both X and Y to 0 in one undo step
    const resetBtn = [...view.el.querySelectorAll('button')].find((btn) => btn.textContent.includes('Reset position'));
    expect(resetBtn).toBeTruthy();
    resetBtn.click();
    expect(a.transform.x).toBe(0);
    expect(a.transform.y).toBe(0);
    expect(b.transform.x).toBe(0);
    expect(b.transform.y).toBe(0);

    store.undo();
    const afterUndo = T.allClips(store.project).find((c) => c.id === a.id);
    expect(afterUndo.transform.y).toBeCloseTo(-480 / 1920, 6);
  });

  it('does not show Position controls when only audio clips are selected', () => {
    const a1 = clip('audio', 0, 2);
    const a2 = clip('audio', 2, 2);
    const { view } = setupMulti([a1, a2]);

    expect(view.el.querySelector('input[type=range][aria-label="Position X"]')).toBeNull();
    expect(view.el.querySelector('input[type=range][aria-label="Position Y"]')).toBeNull();
    expect([...view.el.querySelectorAll('button')].some((btn) => btn.textContent.includes('Reset position'))).toBe(false);
  });
});
