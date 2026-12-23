/**
 * Shared searchable font picker: lists bundled fonts, uploaded project fonts
 * ("Your fonts"), and installed system fonts ("Device fonts") with live
 * font-face previews, search filtering, refresh, and optional font upload.
 */
import { h, announce } from '../lib/dom.js';
import { icon } from '../lib/icons.js';
import { uidFor } from './inspector/common.js';
import { selectField } from './controls.js';
import { fontOptions, fontCss } from '../model/catalog.js';
import { FONT_ACCEPT } from '../media/fonts.js';
import { deviceFonts, fontsVersion, loadDeviceFonts, onFontsChange, isFontInstalled, fontWeightsFor, closestFontWeight } from '../engine/font-registry.js';
import { favoriteFonts, toggleFavoriteFont, onFavoriteFontsChange } from './prefs.js';

const GROUP_LABELS = {
  favorites: 'Favorites',
  uploaded: 'Your fonts',
  device: 'Device fonts',
};

export function createFontPicker({
  label = 'Font',
  project = null,
  value = '',
  includeDefault = false,
  allowUpload = false,
  onUpload = null,
  onChange = () => {},
  rowClass = 'insp-row',
} = {}) {
  const id = uidFor('font');
  const labelId = `${id}-label`;
  const currentName = h('span.font-current-name');
  const missingBadge = h('span.font-missing', { hidden: true }, '(not installed)');
  const current = h('span.font-current', currentName, missingBadge);
  const btn = h('button.select.font-button', {
    type: 'button',
    id,
    'aria-haspopup': 'listbox',
    'aria-expanded': 'false',
    'aria-labelledby': `${labelId} ${id}`,
  }, current);

  const search = h('input.input.font-search', {
    type: 'search',
    placeholder: 'Search fonts...',
    'aria-label': 'Search fonts',
    spellcheck: false,
    autocomplete: 'off',
  });
  let onlyFavorites = false;
  const favFilterBtn = h('button.icon-btn.small.font-fav-filter', {
    type: 'button',
    'aria-label': 'Show favorite fonts only',
    'aria-pressed': 'false',
    'data-tip': 'Favorites only',
  }, icon('star', 14));
  const refreshBtn = h('button.icon-btn.small.font-refresh', {
    type: 'button',
    'aria-label': 'Refresh device fonts',
    'data-tip': 'Refresh device fonts',
  }, icon('refresh', 14));
  const list = h('ul.font-list', {
    role: 'listbox',
    id: `${id}-list`,
    tabindex: '-1',
    'aria-labelledby': labelId,
    hidden: true,
  });
  const emptyMsg = h('li.font-empty', { role: 'presentation', hidden: true }, 'No matching fonts');
  const popover = h('div.font-popover', { hidden: true }, h('div.font-popover-head', search, favFilterBtn, refreshBtn), list);

  let upload = null;
  let file = null;
  if (allowUpload) {
    file = h('input', { type: 'file', accept: FONT_ACCEPT, hidden: true, tabindex: '-1', 'aria-hidden': 'true' });
    upload = h('button.icon-btn.font-upload', { type: 'button', 'aria-label': 'Upload font', 'data-tip': 'Upload font (TTF, OTF, WOFF)' }, icon('upload', 16));
    upload.addEventListener('click', () => file.click());
    file.addEventListener('change', () => {
      const f = file.files?.[0];
      file.value = '';
      if (f && onUpload) onUpload(f);
    });
  }

  let fixedValue = typeof value === 'function' ? null : (value ?? '');
  const getProject = () => (typeof project === 'function' ? project() : project);
  const getValue = () => (typeof value === 'function' ? (value() ?? '') : fixedValue);

  let options = [];
  let optionEls = [];
  let groupHeaders = [];
  let sig = '';
  let activeIndex = 0;
  let observer = null;

  const applyFontFace = (el) => {
    if (!el.dataset.css || el.style.fontFamily) return;
    el.style.fontFamily = el.dataset.css;
  };

  if (typeof IntersectionObserver === 'function') {
    observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        applyFontFace(entry.target);
        observer.unobserve(entry.target);
      }
    }, { root: list, rootMargin: '120px 0px' });
  }

  const visibleOptionEls = () => optionEls.filter((el) => !el.hidden);
  const sigOf = (proj) => `${fontsVersion()}|${(proj?.fonts || []).map((f) => f.family).join('|')}|${favoriteFonts().join('\0')}`;

  const applyFilter = () => {
    const q = search.value.trim().toLowerCase();
    const visibleByGroup = new Map();
    let anyVisible = false;
    for (const el of optionEls) {
      const group = el.dataset.group || '';
      const favOk = !onlyFavorites || group === 'favorites';
      const match = favOk && (!q || el._lower.includes(q));
      if (el.hidden !== !match) el.hidden = !match;
      if (match) {
        anyVisible = true;
        visibleByGroup.set(group, true);
      }
    }
    for (const { el, group } of groupHeaders) {
      const hide = !visibleByGroup.has(group);
      if (el.hidden !== hide) el.hidden = hide;
    }
    emptyMsg.textContent = onlyFavorites && !q ? 'No favorite fonts yet' : 'No matching fonts';
    if (emptyMsg.hidden !== anyVisible) emptyMsg.hidden = anyVisible;
  };

  const build = () => {
    const proj = getProject();
    const baseOptions = fontOptions(proj, { includeDefault, deviceFonts: deviceFonts() });
    const favSet = new Set(favoriteFonts());
    const favItems = baseOptions
      .filter((f) => f.value !== '' && favSet.has(f.value))
      .sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }))
      .map((f) => ({ ...f, group: 'favorites' }));
    if (favItems.length) {
      const defIdx = baseOptions[0]?.value === '' ? 1 : 0;
      options = [...baseOptions.slice(0, defIdx), ...favItems, ...baseOptions.slice(defIdx)];
    } else {
      options = baseOptions;
    }
    sig = sigOf(proj);
    const items = [];
    optionEls = [];
    groupHeaders = [];
    let lastGroup = null;

    observer?.disconnect();
    options.forEach((f, i) => {
      if (f.group !== lastGroup) {
        lastGroup = f.group;
        const heading = GROUP_LABELS[f.group];
        if (heading) {
          const header = h('li.font-group', { role: 'presentation' }, heading);
          groupHeaders.push({ el: header, group: f.group });
          items.push(header);
        }
      }
      const css = f.css || fontCss(f.value);
      const labelSpan = h('span.font-option-label', f.label);
      let starBtn = null;
      if (f.value !== '') {
        const starred = favSet.has(f.value);
        starBtn = h('button.icon-btn.font-star', {
          type: 'button',
          tabindex: '-1',
          'aria-pressed': String(starred),
          'aria-label': starred ? `Unfavorite ${f.label}` : `Favorite ${f.label}`,
          'data-tip': starred ? 'Remove from favorites' : 'Add to favorites',
        }, icon('star', 13));
        starBtn.addEventListener('pointerdown', (e) => {
          e.preventDefault();
          e.stopPropagation();
        });
        starBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          toggleFavoriteFont(f.value);
        });
      }
      const li = h('li.font-option', {
        role: 'option',
        id: `${id}-o${i}`,
        'aria-selected': 'false',
        dataset: { font: f.value, group: f.group || '', css },
      }, labelSpan, starBtn);
      li._lower = f.label.toLowerCase();
      if (observer) observer.observe(li);
      else if (i < 25) li.style.fontFamily = css;
      li.addEventListener('pointerdown', (e) => e.preventDefault());
      li.addEventListener('click', () => choose(f.value));
      optionEls.push(li);
      items.push(li);
    });
    items.push(emptyMsg);
    list.replaceChildren(...items);
    applyFilter();
  };

  const labelOf = (v) => {
    if (v === '' && includeDefault) return 'Default (style)';
    return options.find((x) => x.value === v)?.label || v;
  };

  const paint = () => {
    const proj = getProject();
    const nextSig = sigOf(proj);
    if (nextSig !== sig) build();
    const v = getValue();
    currentName.textContent = labelOf(v);
    currentName.style.fontFamily = fontCss(v || 'Inter');
    const missing = Boolean(v) && !isFontInstalled(v, proj);
    missingBadge.hidden = !missing;
    missingBadge.textContent = missing ? '(not installed)' : '';
    optionEls.forEach((o) => o.setAttribute('aria-selected', String(o.dataset.font === v)));
  };

  const setActiveVisible = (idx, { scroll = true } = {}) => {
    const vis = visibleOptionEls();
    if (!vis.length) {
      optionEls.forEach((o) => o.classList.remove('active'));
      list.removeAttribute('aria-activedescendant');
      return;
    }
    activeIndex = Math.max(0, Math.min(vis.length - 1, idx));
    const target = vis[activeIndex];
    optionEls.forEach((o) => o.classList.toggle('active', o === target));
    list.setAttribute('aria-activedescendant', target.id);
    if (scroll) target.scrollIntoView({ block: 'nearest' });
  };

  const open = (focusTarget = 'search') => {
    search.value = '';
    applyFilter();
    popover.hidden = false;
    list.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
    const vis = visibleOptionEls();
    const curIdx = Math.max(0, vis.findIndex((o) => o.dataset.font === getValue()));
    setActiveVisible(curIdx);
    if (focusTarget === 'list') list.focus();
    else search.focus();
  };

  const close = (refocus = true) => {
    if (popover.hidden) return;
    popover.hidden = true;
    list.hidden = true;
    btn.setAttribute('aria-expanded', 'false');
    if (refocus) btn.focus();
  };

  const choose = (font) => {
    close();
    if (font === getValue()) return;
    fixedValue = font;
    onChange(font);
    paint();
    announce(`Font ${labelOf(font)}`);
  };

  btn.addEventListener('click', () => (popover.hidden ? open('search') : close()));
  btn.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      open('list');
    }
  });

  search.addEventListener('input', () => {
    applyFilter();
    list.scrollTop = 0;
    setActiveVisible(0, { scroll: false });
  });
  search.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveVisible(0);
      list.focus();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const vis = visibleOptionEls();
      if (vis.length) choose(vis[activeIndex]?.dataset.font ?? vis[0].dataset.font);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      close();
    }
  });

  favFilterBtn.addEventListener('pointerdown', (e) => e.preventDefault());
  favFilterBtn.addEventListener('click', () => {
    onlyFavorites = !onlyFavorites;
    favFilterBtn.setAttribute('aria-pressed', String(onlyFavorites));
    applyFilter();
    list.scrollTop = 0;
    setActiveVisible(0, { scroll: false });
  });

  let refreshing = false;
  refreshBtn.addEventListener('pointerdown', (e) => e.preventDefault());
  refreshBtn.addEventListener('click', async () => {
    if (refreshing) return;
    refreshing = true;
    // Keep the button enabled so a focused click doesn't blur it and trigger popover focusout close.
    refreshBtn.setAttribute('aria-disabled', 'true');
    refreshBtn.setAttribute('aria-busy', 'true');
    try {
      await loadDeviceFonts({ force: true });
      paint();
      announce('Device fonts refreshed');
    } finally {
      refreshing = false;
      refreshBtn.removeAttribute('aria-disabled');
      refreshBtn.removeAttribute('aria-busy');
    }
  });

  let typed = '';
  let typedAt = 0;
  list.addEventListener('keydown', (e) => {
    e.stopPropagation();
    const vis = visibleOptionEls();
    if (e.key === 'ArrowDown') setActiveVisible(activeIndex + 1);
    else if (e.key === 'ArrowUp') setActiveVisible(activeIndex - 1);
    else if (e.key === 'Home') setActiveVisible(0);
    else if (e.key === 'End') setActiveVisible(vis.length - 1);
    else if (e.key === 'Enter' || e.key === ' ') {
      const target = vis[activeIndex];
      if (target) choose(target.dataset.font);
    } else if (e.key === 'Escape') close();
    else if (e.key === 'Tab') {
      close(false);
      return;
    } else if (e.key.length === 1 && /\S/.test(e.key)) {
      const now = performance.now();
      typed = now - typedAt > 700 ? e.key.toLowerCase() : typed + e.key.toLowerCase();
      typedAt = now;
      const i = vis.findIndex((o) => o.textContent.toLowerCase().startsWith(typed));
      if (i >= 0) setActiveVisible(i);
    } else return;
    e.preventDefault();
  });

  popover.addEventListener('focusout', (e) => {
    if (!popover.contains(e.relatedTarget) && e.relatedTarget !== btn) close(false);
  });

  let wasConnected = false;
  let unsub = null;
  let unsubFav = null;
  const rowSpec = rowClass ? `div.field.${rowClass}.font-field` : 'div.field.font-field';
  const controlChildren = [btn, popover];
  if (upload && file) controlChildren.push(upload, file);
  const el = h(rowSpec, h('span.field-label', { id: labelId }, label), h('div.insp-row-control.font-wrap', ...controlChildren));

  const onSync = () => {
    if (el.isConnected) wasConnected = true;
    else if (wasConnected) {
      unsub?.();
      unsubFav?.();
      return;
    }
    paint();
  };
  unsub = onFontsChange(onSync);
  unsubFav = onFavoriteFontsChange(onSync);
  build();
  paint();

  return {
    el,
    set(v) {
      fixedValue = v ?? '';
      paint();
    },
    sync() {
      paint();
    },
    destroy() {
      unsub();
      unsubFav();
      observer?.disconnect();
    },
  };
}

