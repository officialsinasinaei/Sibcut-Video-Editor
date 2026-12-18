/**
 * Shared formatting helpers, icons, and progress dialog for the Home screen.
 */
import { createElement } from 'lucide';
import { h } from '../lib/dom.js';
import { RATIOS } from '../model/project.js';
import { TRASH_DAYS } from '../storage/library.js';
import { openDialog } from './dialog.js';

const DAY = 24 * 60 * 60 * 1000;

/** "a, b, c and 2 more" for toasts. */
export const fewNames = (list) => `${list.slice(0, 3).join(', ')}${list.length > 3 ? ` and ${list.length - 3} more` : ''}`;

export function lucide(node, size = 16) {
  const el = createElement(node);
  el.setAttribute('width', size);
  el.setAttribute('height', size);
  el.setAttribute('aria-hidden', 'true');
  el.setAttribute('focusable', 'false');
  el.classList.add('icon');
  return el;
}

export function relTime(ts, now = Date.now()) {
  const d = now - ts;
  const m = Math.round(d / 60000);
  if (m < 1) return 'Just now';
  if (m < 60) return `${m} min ago`;
  const hr = Math.round(m / 60);
  if (hr < 24) return `${hr} hour${hr === 1 ? '' : 's'} ago`;
  return new Date(ts).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

export function formatSize(n) {
  if (!Number.isFinite(n) || n <= 0) return '0 KB';
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

/** Days left before a trashed project is deleted for good. */
export function daysLeft(deletedAt, now = Date.now()) {
  return Math.max(0, Math.ceil((deletedAt + TRASH_DAYS * DAY - now) / DAY));
}

export function ratioGlyph(id, max = 18) {
  const r = RATIOS.find((x) => x.id === id);
  const w = r ? r.w : 16;
  const hh = r ? r.h : 9;
  const k = max / Math.max(w, hh);
  return h('span.ratio-glyph', { style: { width: `${Math.round(w * k)}px`, height: `${Math.round(hh * k)}px` } });
}

export function progressDialog(title, text) {
  const bar = h('progress.home-progress', { max: 1, value: 0, 'aria-label': title });
  const label = h('p.dialog-text', { role: 'status' }, text);
  const d = openDialog({ title, body: h('div', label, bar), className: 'small', closeOnBackdrop: false });
  return {
    set(done, total, msg) {
      bar.max = Math.max(1, total);
      bar.value = done;
      if (msg) label.textContent = msg;
    },
    close: () => d.close(),
  };
}
