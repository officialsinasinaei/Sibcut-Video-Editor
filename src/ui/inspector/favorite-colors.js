/**
 * Compact per-project favorite color swatch row shared by color pickers.
 * Saves unique lowercase #rrggbb hex strings on `project.favoriteColors`.
 */
import { h, announce } from '../../lib/dom.js';
import { icon } from '../../lib/icons.js';
import { MAX_FAVORITE_COLORS } from '../../model/project.js';

function normalizeHex(raw) {
  if (typeof raw !== 'string') return '';
  let v = raw.trim().toLowerCase();
  if (!v) return '';
  if (!v.startsWith('#')) v = `#${v}`;
  if (/^#[0-9a-f]{3}$/.test(v)) v = `#${v[1]}${v[1]}${v[2]}${v[2]}${v[3]}${v[3]}`;
  return /^#[0-9a-f]{6}$/.test(v) ? v : '';
}

function readFavorites(project) {
  const list = Array.isArray(project?.favoriteColors) ? project.favoriteColors : [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const hex = normalizeHex(item);
    if (!hex || seen.has(hex)) continue;
    seen.add(hex);
    out.push(hex);
    if (out.length >= MAX_FAVORITE_COLORS) break;
  }
  return out;
}

/**
 * Compact per-project favorite color swatch row.
 * @param {{ store: object, getColor: () => string, onPick: (hex: string) => void }} opts
 * @returns {{ el: HTMLElement, sync: () => void }}
 */
export function favoriteColorsRow({ store, getColor, onPick }) {
  const listEl = h('div.fav-colors-list', { role: 'group', 'aria-label': 'Favorite colors' });
  const addBtn = h('button.fav-add', {
    type: 'button',
    'aria-label': 'Save favorite color',
    'data-tip': 'Save current color',
    title: 'Save current color',
  }, icon('plus', 12));
  const el = h('div.fav-colors', listEl, addBtn);

  let sig = '';

  const remove = (hex) => {
    store.update('Remove favorite color', (p) => {
      const prev = readFavorites(p);
      if (!prev.includes(hex)) return false;
      p.favoriteColors = prev.filter((c) => c !== hex);
    }, { structural: false });
    announce(`Removed ${hex.toUpperCase()} from favorite colors`);
    sync();
  };

  const save = () => {
    const hex = normalizeHex(getColor?.());
    if (!hex) return;
    let saved = false;
    store.update('Save favorite color', (p) => {
      const prev = readFavorites(p);
      if (prev.includes(hex) || prev.length >= MAX_FAVORITE_COLORS) return false;
      p.favoriteColors = [...prev, hex];
      saved = true;
    }, { structural: false });
    if (saved) announce(`Saved ${hex.toUpperCase()} to favorite colors`);
    sync();
  };

  addBtn.addEventListener('click', save);

  const sync = () => {
    const colors = readFavorites(store.project);
    const active = normalizeHex(getColor?.());
    const nextSig = colors.join(',');
    if (nextSig !== sig) {
      sig = nextSig;
      listEl.replaceChildren(...colors.map((hex) => {
        const upper = hex.toUpperCase();
        const swatch = h('button.fav-swatch', {
          type: 'button',
          dataset: { color: hex },
          'aria-label': `Use color ${upper}`,
          'aria-pressed': String(hex === active),
          title: `${upper} (right-click to remove)`,
          style: { backgroundColor: hex },
        });
        swatch.addEventListener('click', () => onPick?.(hex));
        swatch.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          remove(hex);
        });
        const removeBtn = h('button.fav-remove', {
          type: 'button',
          dataset: { color: hex },
          'aria-label': `Remove favorite color ${upper}`,
          title: `Remove ${upper}`,
        }, icon('close', 10));
        removeBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          remove(hex);
        });
        return h('div.fav-swatch-wrap', { dataset: { color: hex } }, swatch, removeBtn);
      }));
    }
    for (const wrap of listEl.children) {
      const hex = wrap.dataset.color;
      const on = Boolean(active && hex === active);
      wrap.classList.toggle('is-active', on);
      const swatch = wrap.querySelector('.fav-swatch');
      if (swatch) swatch.setAttribute('aria-pressed', String(on));
    }
    const atCap = colors.length >= MAX_FAVORITE_COLORS;
    const exists = Boolean(active && colors.includes(active));
    addBtn.disabled = !active || exists || atCap;
    const tip = atCap
      ? `Favorite colors full (${MAX_FAVORITE_COLORS} max)`
      : exists
        ? 'Color already saved'
        : 'Save current color';
    addBtn.setAttribute('data-tip', tip);
    addBtn.setAttribute('title', tip);
  };

  sync();
  return { el, sync };
}
