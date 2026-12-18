/**
 * Style tab for video and image clips:
 *  - Looks: an art style over the whole clip with one Amount, drawn live on
 *    the device by the effect shaders (model/stylize.js), in the preview and
 *    the export alike.
 */
import { h } from '../../lib/dom.js';
import { STYLE_LOOKS, STYLE_AMOUNT_DEFAULT, styleEffect, normalizeStylize } from '../../model/stylize.js';
import { stackPreview } from '../panels/previews.js';
import { choiceGrid, slider, propSection } from './common.js';

function looksSection(view) {
  const none = h('span.style-none', 'None');
  const grid = choiceGrid({
    label: 'Style looks',
    className: 'style-grid',
    items: [{ id: null, label: 'None', preview: none }, ...STYLE_LOOKS.map((s) => ({
      id: s.id,
      label: s.label,
      preview: stackPreview([styleEffect({ id: s.id, amount: STYLE_AMOUNT_DEFAULT })], `style:${s.id}`),
    }))],
    value: view.clip?.stylize?.id ?? null,
    onPick: (id) => view.edit(id ? `Style: ${STYLE_LOOKS.find((s) => s.id === id).label}` : 'Remove style', (c) => {
      if (!id) delete c.stylize;
      else c.stylize = normalizeStylize({ id, amount: c.stylize?.amount ?? STYLE_AMOUNT_DEFAULT });
    }),
  });
  const amount = slider(view, {
    label: 'Amount',
    min: 0,
    max: 100,
    unit: '%',
    get: (c) => c?.stylize?.amount ?? STYLE_AMOUNT_DEFAULT,
    set: (v, final) => view.edit('Style amount', (c) => {
      if (!c.stylize) return false;
      c.stylize = normalizeStylize({ ...c.stylize, amount: v });
    }, { key: 'style-amount', final }),
  });
  const sync = () => {
    const c = view.clip;
    if (!c) return;
    grid.set(c.stylize?.id ?? null);
    amount.el.hidden = !c.stylize;
  };
  view.bind(sync);
  sync();
  return propSection('Looks', [grid.el, amount.el, h('p.field-hint', 'Runs live on the whole clip, in the preview and the export.')], {
    onReset: () => view.edit('Remove style', (c) => {
      if (!c.stylize) return false;
      delete c.stylize;
    }),
  });
}

export function stylizeTab(view) {
  return h('div.stylize-tab', looksSection(view));
}
