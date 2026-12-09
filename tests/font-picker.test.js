// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createFontPicker } from '../src/ui/font-picker.js';
import { loadDeviceFonts, _resetDeviceFontsForTest } from '../src/engine/font-registry.js';

describe('createFontPicker', () => {
  const origQueryLocalFonts = globalThis.queryLocalFonts;

  beforeEach(() => {
    _resetDeviceFontsForTest();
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

  it('refreshes device fonts when clicking the refresh button', async () => {
    globalThis.queryLocalFonts = vi.fn()
      .mockResolvedValueOnce([{ family: 'Arial' }])
      .mockResolvedValueOnce([{ family: 'Arial' }, { family: 'Verdana' }]);
    await loadDeviceFonts();

    const picker = createFontPicker({ value: 'Inter', onChange: () => {} });
    document.body.append(picker.el);
    picker.el.querySelector('.font-button').click();

    expect([...picker.el.querySelectorAll('.font-option')].some((o) => o.dataset.font === 'Verdana')).toBe(false);

    picker.el.querySelector('.font-refresh').click();
    await vi.waitFor(() => {
      expect([...picker.el.querySelectorAll('.font-option')].some((o) => o.dataset.font === 'Verdana')).toBe(true);
    });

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
});
