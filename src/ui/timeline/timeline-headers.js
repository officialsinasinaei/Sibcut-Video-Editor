/**
 * Timeline track row layout and track header rendering (lock, hide, mute,
 * solo, options menu, rename, and base-track cover button).
 */
import { h } from '../../lib/dom.js';
import { icon } from '../../lib/icons.js';
import { toast } from '../dialog.js';
import { openTrackMenu } from './timeline-menus.js';

const GAP_TOP = 28; // drop zone above the first track
const GAP_BOTTOM = 40;
const TRACK_GAP = 4;

const HEIGHTS = { video: 52, main: 64, audio: 44, text: 30, effect: 26, filter: 26, adjust: 26 };
const TRACK_ICON = { video: 'film', audio: 'music', text: 'text', effect: 'effects', filter: 'filters', adjust: 'adjust' };
export const TRACK_NAME = { video: 'Video', audio: 'Audio', text: 'Text', effect: 'Effects', filter: 'Filters', adjust: 'Color' };
const SIZE_FACTOR = { small: 0.7, medium: 1, large: 1.6 };

// Touch screens get lanes tall enough for 40px tap targets.
const coarse = globalThis.matchMedia?.('(pointer: coarse)') || { matches: false };

export function computeRows(tracks) {
  let y = GAP_TOP;
  const rows = tracks.map((track, index) => {
    const base = track.main ? HEIGHTS.main : HEIGHTS[track.kind] || 40;
    const hgt = Math.max(Math.round(base * (SIZE_FACTOR[track.size] || 1)), coarse.matches ? 40 : 0, 20);
    const row = { track, index, y, h: hgt };
    y += hgt + TRACK_GAP;
    return row;
  });
  return { rows, totalH: y - TRACK_GAP + GAP_BOTTOM };
}

/** Each row's track name: its own, or "Base track", "Text track 2"... */
export function trackNames(rows) {
  const counts = {};
  return rows.map(({ track }) => {
    counts[track.kind] = (counts[track.kind] || 0) + 1;
    return track.name || (track.main ? 'Base track' : `${TRACK_NAME[track.kind]} track ${counts[track.kind]}`);
  });
}

export function createHeadersRenderer(ctx, headers) {
  const { store, actions } = ctx;
  let headerSig = '';

  function trackMenu(anchor, track) {
    openTrackMenu({ store, actions }, anchor, track, TRACK_NAME);
  }

  function render(rows, totalH) {
    const anySolo = store.project.tracks.some((t) => t.solo);
    const sig = `${anySolo}|` + store.project.tracks.map((t) => `${t.id}:${t.kind}:${t.main}:${t.locked}:${t.hidden}:${t.muted}:${t.solo}:${t.name}:${t.size}`).join('|');
    headers.style.height = `${totalH}px`;
    if (sig === headerSig) return;
    headerSig = sig;
    const names = trackNames(rows);
    // The headers are rebuilt whole: a button that had keyboard focus (Lock was just pressed)
    // gets it back on its new self, or the next key would land on the page.
    const had = headers.contains(document.activeElement) ? document.activeElement.closest('button[data-act]') : null;
    const refocus = had ? { track: had.closest('[data-track]')?.dataset.track, act: had.dataset.act } : null;
    headers.replaceChildren(...rows.map(({ track, y, h: hgt }, i) => {
      const name = names[i];
      track._label = name;
      const btn = (prop, on, off, labelOn, labelOff) => {
        const b = h('button.icon-btn.small', { type: 'button', 'data-act': prop, 'aria-pressed': String(Boolean(track[prop])), 'aria-label': `${track[prop] ? labelOff : labelOn} ${name}`, 'data-tip': track[prop] ? labelOff : labelOn }, icon(track[prop] ? on : off, 14));
        b.addEventListener('click', () => actions.toggleTrack(track.id, prop));
        return b;
      };
      const controls = [btn('locked', 'lock', 'unlock', 'Lock', 'Unlock')];
      if (track.kind !== 'audio') controls.push(btn('hidden', 'eyeOff', 'eye', 'Hide', 'Show'));
      if (track.kind === 'audio' || track.kind === 'video') controls.push(btn('muted', 'mute', 'volume', 'Mute', 'Unmute'));
      if (track.solo || (anySolo && (track.kind === 'audio' || track.kind === 'video'))) {
        const solo = h('button.icon-btn.small.solo-btn', { type: 'button', 'data-act': 'solo', 'aria-pressed': String(Boolean(track.solo)), 'aria-label': `${track.solo ? 'Unsolo' : 'Solo'} ${name}`, 'data-tip': track.solo ? 'Unsolo' : 'Solo' }, icon('solo', 14));
        solo.addEventListener('click', () => actions.toggleSolo(track.id));
        controls.push(solo);
      }
      const more = h('button.icon-btn.small.tl-header-more', { type: 'button', 'data-act': 'more', 'aria-label': `${name} options`, 'aria-haspopup': 'menu', 'data-tip': 'Track options' }, icon('more', 14));
      more.addEventListener('click', () => trackMenu(more, track));
      controls.push(more);
      const head = h(`div.tl-header${track.main ? '.main' : ''}${track.solo ? '.solo' : ''}`, { style: { top: `${y}px`, height: `${hgt}px` }, role: 'group', 'aria-label': name, 'data-track': track.id },
        h('span.tl-header-icon', { 'data-tip': name }, icon(TRACK_ICON[track.kind], 14)),
        hgt >= 40 || track.name ? h('span.tl-header-name', { title: name }, name) : null,
        h('div.tl-header-btns', controls),
      );
      head.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        trackMenu({ x: e.clientX, y: e.clientY }, track);
      });
      head.addEventListener('dblclick', (e) => {
        if (e.target.closest('button')) return;
        actions.renameTrack(track.id);
      });
      if (track.main) {
        const cover = h('button.tl-cover', { type: 'button', 'aria-label': 'Cover: use the frame at the playhead as the project thumbnail', 'data-tip': 'Use the frame at the playhead as the project thumbnail' }, icon('pencil', 12), h('span', 'Cover'));
        cover.addEventListener('click', () => {
          store.update('Set thumbnail', (p) => {
            p.cover = { time: store.time };
          }, { structural: false });
          ctx.editor.saveCover();
          toast('Thumbnail set to the current frame.', { kind: 'success' });
        });
        head.append(cover);
      }
      return head;
    }));
    if (refocus?.track) {
      const head = [...headers.children].find((x) => x.dataset.track === refocus.track);
      (head?.querySelector(`button[data-act="${refocus.act}"]`) || head?.querySelector('button'))?.focus({ preventScroll: true });
    }
  }

  return {
    render,
    resetSig() {
      headerSig = '';
    },
  };
}
