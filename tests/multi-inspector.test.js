// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { EditorStore } from '../src/model/store.js';
import { createActions } from '../src/ui/actions.js';
import { multiView } from '../src/ui/inspector/multi.js';
import { MAX_CLIP_EFFECTS } from '../src/model/clip-effects.js';
import { COLOR_KEYS } from '../src/model/text-style.js';
import { loadDeviceFonts, _resetDeviceFontsForTest } from '../src/engine/font-registry.js';
import { fixture, clip, onMain } from './helpers.js';
import { US } from '../src/lib/time.js';
import * as T from '../src/model/timeline.js';

function setupMulti(clipsToAdd, { lockedIds = [], favoriteColors = [] } = {}) {
  const p = fixture();
  if (favoriteColors.length) p.favoriteColors = [...favoriteColors];
  for (const c of clipsToAdd) {
    if (c.type === 'video' || c.type === 'image') onMain(p, c);
    else T.addClip(p, c, { ripple: false });
  }
  for (const id of lockedIds) {
    const f = T.findClip(p, id);
    if (f) f.track.locked = true;
  }
  const store = new EditorStore(p);
  const actions = createActions({ store, player: { playing: false, pause() {} }, media: {}, commands: {} });
  store.select(clipsToAdd.map((c) => c.id));
  const view = multiView({ store, actions });
  document.body.append(view.el);
  store.on('change', () => view.scope.update());
  return { p, store, actions, view };
}

const sectionByTitle = (el, title) =>
  [...el.querySelectorAll('.prop-section')].find(
    (s) => s.querySelector('.section-toggle')?.textContent.trim() === title,
  ) || null;

afterEach(() => {
  document.body.replaceChildren();
});

describe('multi-inspector Fill / Color', () => {
  it('hides Fill / Color when no text clips are selected', () => {
    const v1 = clip('video', 0, 2);
    const v2 = clip('video', 2, 2);
    const { view } = setupMulti([v1, v2]);
    expect(sectionByTitle(view.el, 'Fill / Color')).toBeNull();
  });

  it('updates fill color on unlocked text clips, clears color keyframes, and supports undo', () => {
    const t1 = clip('text', 0, 2, {
      text: 'One',
      style: { font: 'Poppins', size: 48, color: '#ffffff', fillType: 'gradient' },
      keyframes: {
        [COLOR_KEYS[0]]: [{ t: 0, v: 255 }],
        [COLOR_KEYS[1]]: [{ t: 0, v: 255 }],
        [COLOR_KEYS[2]]: [{ t: 0, v: 255 }],
      },
    });
    const t2 = clip('text', 2, 2, {
      text: 'Two',
      style: { font: 'Poppins', size: 48, color: '#00ff00', fillType: 'solid' },
    });
    const v1 = clip('video', 0, 4);
    const { store, view } = setupMulti([t1, t2, v1], {
      favoriteColors: ['#ff3366', '#11aaff'],
    });

    const sec = sectionByTitle(view.el, 'Fill / Color');
    expect(sec).toBeTruthy();

    const hexInput = sec.querySelector('.hex-input');
    expect(hexInput).toBeTruthy();
    const beforeUndo = store.history.undoStack.length;
    hexInput.value = '#ff0000';
    hexInput.dispatchEvent(new Event('change', { bubbles: true }));

    expect(t1.style.color).toBe('#ff0000');
    expect(t1.style.fillType).toBe('solid');
    expect(t1.keyframes).toBeUndefined();
    expect(t2.style.color).toBe('#ff0000');
    expect(store.history.undoStack.length).toBe(beforeUndo + 1);

    // Undo restores previous colors and keyframes
    store.undo();
    const afterUndo = T.findClip(store.project, t1.id).clip;
    expect(afterUndo.style.color).toBe('#ffffff');
    expect(afterUndo.style.fillType).toBe('gradient');
    expect(afterUndo.keyframes[COLOR_KEYS[0]]).toHaveLength(1);
  });

  it('skips locked tracks when changing fill color', () => {
    const t1 = clip('text', 0, 2, { style: { font: 'Poppins', size: 48, color: '#ffffff' } });
    // Overlap so t2 is placed on a separate track that can be locked independently.
    const t2 = clip('text', 0, 2, { style: { font: 'Poppins', size: 48, color: '#222222' } });
    const { p, view } = setupMulti([t1, t2]);
    expect(T.findClip(p, t1.id).track.id).not.toBe(T.findClip(p, t2.id).track.id);
    T.findClip(p, t2.id).track.locked = true;

    const hexInput = sectionByTitle(view.el, 'Fill / Color').querySelector('.hex-input');
    hexInput.value = '#abcdef';
    hexInput.dispatchEvent(new Event('change', { bubbles: true }));

    expect(t1.style.color).toBe('#abcdef');
    expect(t2.style.color).toBe('#222222');
  });
});

