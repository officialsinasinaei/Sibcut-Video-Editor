import { describe, it, expect, afterEach } from 'vitest';
import { sliderField, colorField, parseNumber } from '../src/ui/controls.js';

afterEach(() => document.body.replaceChildren());

function type(num, text) {
  num.value = text;
  num.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('slider number box', () => {
  it.each([{ isComposing: true }, { keyCode: 229 }])('does not commit or step a value during composition (%j)', (composition) => {
    const got = [];
    const f = sliderField({ label: 'Size', min: 0, max: 100, step: 1, value: 5, onInput: (v) => got.push(v) });
    document.body.append(f.el);
    const num = f.el.querySelector('.num-input');
    num.value = '12';
    for (const key of ['Enter', 'ArrowUp', 'ArrowDown']) {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...composition });
      num.dispatchEvent(event);
      num.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true, ...composition }));
      expect(got).toEqual([]);
      expect(num.value).toBe('12');
      expect(event.defaultPrevented).toBe(false);
    }
    num.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(got).toEqual([12]);
  });

  it('reads a decimal comma as a decimal point', () => {
    const got = [];
    const f = sliderField({ label: 'Line height', min: 0.5, max: 3, step: 0.05, decimals: 2, value: 1, onInput: (v) => got.push(v) });
    document.body.append(f.el);
    const num = f.el.querySelector('.num-input');
    type(num, '1,5');
    expect(got.at(-1)).toBe(1.5);
    expect(num.value).toBe('1.50');
    type(num, '−0,75');
    expect(got.at(-1)).toBe(0.5);
  });

  it('parses typed numbers', () => {
    expect(parseNumber('1,5')).toBe(1.5);
    expect(parseNumber(' 12.25 ')).toBe(12.25);
    expect(parseNumber('−20')).toBe(-20);
    expect(parseNumber('-3,5%')).toBe(-3.5);
    expect(parseNumber('1,234.5')).toBe(1234.5);
    expect(parseNumber('')).toBeNaN();
    expect(parseNumber('abc')).toBeNaN();
  });

  it('renders unit, tracks resetTo modified state, and resets on click or dblclick', () => {
    const got = [];
    const f = sliderField({ label: 'Opacity', min: 0, max: 100, unit: '%', value: 100, resetTo: 100, onInput: (v, final) => got.push([v, final]) });
    document.body.append(f.el);
    expect(f.el.querySelector('.num-unit')?.textContent).toBe('%');
    const resetBtn = f.el.querySelector('.reset-btn');
    const label = f.el.querySelector('.field-label');
    const num = f.el.querySelector('.num-input');
    expect(f.el.classList.contains('is-modified')).toBe(false);
    expect(resetBtn.disabled).toBe(true);

    // Double-clicking at default emits nothing.
    f.input.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    expect(got).toEqual([]);

    // Modifying enables reset button.
    type(num, '40');
    expect(f.el.classList.contains('is-modified')).toBe(true);
    expect(resetBtn.disabled).toBe(false);

    // Reset button restores default.
    resetBtn.click();
    expect(got.at(-1)).toEqual([100, true]);
    expect(num.value).toBe('100');
    expect(f.el.classList.contains('is-modified')).toBe(false);
    expect(resetBtn.disabled).toBe(true);

    // Double-click on label resets too.
    f.set(60);
    expect(f.el.classList.contains('is-modified')).toBe(true);
    label.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    expect(got.at(-1)).toEqual([100, true]);
    expect(f.el.classList.contains('is-modified')).toBe(false);
  });

  it('toggles Mixed placeholder and clears on edit', () => {
    const got = [];
    const f = sliderField({ label: 'Opacity', min: 0, max: 100, value: 50, onInput: (v) => got.push(v) });
    document.body.append(f.el);
    const num = f.el.querySelector('.num-input');
    f.setMixed(true);
    expect(f.el.classList.contains('is-mixed')).toBe(true);
    expect(num.placeholder).toBe('Mixed');
    expect(num.value).toBe('');
    type(num, '75');
    expect(f.el.classList.contains('is-mixed')).toBe(false);
    expect(num.placeholder).toBe('');
    expect(num.value).toBe('75');
    expect(got).toEqual([75]);
  });
});

describe('colorField', () => {
  it('normalizes 3-digit and uppercase hex values in set()', () => {
    const f = colorField({ label: 'Color', value: '#ABC' });
    document.body.append(f.el);
    const swatch = f.el.querySelector('.color-swatch');
    const hex = f.el.querySelector('.hex-input');
    expect(swatch.value).toBe('#aabbcc');
    expect(hex.value).toBe('#AABBCC');

    f.set('#0f8');
    expect(swatch.value).toBe('#00ff88');
    expect(hex.value).toBe('#00FF88');

    f.set('#FF11AA');
    expect(swatch.value).toBe('#ff11aa');
    expect(hex.value).toBe('#FF11AA');

    f.set('not-a-color');
    expect(swatch.value).toBe('#ff11aa');
    expect(hex.value).toBe('#FF11AA');
  });
});
