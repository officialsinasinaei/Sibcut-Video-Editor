import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { FONTS, fontCss, fontOptions } from '../src/model/catalog.js';
import {
  loadDeviceFonts,
  deviceFonts,
  areDeviceFontsLoaded,
  isFontInstalled,
  onFontsChange,
  fontsVersion,
  _resetDeviceFontsForTest,
} from '../src/engine/font-registry.js';

describe('device fonts discovery and catalog integration', () => {
  const origQueryLocalFonts = globalThis.queryLocalFonts;

  beforeEach(() => {
    _resetDeviceFontsForTest();
  });

  afterEach(() => {
    if (origQueryLocalFonts === undefined) delete globalThis.queryLocalFonts;
    else globalThis.queryLocalFonts = origQueryLocalFonts;
    _resetDeviceFontsForTest();
  });

  it('deduplicates families, excludes bundled fonts and @-prefixed vertical fonts, and sorts alphabetically', async () => {
    globalThis.queryLocalFonts = vi.fn().mockResolvedValue([
      { family: 'Segoe UI', fullName: 'Segoe UI Regular' },
      { family: 'Segoe UI', fullName: 'Segoe UI Bold' },
      { family: 'segoe ui', fullName: 'Segoe UI Italic' },
      { family: '@Yu Gothic', fullName: '@Yu Gothic' },
      { family: 'Inter', fullName: 'Inter Regular' },
      { family: 'inter', fullName: 'Inter Bold' },
      { family: 'Arial', fullName: 'Arial' },
      { family: 'B Nazanin', fullName: 'B Nazanin' },
      { family: 'Wingdings', fullName: 'Wingdings' },
    ]);

    const v0 = fontsVersion();
    let notified = 0;
    const unsub = onFontsChange(() => notified++);

    const list = await loadDeviceFonts();
    unsub();

    expect(areDeviceFontsLoaded()).toBe(true);
    expect(list.map((f) => f.id)).toEqual(['Arial', 'B Nazanin', 'Segoe UI', 'Wingdings']);
    expect(list.every((f) => f.device === true)).toBe(true);
    expect(deviceFonts()).toEqual(list);
    expect(fontsVersion()).toBeGreaterThan(v0);
    expect(notified).toBe(1);
  });

  it('handles missing or rejected queryLocalFonts gracefully', async () => {
    delete globalThis.queryLocalFonts;
    const empty = await loadDeviceFonts();
    expect(empty).toEqual([]);
    expect(areDeviceFontsLoaded()).toBe(false);

    globalThis.queryLocalFonts = vi.fn().mockRejectedValue(new Error('Permission denied'));
    const denied = await loadDeviceFonts({ force: true });
    expect(denied).toEqual([]);
    expect(areDeviceFontsLoaded()).toBe(false);
  });

  it('refreshes newly installed fonts only when force is true', async () => {
    globalThis.queryLocalFonts = vi.fn()
      .mockResolvedValueOnce([{ family: 'Arial' }])
      .mockResolvedValueOnce([{ family: 'Arial' }, { family: 'Tahoma' }]);

    await loadDeviceFonts();
    expect(deviceFonts().map((f) => f.id)).toEqual(['Arial']);

    // Without force, cached list is returned
    await loadDeviceFonts();
    expect(globalThis.queryLocalFonts).toHaveBeenCalledTimes(1);

    // With force, re-queries and picks up Tahoma
    await loadDeviceFonts({ force: true });
    expect(globalThis.queryLocalFonts).toHaveBeenCalledTimes(2);
    expect(deviceFonts().map((f) => f.id)).toEqual(['Arial', 'Tahoma']);
  });

  it('detects whether a font is installed on the device or project', async () => {
    // Before loading completes, unknown fonts are assumed available (no false warnings)
    expect(isFontInstalled('SomeMissingFont')).toBe(true);

    globalThis.queryLocalFonts = vi.fn().mockResolvedValue([{ family: 'Segoe UI' }]);
    await loadDeviceFonts();

    expect(isFontInstalled('Inter')).toBe(true);
    expect(isFontInstalled('Segoe UI')).toBe(true);
    expect(isFontInstalled('segoe ui')).toBe(true);
    expect(isFontInstalled('Uploaded123', { fonts: [{ family: 'Uploaded123', name: 'Uploaded' }] })).toBe(true);
    expect(isFontInstalled('SomeMissingFont')).toBe(false);
  });

  it('builds fontOptions with bundled, uploaded, and device font groups', async () => {
    globalThis.queryLocalFonts = vi.fn().mockResolvedValue([{ family: 'Tahoma' }]);
    const dev = await loadDeviceFonts();
    const project = { fonts: [{ family: 'MyFont abc123', name: 'MyFont' }] };

    const opts = fontOptions(project, { includeDefault: true, deviceFonts: dev });
    expect(opts[0]).toMatchObject({ value: '', label: 'Default (style)', group: 'default' });
    expect(opts[1]).toMatchObject({ value: FONTS[0].id, label: FONTS[0].label, group: 'bundled' });
    expect(opts.find((o) => o.value === 'MyFont abc123')).toMatchObject({ label: 'MyFont', group: 'uploaded' });
    expect(opts.find((o) => o.value === 'Tahoma')).toMatchObject({ label: 'Tahoma', group: 'device' });
  });

  it('formats CSS font stacks safely', () => {
    expect(fontCss('Inter')).toBe("'Inter', system-ui, sans-serif");
    expect(fontCss('Segoe UI')).toBe("'Segoe UI', sans-serif");
    expect(fontCss("Weird'Font")).toBe("'WeirdFont', sans-serif");
  });
});