describe('multi-inspector Animation', () => {
  it('hides Animation for pure audio selection', () => {
    const a1 = clip('audio', 0, 2);
    const a2 = clip('audio', 2, 2);
    const { view } = setupMulti([a1, a2]);
    expect(sectionByTitle(view.el, 'Animation')).toBeNull();
  });

  it('shows text-only animations only when all animation-capable clips are text', () => {
    const t1 = clip('text', 0, 2);
    const t2 = clip('text', 2, 2);
    const textOnly = setupMulti([t1, t2]);
    const textOpts = [...sectionByTitle(textOnly.view.el, 'Animation').querySelectorAll('select option')].map((o) => o.value);
    expect(textOpts).toContain('typewriter');

    document.body.replaceChildren();
    const t3 = clip('text', 0, 2);
    const v1 = clip('video', 0, 2);
    const mixed = setupMulti([t3, v1]);
    const mixedOpts = [...sectionByTitle(mixed.view.el, 'Animation').querySelectorAll('select option')].map((o) => o.value);
    expect(mixedOpts).not.toContain('typewriter');
    expect(mixedOpts).toContain('fade-in');
  });

  it('preserves and displays an applied textOnly animation in mixed text+video selections', () => {
    const t = clip('text', 0, 2, { animIn: { id: 'typewriter', duration: 600_000 } });
    const v = clip('video', 0, 2);
    const { store, view } = setupMulti([v, t]);
    const sec = sectionByTitle(view.el, 'Animation');
    const select = sec.querySelector('select');
    expect(select.value).toBe('typewriter');
    expect(sec.querySelector('input[type=range][aria-label="Duration"]').closest('.field').hidden).toBe(false);

    // Clearing removes the temporary textOnly option cleanly
    select.value = '';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    expect(select.value).toBe('');
    expect([...select.options].map((o) => o.value)).not.toContain('typewriter');

    // Undo restores it cleanly
    store.undo();
    expect(select.value).toBe('typewriter');
  });

  it('recomputes --pct when dynamic bounds change on position and animation duration sliders', () => {
    const v1 = clip('video', 0, 4, { transform: { x: 0.5, y: 0, scale: 1, rotation: 0 }, animIn: { id: 'fade-in', duration: 1 * US } });
    const v2 = clip('video', 4, 4, { transform: { x: 0.5, y: 0, scale: 1, rotation: 0 }, animIn: { id: 'fade-in', duration: 1 * US } });
    const { store, view } = setupMulti([v1, v2]);

    const posX = view.el.querySelector('input[type=range][aria-label="Position X"]');
    expect(parseFloat(posX.style.getPropertyValue('--pct'))).toBeCloseTo(75, 0);
    posX.focus();
    store.update('Resize canvas', (p) => { p.settings.width = 1000; }, { structural: false });
    expect(Number(posX.max)).toBe(1000);
    expect(parseFloat(posX.style.getPropertyValue('--pct'))).toBeCloseTo(((Number(posX.value) + 1000) / 2000) * 100, 1);

    const durRange = view.el.querySelector('input[type=range][aria-label="Duration"]');
    store.update('Trim clips', (p) => {
      T.findClip(p, v1.id).clip.duration = 2.1 * US;
      T.findClip(p, v2.id).clip.duration = 2.1 * US;
    }, { structural: false });
    expect(Number(durRange.max)).toBe(2.1);
    expect(parseFloat(durRange.style.getPropertyValue('--pct'))).toBeCloseTo(((1 - 0.1) / (2.1 - 0.1)) * 100, 1);
  });

  it('applies animation clamped to each clip max duration, updates duration, and clears with None', () => {
    const shortClip = clip('video', 0, 0.3);
    const longClip = clip('video', 0.3, 4);
    const { store, view } = setupMulti([shortClip, longClip]);

    const sec = sectionByTitle(view.el, 'Animation');
    const select = sec.querySelector('select');
    const durRange = sec.querySelector('input[type=range][aria-label="Duration"]');

    const beforeUndo = store.history.undoStack.length;
    select.value = 'fade-in';
    select.dispatchEvent(new Event('change', { bubbles: true }));

    expect(shortClip.animIn?.id).toBe('fade-in');
    expect(shortClip.animIn.duration).toBeLessThanOrEqual(0.3 * US);
    expect(longClip.animIn?.id).toBe('fade-in');
    expect(store.history.undoStack.length).toBe(beforeUndo + 1);

    // Increase duration to 2s -> shortClip stays clamped to its max duration
    durRange.value = '2';
    durRange.dispatchEvent(new Event('input', { bubbles: true }));
    durRange.dispatchEvent(new Event('change', { bubbles: true }));
    expect(shortClip.animIn.duration).toBe(Math.round(0.3 * US));
    expect(longClip.animIn.duration).toBe(2 * US);

    // Clear with None
    select.value = '';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    expect(shortClip.animIn).toBeNull();
    expect(longClip.animIn).toBeNull();
  });
});

