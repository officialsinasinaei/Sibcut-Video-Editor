import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { fontWeightsFor, closestFontWeight, loadDeviceFonts, _resetDeviceFontsForTest } from '../src/engine/font-registry.js';
import { fontString } from '../src/engine/text.js';
import { makeClip, normalizeClip } from '../src/model/project.js';

describe('font weights discovery, snapping, and rendering', () => {
  const origQueryLocalFonts = globalThis.queryLocalFonts;

  beforeEach(() => {
    _resetDeviceFontsForTest();
  });

  afterEach(() => {
    if (origQueryLocalFonts === undefined) delete globalThis.queryLocalFonts;
    else globalThis.queryLocalFonts = origQueryLocalFonts;
    _resetDeviceFontsForTest();
  });

  it('discovers available weights per device font family from queryLocalFonts', async () => {
    globalThis.queryLocalFonts = vi.fn().mockResolvedValue([
      { family: 'Estedad', style: 'Thin' },
      { family: 'Estedad', style: 'ExtraLight' },
      { family: 'Estedad', style: 'Light' },
      { family: 'Estedad', style: 'Regular' },
      { family: 'Estedad', style: 'Medium' },
      { family: 'Estedad', style: 'SemiBold' },
      { family: 'Estedad', style: 'SemiBold Italic' },
      { family: 'Estedad', style: 'Bold' },
      { family: 'Estedad', style: 'ExtraBold' },
      { family: 'Estedad', style: 'Black' },
    ]);

    await loadDeviceFonts();

    expect(fontWeightsFor('Estedad')).toEqual([
      { value: 100, label: 'Thin' },
      { value: 200, label: 'ExtraLight' },
      { value: 300, label: 'Light' },
      { value: 400, label: 'Regular' },
      { value: 500, label: 'Medium' },
      { value: 600, label: 'SemiBold' },
      { value: 700, label: 'Bold' },
      { value: 800, label: 'ExtraBold' },
      { value: 900, label: 'Black' },
    ]);
  });

  it('returns exact bundled weights for built-in fonts', () => {
    expect(fontWeightsFor('Inter').map((w) => w.value)).toEqual([400, 500, 600, 700]);
    expect(fontWeightsFor('Poppins').map((w) => w.value)).toEqual([400, 700]);
    expect(fontWeightsFor('Anton').map((w) => w.value)).toEqual([400]);
  });

  it('snaps to the closest available weight when switching fonts', async () => {
    globalThis.queryLocalFonts = vi.fn().mockResolvedValue([
      { family: 'Estedad', style: 'Thin' },
      { family: 'Estedad', style: 'Regular' },
      { family: 'Estedad', style: 'Black' },
    ]);
    await loadDeviceFonts();

    expect(closestFontWeight(900, 'Poppins')).toBe(700);
    expect(closestFontWeight(100, 'Poppins')).toBe(400);
    expect(closestFontWeight(600, 'Inter')).toBe(600);
    expect(closestFontWeight(700, 'Anton')).toBe(400);
    expect(closestFontWeight(800, 'Estedad')).toBe(900);
  });

  it('uses explicit style.weight in fontString while preserving bold fallback', () => {
    expect(fontString({ font: 'Estedad', weight: 600, bold: false, italic: false }, 32)).toBe("600 32px 'Estedad', sans-serif");
    expect(fontString({ font: 'Estedad', weight: 100, bold: false, italic: true }, 24)).toBe("italic 100 24px 'Estedad', sans-serif");
    expect(fontString({ font: 'Inter', bold: true, italic: false }, 24)).toBe("700 24px 'Inter', system-ui, sans-serif");
    expect(fontString({ font: 'Inter', bold: false, italic: false }, 24)).toBe("400 24px 'Inter', system-ui, sans-serif");
  });

  it('persists numeric weight in normalized text clips', () => {
    const c = makeClip('text', { style: { font: 'Estedad', weight: 500, bold: false } });
    const norm = normalizeClip(c);
    expect(norm.style.weight).toBe(500);
    expect(norm.style.bold).toBe(false);
  });
});
