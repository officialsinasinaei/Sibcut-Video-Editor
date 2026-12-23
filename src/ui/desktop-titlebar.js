/**
 * Custom Windows 10/11 titlebar and window caption controls for the Electron
 * Desktop Shell. Only mounts when `window.sibcutDesktop` is exposed by preload.
 */
import { h } from '../lib/dom.js';
import { appIcon } from '../lib/icons.js';
import { getDesktopBridge } from '../desktop/bridge.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

function captionSvg(paths) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', '12');
  svg.setAttribute('height', '12');
  svg.setAttribute('viewBox', '0 0 12 12');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');
  for (const attrs of paths) {
    const el = document.createElementNS(SVG_NS, attrs.tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k !== 'tag') el.setAttribute(k, v);
    }
    svg.appendChild(el);
  }
  return svg;
}

const MINIMIZE_GLYPH = () => captionSvg([{ tag: 'path', d: 'M2 6h8', stroke: 'currentColor', 'stroke-width': '1.2' }]);
const MAXIMIZE_GLYPH = () => captionSvg([{ tag: 'rect', x: '2.5', y: '2.5', width: '7', height: '7', stroke: 'currentColor', 'stroke-width': '1.2' }]);
const RESTORE_GLYPH = () => captionSvg([
  { tag: 'rect', x: '2.5', y: '4', width: '5.5', height: '5.5', stroke: 'currentColor', 'stroke-width': '1.2' },
  { tag: 'path', d: 'M4 4V2.5h5.5V8H8', stroke: 'currentColor', 'stroke-width': '1.2' },
]);
const CLOSE_GLYPH = () => captionSvg([
  { tag: 'path', d: 'M2.5 2.5l7 7M9.5 2.5l-7 7', stroke: 'currentColor', 'stroke-width': '1.2', 'stroke-linecap': 'round' },
]);

/**
 * Mount the Sibcut desktop titlebar above `#app` when running in Electron.
 * Returns `{ el, setTitle, dispose }` or `null` in non-desktop environments.
 */
export function mountDesktopTitlebar(title = 'Sibcut') {
  const bridge = getDesktopBridge();
  if (!bridge) return null;

  document.documentElement.dataset.desktop = 'true';

  const fallbackTitle = title;
  const titleEl = h('span.desktop-titlebar-title', fallbackTitle);
  const setTitle = (next) => {
    const text = String(next || '').trim() || fallbackTitle;
    if (titleEl.textContent !== text) titleEl.textContent = text;
  };

  const minBtn = h('button.desktop-win-btn', {
    type: 'button',
    'data-window-action': 'minimize',
    'aria-label': 'Minimize',
    title: 'Minimize',
    onclick: () => bridge.window?.minimize?.(),
  }, MINIMIZE_GLYPH());

  const maxBtn = h('button.desktop-win-btn', {
    type: 'button',
    'data-window-action': 'maximize',
    'aria-label': 'Maximize',
    title: 'Maximize',
    onclick: () => bridge.window?.toggleMaximize?.(),
  }, MAXIMIZE_GLYPH());

  const closeBtn = h('button.desktop-win-btn.close', {
    type: 'button',
    'data-window-action': 'close',
    'aria-label': 'Close',
    title: 'Close',
    onclick: () => bridge.window?.close?.(),
  }, CLOSE_GLYPH());

  const bar = h('header.desktop-titlebar', { 'aria-label': 'Window title bar', 'data-maximized': 'false' },
    h('div.desktop-titlebar-brand',
      appIcon(16),
      titleEl,
    ),
    h('div.desktop-window-controls', minBtn, maxBtn, closeBtn),
  );

  const syncMaximized = (maximized) => {
    const isMax = Boolean(maximized);
    bar.dataset.maximized = String(isMax);
    const label = isMax ? 'Restore' : 'Maximize';
    maxBtn.setAttribute('aria-label', label);
    maxBtn.setAttribute('title', label);
    maxBtn.replaceChildren(isMax ? RESTORE_GLYPH() : MAXIMIZE_GLYPH());
  };

  let disposed = false;
  let receivedEvent = false;
  const offMax = bridge.window?.onMaximizedChange?.((next) => {
    receivedEvent = true;
    if (!disposed) syncMaximized(next);
  });

  bridge.window?.isMaximized?.().then((next) => {
    if (!disposed && !receivedEvent) syncMaximized(next);
  }).catch(() => {});

  let titleObserver = null;
  if (typeof MutationObserver === 'function' && document.head) {
    titleObserver = new MutationObserver(() => {
      if (!disposed) setTitle(document.title);
    });
    titleObserver.observe(document.head, { childList: true, characterData: true, subtree: true });
  }

  document.body.prepend(bar);

  return {
    el: bar,
    setTitle,
    dispose() {
      disposed = true;
      titleObserver?.disconnect();
      offMax?.();
      bar.remove();
      delete document.documentElement.dataset.desktop;
    },
  };
}