describe('multi-inspector Effects', () => {
  it('hides Effects for pure audio selection', () => {
    const a1 = clip('audio', 0, 2);
    const a2 = clip('audio', 2, 2);
    const { view } = setupMulti([a1, a2]);
    expect(sectionByTitle(view.el, 'Effects')).toBeNull();
  });

  it('adds effects respecting MAX_CLIP_EFFECTS, shows partial count, toggles, removes one, and removes all', () => {
    const v1 = clip('video', 0, 2);
    const t1 = clip('text', 0, 2);
    const a1 = clip('audio', 0, 2);
    const { store, view } = setupMulti([v1, t1, a1]);

    const sec = sectionByTitle(view.el, 'Effects');
    expect(sec).toBeTruthy();

    const addSel = sec.querySelector('select.clipfx-add');
    const beforeUndo = store.history.undoStack.length;
    addSel.value = 'blur';
    addSel.dispatchEvent(new Event('change', { bubbles: true }));

    expect(v1.effects?.map((e) => e.id)).toEqual(['blur']);
    expect(t1.effects?.map((e) => e.id)).toEqual(['blur']);
    expect(a1.effects).toBeUndefined();
    expect(store.history.undoStack.length).toBe(beforeUndo + 1);

    // Toggle blur off across both clips
    const sw = sec.querySelector('.multi-fx-row button[role=switch]');
    expect(sw.getAttribute('aria-checked')).toBe('true');
    sw.click();
    expect(v1.effects[0].off).toBe(true);
    expect(t1.effects[0].off).toBe(true);
    expect(sec.querySelector('.multi-fx-row button[role=switch]').getAttribute('aria-checked')).toBe('false');

    // Partial effect badge when only one clip has vignette
    store.update('Seed vignette', (p) => {
      T.findClip(p, v1.id).clip.effects.push({ id: 'vignette', params: {} });
    });
    const rows = [...sec.querySelectorAll('.multi-fx-row')];
    const vigRow = rows.find((r) => r.textContent.includes('Vignette'));
    expect(vigRow.querySelector('.multi-fx-count')?.textContent).toBe('1/2');

    // Remove single effect
    vigRow.querySelector('button[aria-label="Remove Vignette"]').click();
    expect(v1.effects.map((e) => e.id)).toEqual(['blur']);

    // Respect MAX_CLIP_EFFECTS
    for (let i = 0; i < MAX_CLIP_EFFECTS + 2; i++) {
      addSel.value = 'glow';
      addSel.dispatchEvent(new Event('change', { bubbles: true }));
    }
    expect(v1.effects.length).toBe(MAX_CLIP_EFFECTS);
    expect(t1.effects.length).toBe(MAX_CLIP_EFFECTS);

    // Remove all
    const removeAll = [...sec.querySelectorAll('button')].find((b) => b.textContent.includes('Remove all'));
    removeAll.click();
    expect(v1.effects).toBeUndefined();
    expect(t1.effects).toBeUndefined();
  });
});

