import { describe, it, expect, afterEach, vi } from 'vitest';
import { createProject, makeClip, normalizeProject, MAX_FAVORITE_COLORS } from '../src/model/project.js';
import { EditorStore } from '../src/model/store.js';
import { createActions } from '../src/ui/actions.js';
import { createInspector } from '../src/ui/inspector/index.js';
import { favoriteColorsRow } from '../src/ui/inspector/favorite-colors.js';
import * as T from '../src/model/timeline.js';
import { US } from '../src/lib/time.js';

HTMLCanvasElement.prototype.getContext = () => null;

afterEach(() => {
  document.body.replaceChildren();
});

describe('project.favoriteColors', () => {
  it('defaults to an empty array in createProject and normalizeProject', () => {
    const p = createProject();
    expect(p.favoriteColors).toEqual([]);
    const norm = normalizeProject({ ...structuredClone(p), favoriteColors: undefined });
    expect(norm.favoriteColors).toEqual([]);
  });

  it('normalizes to unique lowercase #rrggbb strings and caps at MAX_FAVORITE_COLORS', () => {
    const p = createProject();
    const raw = [
      '  #FF00AA ',
      '#ff00aa',
      'invalid',
      '#123',
      123,
      null,
      ...Array.from({ length: 20 }, (_, i) => `#${i.toString(16).padStart(2, '0')}1122`),
    ];
    const norm = normalizeProject({ ...structuredClone(p), favoriteColors: raw });
    expect(norm.favoriteColors).toHaveLength(MAX_FAVORITE_COLORS);
    expect(norm.favoriteColors[0]).toBe('#ff00aa');
    expect(norm.favoriteColors.every((c) => /^#[0-9a-f]{6}$/.test(c))).toBe(true);
    expect(new Set(norm.favoriteColors).size).toBe(norm.favoriteColors.length);
  });
});

describe('favoriteColorsRow', () => {
  it('saves, deduplicates, picks, marks active, and removes favorite colors', () => {
    const store = new EditorStore(createProject());
    let current = '#AA5500';
    const onPick = vi.fn((hex) => {
      current = hex;
      row.sync();
    });
    const row = favoriteColorsRow({
      store,
      getColor: () => current,
      onPick,
    });
    document.body.append(row.el);

    const addBtn = row.el.querySelector('.fav-add');
    expect(addBtn.disabled).toBe(false);

    // Save current color (lowercased and persisted on project).
    addBtn.click();
    expect(store.project.favoriteColors).toEqual(['#aa5500']);
    // Duplicate is disabled and does not add again.
    expect(addBtn.disabled).toBe(true);
    addBtn.click();
    expect(store.project.favoriteColors).toEqual(['#aa5500']);
    expect(row.el.querySelectorAll('.fav-swatch')).toHaveLength(1);
    expect(row.el.querySelector('.fav-swatch').getAttribute('aria-pressed')).toBe('true');

    // Switch color, add a second swatch.
    current = '#00bbff';
    row.sync();
    expect(addBtn.disabled).toBe(false);
    expect(row.el.querySelector('.fav-swatch').getAttribute('aria-pressed')).toBe('false');
    addBtn.click();
    expect(store.project.favoriteColors).toEqual(['#aa5500', '#00bbff']);

    // Pick first swatch.
    row.el.querySelector('.fav-swatch[data-color="#aa5500"]').click();
    expect(onPick).toHaveBeenCalledWith('#aa5500');
    expect(row.el.querySelector('.fav-swatch[data-color="#aa5500"]').getAttribute('aria-pressed')).toBe('true');

    // Remove via remove button.
    row.el.querySelector('.fav-remove[data-color="#aa5500"]').click();
    expect(store.project.favoriteColors).toEqual(['#00bbff']);

    // Remove via right-click (contextmenu).
    row.el.querySelector('.fav-swatch[data-color="#00bbff"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    expect(store.project.favoriteColors).toEqual([]);
  });

  it('disables save button at MAX_FAVORITE_COLORS cap', () => {
    const p = createProject();
    p.favoriteColors = Array.from({ length: MAX_FAVORITE_COLORS }, (_, i) => `#${i.toString(16).padStart(2, '0')}2233`);
    const store = new EditorStore(p);
    const row = favoriteColorsRow({ store, getColor: () => '#abcdef', onPick: vi.fn() });
    const addBtn = row.el.querySelector('.fav-add');
    expect(addBtn.disabled).toBe(true);
    addBtn.click();
    expect(store.project.favoriteColors).toHaveLength(MAX_FAVORITE_COLORS);
  });
});

describe('Text -> Basic section ordering and favorite colors wiring', () => {
  it('orders Text -> Basic sections in the exact agreed priority order', () => {
    const p = createProject();
    const text = makeClip('text', { start: 0, duration: 3 * US, text: 'Hello' });
    T.addClip(p, text);
    const store = new EditorStore(p);
    const ctx = { store, account: { onSignIn: vi.fn() } };
    ctx.actions = createActions(ctx);
    const insp = createInspector(ctx);
    ctx.inspector = insp;
    document.body.append(insp.el);
    store.select(text.id);

    const titles = [...insp.el.querySelectorAll('.text-basic > .prop-section > .section-head .section-title')].map((el) => el.textContent.trim());
    expect(titles).toEqual([
      'Basic',
      'Fill',
      'Transform',
      'Blend',
      'Layout',
      'Stroke',
      'Background',
      'Shadow',
      'Glow',
      'Outer stroke',
      '3D depth',
      'Color split',
      'Highlight words',
      'Presets',
    ]);
  });

  it('wires favoriteColorsRow into Fill and other text color fields', () => {
    const p = createProject();
    const text = makeClip('text', { start: 0, duration: 3 * US, text: 'Hello', style: { color: '#ff3366' } });
    T.addClip(p, text);
    const store = new EditorStore(p);
    const ctx = { store, account: { onSignIn: vi.fn() } };
    ctx.actions = createActions(ctx);
    const insp = createInspector(ctx);
    ctx.inspector = insp;
    document.body.append(insp.el);
    store.select(text.id);

    const favRows = insp.el.querySelectorAll('.text-basic .fav-colors');
    expect(favRows.length).toBeGreaterThanOrEqual(8);

    // Save from solid color field and verify it propagates to other color fields.
    const solidField = [...insp.el.querySelectorAll('.field')].find((f) => f.querySelector('.field-label')?.textContent === 'Color');
    solidField.querySelector('.fav-add').click();
    expect(store.project.favoriteColors).toEqual(['#ff3366']);

    const strokeField = [...insp.el.querySelectorAll('.field')].find((f) => f.querySelector('.field-label')?.textContent === 'Stroke color');
    strokeField.querySelector('.fav-swatch[data-color="#ff3366"]').click();
    expect(T.findClip(store.project, text.id).clip.style.strokeColor).toBe('#ff3366');
  });
});
