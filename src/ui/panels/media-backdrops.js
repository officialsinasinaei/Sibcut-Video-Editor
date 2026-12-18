/**
 * Procedural backdrops sub-view for the Media panel.
 */
import { h } from '../../lib/dom.js';
import { BACKDROPS, BACKDROP_GROUPS, drawBackdrop } from '../../media/backdrops.js';
import { tileGrid, tile, emptyState } from './common.js';

function addBackdrop(b, store, actions, currentFolder) {
  const W = store.project.settings.width;
  const H = store.project.settings.height;
  const c = document.createElement('canvas');
  c.width = Math.min(W, 1920);
  c.height = Math.round((c.width * H) / W);
  const g = c.getContext('2d');
  if (!g) return;
  drawBackdrop(g, b, c.width, c.height);
  c.toBlob(async (blob) => {
    if (!blob) return;
    const file = new File([blob], `${b.label} backdrop.png`, { type: 'image/png' });
    const [asset] = await actions.importFiles([file], { folder: currentFolder(), origin: 'backdrop' });
    if (asset) actions.addAsset(asset);
  }, 'image/png');
}

export function renderBackdrops(q, store, actions, currentFolder) {
  const list = BACKDROPS.filter((b) => !q || b.label.toLowerCase().includes(q));
  if (!list.length) return emptyState('search', 'No backdrops found', 'Try another word.');
  const tileFor = (b) => {
    const cv = h('canvas.tile-canvas', { width: 160, height: 90, 'aria-hidden': 'true' });
    const c2 = cv.getContext('2d');
    if (c2) drawBackdrop(c2, b, 160, 90);
    return tile({ label: b.label, preview: cv, onAdd: () => addBackdrop(b, store, actions, currentFolder), addLabel: `Add ${b.label} backdrop` });
  };
  return h('div.backdrops',
    h('p.asset-hint', 'Made on your device at your project size. Click one to add it at the playhead.'),
    BACKDROP_GROUPS.map((g) => {
      const items = list.filter((b) => b.group === g.id);
      if (!items.length) return null;
      return h('section.asset-group', h('h3.asset-group-title', g.label), tileGrid(items.map(tileFor), { label: g.label }));
    }),
  );
}