describe('multi-inspector Mixed indicators and consistent limits', () => {
  it('shows Mixed when selected clips disagree and aligns font size bounds with single-clip', () => {
    const t1 = clip('text', 0, 2, { text: 'One', opacity: 0.4, style: { font: 'Poppins', size: 8, color: '#ffffff' } });
    const t2 = clip('text', 2, 2, { text: 'Two', opacity: 0.9, style: { font: 'Inter', size: 250, color: '#00ff00' } });
    const { view } = setupMulti([t1, t2]);
    const field = (label) => [...view.el.querySelectorAll('.field')].find((f) => f.querySelector('.field-label')?.textContent === label);

    expect(field('Opacity').classList.contains('is-mixed')).toBe(true);
    expect(field('Opacity').querySelector('.num-input').placeholder).toBe('Mixed');
    expect(field('Font size').classList.contains('is-mixed')).toBe(true);
    expect(field('Fill color').classList.contains('is-mixed')).toBe(true);
    expect(field('Fill color').querySelector('.mixed-badge').hidden).toBe(false);

    const sizeRange = field('Font size').querySelector('input[type=range]');
    expect(sizeRange.min).toBe('4');
    expect(sizeRange.max).toBe('300');
    expect(sizeRange.dataset.hardMax).toBe('600');

    const sizeNum = field('Font size').querySelector('.num-input');
    sizeNum.value = '400';
    sizeNum.dispatchEvent(new Event('change', { bubbles: true }));
    expect(t1.style.size).toBe(400);
    expect(t2.style.size).toBe(400);
    expect(field('Font size').classList.contains('is-mixed')).toBe(false);
  });
});

