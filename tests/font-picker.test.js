// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createFontPicker, createWeightPicker } from '../src/ui/font-picker.js';
import { loadDeviceFonts, _resetDeviceFontsForTest } from '../src/engine/font-registry.js';
import { setPref } from '../src/ui/prefs.js';

describe('createFontPicker', () => {
  const origQueryLocalFonts = globalThis.queryLocalFonts;

  beforeEach(() => {
    _resetDeviceFontsForTest();
    localStorage.clear();
    setPref('favoriteFonts', []);
    document.body.innerHTML = '';
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    if (origQueryLocalFonts === undefined) delete globalThis.queryLocalFonts;
    else globalThis.queryLocalFonts = origQueryLocalFonts;
    _resetDeviceFontsForTest();
  });

  it('renders bundled, uploaded, and device font groups and allows searching', async () => {
    globalThis.queryLocalFonts = vi.fn().mockResolvedValue([
      { family: 'Segoe UI' },
      { family: 'Tahoma' },
    ]);
    await loadDeviceFonts();

    let selected = 'Inter';
    const onChange = vi.fn((v) => { selected = v; });
    const picker = createFontPicker({
      project: { fonts: [{ family: 'Brand123', name: 'Brand Sans' }] },
      value: () => selected,
      onChange,
    });
    document.body.append(picker.el);

    const btn = picker.el.querySelector('.font-button');
    btn.click();

    const groups = [...picker.el.querySelectorAll('.font-group')].map((g) => g.textContent);
    expect(groups).toEqual(['Your fonts', 'Device fonts']);

    const search = picker.el.querySelector('.font-search');
    search.value = 'taho';
    search.dispatchEvent(new Event('input', { bubbles: true }));

    const visibleOptions = [...picker.el.querySelectorAll('.font-option')].filter((o) => !o.hidden);
    expect(visibleOptions.map((o) => o.dataset.font)).toEqual(['Tahoma']);

    visibleOptions[0].click();
    expect(onChange).toHaveBeenCalledWith('Tahoma');
    expect(picker.el.querySelector('.font-popover').hidden).toBe(true);

    picker.destroy();
  });

  it('refreshes device fonts when clicking the refresh button without closing the popover', async () => {
    let resolveRefresh;
    globalThis.queryLocalFonts = vi.fn()
      .mockResolvedValueOnce([{ family: 'Arial' }])
      .mockImplementationOnce(() => new Promise((r) => { resolveRefresh = () => r([{ family: 'Arial' }, { family: 'Verdana' }]); }));
    await loadDeviceFonts();

    const picker = createFontPicker({ value: 'Inter', onChange: () => {} });
    document.body.append(picker.el);
    picker.el.querySelector('.font-button').click();

    const refreshBtn = picker.el.querySelector('.font-refresh');
    refreshBtn.focus();
    expect([...picker.el.querySelectorAll('.font-option')].some((o) => o.dataset.font === 'Verdana')).toBe(false);

    refreshBtn.click();
    expect(refreshBtn.disabled).toBe(false);
    expect(refreshBtn.getAttribute('aria-disabled')).toBe('true');
    expect(refreshBtn.getAttribute('aria-busy')).toBe('true');
    expect(picker.el.querySelector('.font-popover').hidden).toBe(false);
    expect(document.activeElement).toBe(refreshBtn);

    resolveRefresh();
    await vi.waitFor(() => {
      expect([...picker.el.querySelectorAll('.font-option')].some((o) => o.dataset.font === 'Verdana')).toBe(true);
    });
    expect(refreshBtn.hasAttribute('aria-disabled')).toBe(false);
    expect(refreshBtn.hasAttribute('aria-busy')).toBe(false);
    expect(picker.el.querySelector('.font-popover').hidden).toBe(false);

    picker.destroy();
  });

  it('shows (not installed) indicator for a missing device font', async () => {
    globalThis.queryLocalFonts = vi.fn().mockResolvedValue([{ family: 'Arial' }]);
    await loadDeviceFonts();

    const picker = createFontPicker({ value: 'MissingCustomFont', onChange: () => {} });
    document.body.append(picker.el);

    const current = picker.el.querySelector('.font-current');
    expect(current.textContent).toContain('MissingCustomFont');
    expect(picker.el.querySelector('.font-missing')?.textContent).toContain('not installed');

    picker.destroy();
  });

  it('supports Default (style) option when includeDefault is true', () => {
    const onChange = vi.fn();
    const picker = createFontPicker({ includeDefault: true, value: '', onChange });
    document.body.append(picker.el);

    expect(picker.el.querySelector('.font-current').textContent).toBe('Default (style)');
    picker.el.querySelector('.font-button').click();
    const first = picker.el.querySelector('.font-option');
    expect(first.dataset.font).toBe('');
    expect(first.textContent).toBe('Default (style)');

    picker.destroy();
  });

  it('createWeightPicker shows only available weights and updates when font changes', async () => {
    globalThis.queryLocalFonts = vi.fn().mockResolvedValue([
      { family: 'Estedad', style: 'Thin' },
      { family: 'Estedad', style: 'Regular' },
      { family: 'Estedad', style: 'SemiBold' },
      { family: 'Estedad', style: 'Black' },
    ]);
    await loadDeviceFonts();

    let currentFont = 'Estedad';
    let currentWeight = 600;
    const onChange = vi.fn((w) => { currentWeight = w; });
    const wp = createWeightPicker({
      font: () => currentFont,
      value: () => currentWeight,
      onChange,
    });
    document.body.append(wp.el);

    const sel = wp.el.querySelector('select');
    expect([...sel.options].map((o) => o.textContent)).toEqual(['Thin', 'Regular', 'SemiBold', 'Black']);
    expect(sel.value).toBe('600');

    sel.value = '900';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    expect(onChange).toHaveBeenCalledWith(900);

    // Switch to Anton (only Regular 400)
    currentFont = 'Anton';
    currentWeight = 400;
    wp.sync();
    expect([...sel.options].map((o) => o.textContent)).toEqual(['Regular']);
    expect(sel.disabled).toBe(true);

    wp.destroy();
  });

  it('stars and unstars fonts, pins Favorites at the top, filters by favorites, and syncs across pickers', async () => {
    globalThis.queryLocalFonts = vi.fn().mockResolvedValue([
      { family: 'Estedad' },
      { family: 'Mikhak' },
    ]);
    await loadDeviceFonts();

    const onChange = vi.fn();
    const p1 = createFontPicker({ value: 'Inter', onChange });
    const p2 = createFontPicker({ value: 'Inter', onChange });
    document.body.append(p1.el, p2.el);

    p1.el.querySelector('.font-button').click();
    const starMikhak = p1.el.querySelector('.font-option[data-font="Mikhak"] .font-star');
    expect(starMikhak).toBeTruthy();

    // Star Mikhak -> stays open, does not call onChange, pins Favorites group at top
    starMikhak.click();
    expect(onChange).not.toHaveBeenCalled();
    expect(p1.el.querySelector('.font-popover').hidden).toBe(false);
    expect([...p1.el.querySelectorAll('.font-group')].map((g) => g.textContent)[0]).toBe('Favorites');
    expect(p1.el.querySelector('.font-option[data-group="favorites"]').dataset.font).toBe('Mikhak');

    // Syncs live to second picker
    expect(p2.el.querySelector('.font-option[data-group="favorites"]')?.dataset.font).toBe('Mikhak');

    // Star Estedad as well, then toggle Favorites-only filter
    p1.el.querySelector('.font-option[data-font="Estedad"] .font-star').click();
    const favFilter = p1.el.querySelector('.font-fav-filter');
    expect(favFilter).toBeTruthy();
    favFilter.click();

    const vis = [...p1.el.querySelectorAll('.font-option')].filter((o) => !o.hidden);
    expect(vis.map((o) => o.dataset.font)).toEqual(['Estedad', 'Mikhak']);

    // Combine with search text
    const search = p1.el.querySelector('.font-search');
    search.value = 'mik';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    const visSearch = [...p1.el.querySelectorAll('.font-option')].filter((o) => !o.hidden);
    expect(visSearch.map((o) => o.dataset.font)).toEqual(['Mikhak']);

    // Unstar Mikhak -> removed from Favorites
    p1.el.querySelector('.font-option[data-font="Mikhak"] .font-star').click();
    expect(p1.el.querySelector('.font-option[data-group="favorites"][data-font="Mikhak"]')).toBeNull();

    p1.destroy();
    p2.destroy();
  });
});
