import { describe, it, expect, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { EFFECT_CATEGORIES, FILTER_CATEGORIES, TRANSITION_CATEGORIES } from '../src/model/catalog.js';
import { mockContext } from './canvas-mock.js';

const renderedLayers = [];
vi.mock('../src/engine/compositor.js', () => ({
  Compositor: class {
    render(layers) {
      renderedLayers.push(layers);
    }
    resize() {}
  },
}));

const { PREVIEW_ASSETS, getRequiredAssetKeys, gradePreview } = await import('../src/ui/panels/previews.js');

describe('category preview assets', () => {
  it('maps every effect, filter, transition, and color category to an existing file in public/previews', () => {
    const expectedKeys = [
      ...EFFECT_CATEGORIES.map((c) => `fx:${c.id}`),
      'fx:body-matte',
      ...FILTER_CATEGORIES.map((c) => `filter:${c.id}`),
      ...TRANSITION_CATEGORIES.flatMap((c) => [`trans:a:${c.id}`, `trans:b:${c.id}`]),
      'color:layer',
      'color:luts',
      'color:presets',
    ];
    for (const key of expectedKeys) {
      const file = PREVIEW_ASSETS[key];
      expect(file, `missing PREVIEW_ASSETS entry for ${key}`).toBeTruthy();
      expect(existsSync(resolve(process.cwd(), 'public', 'previews', file)), `missing file public/previews/${file}`).toBe(true);
    }
  });

  it('resolves required asset keys per look kind and category', () => {
    expect(getRequiredAssetKeys('effect', 'shake')).toEqual(['fx:motion']);
    expect(getRequiredAssetKeys('effect', 'body-bg-blur')).toEqual(['fx:body', 'fx:body-matte']);
    expect(getRequiredAssetKeys('filter', 'teal-orange')).toEqual(['filter:cinematic']);
    expect(getRequiredAssetKeys('none', 'none')).toEqual(['filter:featured']);
    expect(getRequiredAssetKeys('transition', 'cross-fade')).toEqual(['trans:a:basic', 'trans:b:basic']);
    expect(getRequiredAssetKeys('stack', 'style:comic')).toEqual(['fx:stylize']);
    expect(getRequiredAssetKeys('color', null, 'presets')).toEqual(['color:presets']);
  });

  it('passes the color category clip id to the compositor in gradePreview', () => {
    const realGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = () => mockContext();
    try {
      renderedLayers.length = 0;
      gradePreview({ adjust: { contrast: 10 }, category: 'luts' });
      expect(renderedLayers.at(-1)[0].clip.id).toBe('cat:color:luts');
    } finally {
      HTMLCanvasElement.prototype.getContext = realGetContext;
    }
  });
});