describe('multi-inspector Stacked reveal preset', () => {
  it('shows Presets only when at least 2 text clips are selected (captions or plain text)', () => {
    const v1 = clip('video', 0, 2);
    const v2 = clip('video', 2, 2);
    const videoOnly = setupMulti([v1, v2]);
    expect(sectionByTitle(videoOnly.view.el, 'Presets')).toBeNull();

    document.body.replaceChildren();
    const t1 = clip('text', 0, 2, { text: 'Solo' });
    const v3 = clip('video', 0, 2);
    const oneText = setupMulti([t1, v3]);
    expect(sectionByTitle(oneText.view.el, 'Presets')).toBeNull();

    document.body.replaceChildren();
    const t2 = clip('text', 0, 1, { text: 'First', style: { font: 'Poppins', size: 48, color: '#ffffff' } });
    const t3 = clip('text', 1, 1, { text: 'Second', style: { font: 'Inter', size: 60, color: '#ffeeaa' } });
    const twoPlainText = setupMulti([t2, t3]);
    const sec = sectionByTitle(twoPlainText.view.el, 'Presets');
    expect(sec).toBeTruthy();
    const btn = sec.querySelector('button.multi-preset-card');
    expect(btn).toBeTruthy();
    expect(btn.textContent).toContain('Stacked reveal');
    expect(btn.textContent).toContain('Doran 109 · Black · Rise → Slide right');
  });

  it('applies Stacked reveal in one undo step, refreshes shared controls, preserves other actions, and undoes cleanly', async () => {
    const origQueryLocalFonts = globalThis.queryLocalFonts;
    globalThis.queryLocalFonts = vi.fn().mockResolvedValue([
      { family: 'Doran', style: 'Regular' },
      { family: 'Doran', style: 'Bold' },
      { family: 'Doran', style: 'Black' },
    ]);
    await loadDeviceFonts();
    try {
      const t1 = clip('text', 0.5, 1, {
        text: 'ما بالاخره',
        caption: true,
        style: { font: 'Poppins', weight: 400, size: 52, color: '#ffffff' },
        transform: { x: 0.25, y: 0.2, scale: 1, rotation: 0 },
      });
      const t2 = clip('text', 1.5, 1, {
        text: 'شروع به',
        caption: true,
        style: { font: 'Poppins', weight: 400, size: 52, color: '#ffea00' },
        transform: { x: -0.1, y: 0.2, scale: 1, rotation: 0 },
      });
      const t3 = clip('text', 2.5, 1, {
        text: 'کار کردیم',
        caption: true,
        style: { font: 'Inter', weight: 600, size: 48, color: '#ffffff' },
        transform: { x: 0, y: 0.2, scale: 1, rotation: 0 },
      });
      const { store, view } = setupMulti([t1, t2, t3]);
      const sec = sectionByTitle(view.el, 'Presets');
      expect(sec).toBeTruthy();

      // Existing action buttons remain present
      const actionLabels = [...view.el.querySelectorAll('.insp-actions button')].map((b) => b.textContent.trim());
      expect(actionLabels).toContain('Reset position');
      expect(actionLabels).toContain('Close subtitle gaps');
      expect(actionLabels.some((l) => l.includes('Delete 3 clips'))).toBe(true);

      const beforeUndo = store.history.undoStack.length;
      const origTrackId = T.findClip(store.project, t1.id).track.id;

      sec.querySelector('button.multi-preset-card').click();

      // Single undo step recorded
      expect(store.history.undoStack.length).toBe(beforeUndo + 1);

      const after = [t1, t2, t3].map((c) => T.findClip(store.project, c.id));
      const trackIds = new Set(after.map((f) => f.track.id));
      expect(trackIds.size).toBe(3);

      for (const { clip: c } of after) {
        expect(c.style.font).toBe('Doran');
        expect(c.style.weight).toBe(900);
        expect(c.style.bold).toBe(true);
        expect(c.style.size).toBe(109);
        expect(c.style.align).toBe('center');
        expect(c.animIn?.id).toBe('rise-in');
        expect(c.animOut?.id).toBe('slide-right-out');
        expect(c.transform.x).toBe(0);
      }
      expect(t2.style.color).toBe('#ffea00');
      expect(t1.transform.y).toBeLessThan(t2.transform.y);
      expect(t2.transform.y).toBeLessThan(t3.transform.y);

      // Shared inspector fields refreshed immediately
      const field = (label) => [...view.el.querySelectorAll('.field')].find((f) => f.querySelector('.field-label')?.textContent === label);
      expect(view.el.querySelector('.font-current-name')?.textContent).toBe('Doran');
      expect(view.el.querySelector('.weight-select')?.value).toBe('900');
      expect(Number(field('Font size').querySelector('.num-input').value)).toBe(109);
      expect(Number(field('Position X').querySelector('.num-input').value)).toBe(0);
      expect(field('Position Y').classList.contains('is-mixed')).toBe(true);
      const animSec = sectionByTitle(view.el, 'Animation');
      expect(animSec.querySelector('select').value).toBe('rise-in');
      const outTab = [...animSec.querySelectorAll('[role=tab]')].find((b) => b.textContent.trim() === 'Out');
      outTab.click();
      expect(animSec.querySelector('select').value).toBe('slide-right-out');

      // Single Ctrl+Z reverts tracks, styles, timings, positions, and animations
      store.undo();
      const reverted = [t1, t2, t3].map((c) => T.findClip(store.project, c.id));
      for (const f of reverted) {
        expect(f.track.id).toBe(origTrackId);
        expect(f.clip.animIn).toBeNull();
        expect(f.clip.animOut).toBeNull();
      }
      expect(reverted[0].clip.style.font).toBe('Poppins');
      expect(reverted[0].clip.style.size).toBe(52);
      expect(reverted[0].clip.transform.x).toBe(0.25);
      expect(reverted[0].clip.transform.y).toBe(0.2);
      expect(reverted[0].clip.duration).toBe(1 * US);
    } finally {
      if (origQueryLocalFonts === undefined) delete globalThis.queryLocalFonts;
      else globalThis.queryLocalFonts = origQueryLocalFonts;
      _resetDeviceFontsForTest();
    }
  });

  it('does not push an undo step when locked tracks leave fewer than 2 unlocked text clips', () => {
    const t1 = clip('text', 0, 2, { text: 'Locked A', style: { font: 'Poppins', size: 48 } });
    const t2 = clip('text', 0, 2, { text: 'Unlocked B', style: { font: 'Poppins', size: 48 } });
    const { store, view } = setupMulti([t1, t2], { lockedIds: [t1.id] });
    const beforeUndo = store.history.undoStack.length;

    sectionByTitle(view.el, 'Presets').querySelector('button.multi-preset-card').click();

    expect(store.history.undoStack.length).toBe(beforeUndo);
    expect(t1.style.font).toBe('Poppins');
    expect(t2.style.font).toBe('Poppins');
  });
});
