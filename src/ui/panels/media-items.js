/**
 * Media asset tile/row renderers, facts formatting, and poster canvas cache.
 */
import { h } from '../../lib/dom.js';
import { icon } from '../../lib/icons.js';
import { clock } from '../../lib/time.js';
import { findBin, formatBytes } from '../../model/bins.js';
import { canProxy } from '../../model/proxy.js';
import { tile } from './common.js';
import { DRAG_MIME } from './media-folders.js';
import { proxyBadge, paintProxy } from './media-proxy.js';

export const KIND_LABEL = { video: 'Video', image: 'Photo', audio: 'Audio' };
export const KIND_ICON = { video: 'film', image: 'image', audio: 'music' };

/** One-line facts for a media item: "Video · 0:12 · 1920×1080 · 12 MB". */
export function assetFacts(a) {
  return [
    KIND_LABEL[a.kind] || a.kind,
    a.kind === 'image' ? null : clock(a.duration),
    a.width && a.height && a.kind !== 'audio' ? `${a.width}×${a.height}` : null,
    a.size ? formatBytes(a.size) : null,
  ].filter(Boolean).join(' · ');
}

export function createPosterCache(media, isDisposed) {
  const posterViews = new Map(); // hash -> canvases in the current bin view

  function loadPoster(view) {
    const request = ++view.request;
    media.poster(view.asset).then((bmp) => {
      if (isDisposed() || request !== view.request || !posterViews.get(view.asset.hash)?.has(view)) return;
      view.draw(bmp);
    }, () => {});
  }

  return {
    repaint({ hash } = {}) {
      for (const view of posterViews.get(hash) || []) loadPoster(view);
    },
    clear() {
      posterViews.clear();
    },
    canvas(a, w, hgt) {
      const cv = h('canvas.tile-canvas', { width: w, height: hgt, 'aria-hidden': 'true' });
      let drawn;
      const draw = (bmp) => {
        if (drawn === bmp) return;
        const c2 = cv.getContext('2d');
        if (!c2) return;
        drawn = bmp;
        c2.fillStyle = '#111';
        c2.fillRect(0, 0, w, hgt);
        if (!bmp) return;
        const size = a.pictureSize || bmp;
        const k = Math.max(w / size.width, hgt / size.height);
        c2.drawImage(bmp, (w - size.width * k) / 2, (hgt - size.height * k) / 2, size.width * k, size.height * k);
      };
      draw(null);
      const view = { asset: a, draw, request: 0 };
      if (!posterViews.has(a.hash)) posterViews.set(a.hash, new Set());
      posterViews.get(a.hash).add(view);
      loadPoster(view);
      return cv;
    },
  };
}

export function createAssetTile(a, used, showFolder, env) {
  const { store, actions, proxies, selection, posters, isMissing, clickAsset, dragData, assetMenu } = env;
  const missing = isMissing(a);
  const t = tile({
    label: a.name,
    preview: a.kind === 'audio' ? h('span.tile-audio', icon('music', 26)) : posters.canvas(a, 160, 90),
    badge: a.kind === 'image' ? null : clock(a.duration),
    sub: missing ? 'File missing' : used ? 'Added' : showFolder && a.folder ? findBin(store.project, a.folder)?.name : null,
    selected: selection.has(a.id),
    onSelect: (e) => clickAsset(a, e),
    onAdd: () => actions.addAsset(a),
    drag: () => dragData(a),
    addLabel: `${a.name}, ${assetFacts(a)}${missing ? ', file missing' : ''}${used ? ', on the timeline' : ''}. Press Enter to add to the timeline`,
    plusLabel: `Add ${a.name} to timeline`,
  });
  t.dataset.asset = a.id;
  if (missing) t.querySelector('.tile-sub')?.classList.add('missing');
  if (canProxy(a)) paintProxy(t.querySelector('.tile-preview').appendChild(proxyBadge(a)), store, proxies);
  t.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    assetMenu(a, e);
  });
  return t;
}

export function createAssetRow(a, used, showFolder, env) {
  const { store, actions, proxies, selection, posters, isMissing, clickAsset, dragData, assetMenu } = env;
  const missing = isMissing(a);
  const thumb = a.kind === 'audio' ? h('span.media-row-thumb.audio', icon('music', 16)) : h('span.media-row-thumb', posters.canvas(a, 64, 36));
  const btn = h(`button.media-row${selection.has(a.id) ? '.selected' : ''}`, {
    type: 'button',
    draggable: 'true',
    'aria-pressed': String(selection.has(a.id)),
    'aria-label': `${a.name}, ${assetFacts(a)}${missing ? ', file missing' : ''}${used ? ', on the timeline' : ''}. Press Enter to add to the timeline`,
    'data-asset': a.id,
  },
  thumb,
  h('span.media-row-text',
    h('span.media-row-name', a.name),
    h('span.media-row-facts', { 'aria-hidden': 'true' }, icon(KIND_ICON[a.kind] || 'film', 12), assetFacts(a), showFolder && a.folder ? ` · ${findBin(store.project, a.folder)?.name || ''}` : ''),
  ),
  canProxy(a) ? proxyBadge(a) : null,
  missing ? h('span.media-row-used.missing', { 'aria-hidden': 'true' }, 'File missing') : used ? h('span.media-row-used', { 'aria-hidden': 'true' }, 'Added') : null,
  );
  btn.addEventListener('click', (e) => clickAsset(a, e));
  btn.addEventListener('dblclick', () => actions.addAsset(a));
  btn.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.repeat) {
      e.preventDefault();
      actions.addAsset(a);
    }
  });
  btn.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    assetMenu(a, e);
  });
  btn.addEventListener('dragstart', (e) => {
    e.dataTransfer.effectAllowed = 'copyMove';
    e.dataTransfer.setData(DRAG_MIME, JSON.stringify(dragData(a)));
    e.dataTransfer.setData('text/plain', a.name);
    document.body.classList.add('dragging-asset');
  });
  btn.addEventListener('dragend', () => document.body.classList.remove('dragging-asset'));
  const rowBadge = btn.querySelector('[data-proxy-asset]');
  if (rowBadge) paintProxy(rowBadge, store, proxies);
  const plus = h('button.icon-btn.small.media-row-add', { type: 'button', 'aria-label': `Add ${a.name} to timeline`, 'data-tip': 'Add to timeline' }, icon('plus', 14));
  plus.addEventListener('click', () => actions.addAsset(a));
  return h('div.media-row-cell', { role: 'listitem' }, btn, plus);
}
