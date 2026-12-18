/**
 * Proxy media badge rendering and context-menu items for the Media panel.
 */
import { h, announce } from '../../lib/dom.js';
import { icon } from '../../lib/icons.js';
import { canProxy, proxyMode, heavyReason, REASON_LABEL } from '../../model/proxy.js';
import { toast } from '../dialog.js';

/**
 * Proxy status of a media item for its badge: { state, text, label } where
 * text is the short badge text and label the spoken/tooltip description.
 * state 'none' hides the badge.
 */
export function proxyBadgeState(asset, proxies, mode = 'auto') {
  if (!proxies || !canProxy(asset)) return { state: 'none', text: '', label: '' };
  const st = proxies.status(asset);
  const pct = Math.round(st.progress * 100);
  const reason = REASON_LABEL[proxies.isSlow?.(asset) ? 'slow' : heavyReason(asset)];
  const why = reason ? ` (${reason})` : '';
  switch (st.state) {
    case 'ready':
      return { state: 'ready', text: 'Proxy', label: mode === 'off' ? 'Proxy ready, not used while proxy media is off' : `Plays from a proxy in the preview${why}` };
    case 'generating':
      return { state: 'generating', text: `Proxy ${pct}%`, label: `Making a proxy${why}, ${pct}%`, progress: st.progress };
    case 'queued':
      return { state: 'queued', text: 'Proxy', label: `Waiting to make a proxy${why}` };
    case 'error':
      return { state: 'error', text: 'Proxy', label: `Proxy failed: ${st.error || 'unknown error'}` };
    default:
      return { state: 'none', text: '', label: '' };
  }
}

export function proxyBadge(a) {
  // Painted once it is in its item, which carries the spoken status.
  return h('span.proxy-badge', { 'data-proxy-asset': a.id, 'aria-hidden': 'true', hidden: true }, icon('zap', 10), h('span.proxy-badge-text'), h('span.proxy-badge-bar', h('span')));
}

export function paintProxy(el, store, proxies) {
  const a = store.project.assets[el.dataset.proxyAsset];
  const b = proxyBadgeState(a, proxies, proxyMode(store.project));
  el.dataset.state = b.state;
  el.hidden = b.state === 'none';
  el.querySelector('.proxy-badge-text').textContent = b.text;
  el.style.setProperty('--progress', String(b.progress || 0));
  el.title = b.label;
  // Screen readers hear the status on the item itself.
  const host = el.closest('[data-asset]');
  if (host) {
    if (b.label) host.setAttribute('aria-description', b.label);
    else host.removeAttribute('aria-description');
  }
}

export function repaintProxies(rootEl, store, proxies, hash) {
  for (const el of rootEl.querySelectorAll('[data-proxy-asset]')) {
    const a = store.project.assets[el.dataset.proxyAsset];
    if (a && (!hash || a.hash === hash)) paintProxy(el, store, proxies);
  }
}

/** Media menu items for proxies of the chosen items. */
export function proxyMenu(list, store, actions, proxies) {
  const videos = list.filter(canProxy);
  if (!proxies || !videos.length) return [];
  const mode = proxyMode(store.project);
  const states = videos.map((x) => proxies.status(x).state);
  const offNote = () => {
    if (mode === 'off') toast('Proxy media is off for this project. Turn it on in the project details to use proxies.', { action: { label: 'Turn on', onClick: () => actions.setProxyMode('on') } });
  };
  const create = () => {
    videos.forEach((x) => proxies.create(x));
    announce(videos.length === 1 ? `Making a proxy for ${videos[0].name}` : `Making proxies for ${videos.length} videos`);
    offNote();
  };
  const remove = async () => {
    for (const x of videos) await proxies.remove(x);
    announce(videos.length === 1 ? 'Proxy deleted' : 'Proxies deleted');
  };
  if (videos.length === 1) {
    const st = states[0];
    if (st === 'ready') return [{ label: 'Delete proxy', icon: 'zap', onSelect: remove }];
    if (st === 'queued' || st === 'generating') return [{ label: 'Stop making proxy', icon: 'close', onSelect: remove }];
    return [{ label: st === 'error' ? 'Try proxy again' : 'Create proxy', icon: 'zap', onSelect: create }];
  }
  const items = [];
  if (states.some((st) => st !== 'ready')) items.push({ label: 'Create proxies', icon: 'zap', onSelect: create });
  if (states.some((st) => st !== 'none' && st !== 'error')) items.push({ label: 'Delete proxies', icon: 'zap', onSelect: remove });
  return items;
}