/**
 * Dynamic font weight selector: lists only the weights available for the
 * active font (from Windows DirectWrite or bundled weights) and syncs when the
 * font or device font registry changes.
 */
export function createWeightPicker({
  label = 'Weight',
  font = '',
  value = 400,
  includeDefault = false,
  onChange = () => {},
  rowClass = 'insp-row',
} = {}) {
  let fixedFont = typeof font === 'function' ? null : (font ?? '');
  let fixedValue = typeof value === 'function' ? null : (value ?? '');
  const getFont = () => (typeof font === 'function' ? (font() ?? '') : fixedFont);
  const getValue = () => (typeof value === 'function' ? (value() ?? '') : fixedValue);

  const field = selectField({
    label,
    options: [],
    value: '',
    onChange: (v) => {
      fixedValue = v === '' ? null : Number(v);
      onChange(fixedValue);
    },
  });
  if (rowClass) field.el.classList.add(rowClass);
  field.el.classList.add('weight-field');
  field.select.classList.add('weight-select');

  let sig = '';
  const sync = () => {
    const f = getFont();
    const nextSig = `${f}|${fontsVersion()}|${includeDefault ? 1 : 0}`;
    const v = getValue();
    if (nextSig !== sig) {
      sig = nextSig;
      const opts = fontWeightsFor(f, { includeDefault });
      field.select.replaceChildren(...opts.map((o) => h('option', { value: String(o.value) }, o.label)));
      field.select.disabled = opts.length <= 1;
    }
    const target = v === '' || v == null ? '' : String(closestFontWeight(v, f));
    if (field.select.value !== target) field.select.value = target;
  };

  let wasConnected = false;
  let unsub = null;
  unsub = onFontsChange(() => {
    if (field.el.isConnected) wasConnected = true;
    else if (wasConnected) {
      unsub?.();
      return;
    }
    sync();
  });
  sync();

  return {
    el: field.el,
    select: field.select,
    set(v, nextFont) {
      if (nextFont !== undefined) fixedFont = nextFont ?? '';
      fixedValue = v ?? '';
      sync();
    },
    sync,
    destroy() {
      unsub?.();
    },
  };
}
