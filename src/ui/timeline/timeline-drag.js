/**
 * Timeline pointer and touch interactions: clip move, edge trim, keyframe
 * drag, marquee selection, transition-chip edge trim, touch pinch/long-press,
 * floating trim readout, and progressive edge auto-scroll.
 */
import { h, clamp } from '../../lib/dom.js';
import { uid } from '../../lib/ids.js';
import { US, timecode, snapToFrame } from '../../lib/time.js';
import * as T from '../../model/timeline.js';
import { pref } from '../preferences-dialog.js';
import { createTimelineTouch } from './timeline-touch.js';
import { snapVolume, formatVolumeTip, formatFadeTip } from './timeline-clips.js';

const SNAP_PX = 8;
const SCROLL_EDGE_PX = 20;

export function createTimelineDrag(ctx, env) {
  const { store, player, actions } = ctx;
  const {
    el, scroller, content, tracksEl, snapLine, insertLine, marquee,
    getRows, getClipEls, getPps, getTool, getCentered,
    setActiveId, setPressedId, setPointerFocus,
    contentPoint, timeToX, xToTime, headerWidth, render, setPps,
  } = env;

  let drag = null;

  // Floating readout during trims and marker/keyframe drags.
  const tipEl = h('div.tl-tip', { hidden: true, 'aria-hidden': 'true' });
  const waveTipEl = h('div.clip-wave-tip', { hidden: true, 'aria-hidden': 'true' });
  el.append(tipEl, waveTipEl);
  let waveTipTimer = 0;
  const waveTip = {
    show(ev, text, autoHideMs = 0) {
      clearTimeout(waveTipTimer);
      waveTipTimer = 0;
      waveTipEl.hidden = false;
      waveTipEl.textContent = text;
      const r = el.getBoundingClientRect();
      waveTipEl.style.transform = `translate(${(ev?.clientX ?? r.left) - r.left + 12}px, ${(ev?.clientY ?? r.top) - r.top - 28}px)`;
      if (autoHideMs > 0) {
        waveTipTimer = setTimeout(() => {
          waveTipEl.hidden = true;
          waveTipTimer = 0;
        }, autoHideMs);
      }
    },
    hide() {
      clearTimeout(waveTipTimer);
      waveTipTimer = 0;
      waveTipEl.hidden = true;
    },
  };
  const tip = {
    show(ev, text) {
      tipEl.hidden = false;
      tipEl.textContent = text;
      const r = el.getBoundingClientRect();
      tipEl.style.transform = `translate(${ev.clientX - r.left + 12}px, ${ev.clientY - r.top - 30}px)`;
    },
    hide() {
      tipEl.hidden = true;
    },
  };

  function rowAt(y) {
    return getRows().find((r) => y >= r.y && y < r.y + r.h) || null;
  }

  /** Where a dragged clip of kind would land at content y: an existing row or a new track index. */
  function dropTarget(kind, y) {
    const rows = getRows();
    const row = rowAt(y);
    if (row && row.track.kind === kind && !row.track.locked) return { trackId: row.track.id, row };
    if (row && row.track.kind === kind && row.track.locked) return null;
    // Above the first row or in the top gap: new track at the top of its group.
    if (!rows.length) return null;
    if (y < rows[0].y) {
      if (kind === 'audio') return null;
      return { newTrackAt: 0, y: rows[0].y - 6 };
    }
    const last = rows[rows.length - 1];
    if (y >= last.y + last.h) {
      if (kind !== 'audio') return null;
      return { newTrackAt: store.project.tracks.length, y: last.y + last.h + 2 };
    }
    // Between rows: visual overlays may be placed between any visual tracks above the base track.
    const mainIdx = store.project.tracks.findIndex((t) => t.main);
    for (let i = 0; i < rows.length - 1; i++) {
      const a = rows[i];
      const b = rows[i + 1];
      if (y >= a.y + a.h && y < b.y) {
        const ok = kind === 'audio'
          ? (a.track.kind === 'audio' || b.track.kind === 'audio')
          : (a.track.kind !== 'audio' && b.track.kind !== 'audio' && (mainIdx < 0 || b.index <= mainIdx));
        if (ok) return { newTrackAt: b.index, y: b.y - 3 };
      }
    }
    return null;
  }

  function snapThreshold() {
    return ((pref('snapPx') || SNAP_PX) / getPps()) * US;
  }

  function showSnap(t) {
    if (t === null || t === undefined) {
      snapLine.hidden = true;
      return;
    }
    snapLine.hidden = false;
    snapLine.style.transform = `translateX(${timeToX(t)}px)`;
  }

  // Edge auto-scroll while dragging or scrubbing (progressive speed near/past edges).
  let scrollRaf = 0;
  let scrollLastTs = 0;
  let scrollVX = 0;
  let scrollVY = 0;
  let scrollStep = null;

  function isAutoScrolling() {
    const maxX = scroller.scrollWidth - scroller.clientWidth;
    const xCan = scrollVX < 0 ? scroller.scrollLeft > 0 : scrollVX > 0 ? (maxX <= 0 || scroller.scrollLeft < maxX) : false;
    const maxY = scroller.scrollHeight - scroller.clientHeight;
    const yCan = scrollVY < 0 ? scroller.scrollTop > 0 : scrollVY > 0 ? (maxY <= 0 || scroller.scrollTop < maxY) : false;
    return xCan || yCan;
  }

  function autoScrollTick(now) {
    if (!scrollVX && !scrollVY) {
      scrollRaf = 0;
      return;
    }
    const dt = scrollLastTs ? Math.min(48, Math.max(4, now - scrollLastTs)) : 16.667;
    scrollLastTs = now;
    const scale = dt / 16.667;
    const prevX = scroller.scrollLeft;
    const prevY = scroller.scrollTop;
    if (scrollVX) scroller.scrollLeft += scrollVX * scale;
    if (scrollVY) scroller.scrollTop += scrollVY * scale;
    if (scroller.scrollLeft !== prevX || scroller.scrollTop !== prevY) scrollStep?.();
    scrollRaf = requestAnimationFrame(autoScrollTick);
  }

  function autoScroll(ev, onStep = null, { vertical = true } = {}) {
    const r = scroller.getBoundingClientRect();
    const left = r.left + headerWidth();
    const right = r.left + scroller.clientWidth;
    if (ev.clientX < left + SCROLL_EDGE_PX) {
      const d = Math.max(0, left + SCROLL_EDGE_PX - ev.clientX);
      scrollVX = -Math.min(32, 4 + d * 0.4);
    } else if (ev.clientX > right - SCROLL_EDGE_PX) {
      const d = Math.max(0, ev.clientX - (right - SCROLL_EDGE_PX));
      scrollVX = Math.min(32, 4 + d * 0.4);
    } else {
      scrollVX = 0;
    }
    if (vertical && scroller.scrollHeight > scroller.clientHeight && scroller.clientHeight > 0) {
      const rulerH = scroller.querySelector('.tl-ruler')?.offsetHeight || 0;
      const top = r.top + rulerH;
      const bottom = r.top + scroller.clientHeight;
      if (ev.clientY < top + SCROLL_EDGE_PX) {
        const d = Math.max(0, top + SCROLL_EDGE_PX - ev.clientY);
        scrollVY = -Math.min(24, 4 + d * 0.35);
      } else if (ev.clientY > bottom - SCROLL_EDGE_PX) {
        const d = Math.max(0, ev.clientY - (bottom - SCROLL_EDGE_PX));
        scrollVY = Math.min(24, 4 + d * 0.35);
      } else {
        scrollVY = 0;
      }
    } else {
      scrollVY = 0;
    }
    scrollStep = onStep;
    if ((scrollVX || scrollVY) && !scrollRaf) {
      scrollLastTs = 0;
      scrollRaf = requestAnimationFrame(autoScrollTick);
    } else if (!scrollVX && !scrollVY) {
      stopAutoScroll();
    }
  }

  function stopAutoScroll() {
    if (scrollRaf) cancelAnimationFrame(scrollRaf);
    scrollRaf = 0;
    scrollLastTs = 0;
    scrollVX = 0;
    scrollVY = 0;
    scrollStep = null;
  }

  tracksEl.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'touch') {
      touchDown(e);
      return;
    }
    if (e.button !== 0 && e.button !== 2) return;
    const clipNode = e.target.closest('.tl-clip');
    const p = contentPoint(e);
    if (e.button === 2) return; // context menu handles it
    setPressedId(clipNode?.dataset.id ?? null);
    if (!clipNode) {
      // Empty area: seek and start a marquee. Focus stays where the view is.
      // (The browser focuses the lanes again on the mousedown that follows.)
      setPointerFocus(true);
      setTimeout(() => {
        setPointerFocus(false);
      });
      tracksEl.focus?.({ preventScroll: true });
      startMarquee(e, p);
      return;
    }
    const id = clipNode.dataset.id;
    const found = T.findClip(store.project, id);
    if (!found) return;
    setActiveId(id);
    const tool = getTool();
    if (tool === 'split') {
      const t = snapToFrame(xToTime(p.x), store.fps);
      store.update('Split', (proj) => Boolean(T.splitClip(proj, id, t)));
      return;
    }
    const waveVol = e.target.closest('.clip-wave-vol');
    if (waveVol && !found.track.locked) {
      e.stopPropagation();
      try {
        tracksEl.setPointerCapture(e.pointerId);
      } catch {
        /* pointer may not be active in synthetic tests */
      }
      startWaveVolDrag(e, id, clipNode, waveVol);
      return;
    }
    const waveFade = e.target.closest('.clip-wave-fade-in, .clip-wave-fade-out');
    if (waveFade && !found.track.locked) {
      e.stopPropagation();
      e.preventDefault();
      try {
        tracksEl.setPointerCapture(e.pointerId);
      } catch {
        /* pointer may not be active in synthetic tests */
      }
      startWaveFadeDrag(e, id, clipNode, waveFade);
      return;
    }
    const dot = e.target.closest('.kf-dot');
    if (dot && store.selection.has(id) && !found.track.locked) {
      e.preventDefault();
      tracksEl.setPointerCapture(e.pointerId);
      startKeyDrag(e, id, Number(dot.dataset.t), p);
      return;
    }
    if (tool === 'forwardTrack' || tool === 'forwardAll') {
      store.select(T.expandGroups(store.project, T.clipsFrom(store.project, id, { allTracks: tool === 'forwardAll' })));
      if (found.track.locked) return;
      e.preventDefault();
      tracksEl.setPointerCapture(e.pointerId);
      startMove(e, id, p);
      return;
    }
    const edge = e.target.closest('.clip-trim')?.dataset.edge;
    const additive = e.shiftKey || e.metaKey || e.ctrlKey;
    // Grouped clips are picked together; Alt picks a single member.
    const members = e.altKey ? [id] : T.groupMembers(store.project, id);
    let isolateOnClick = false;
    if (additive) {
      const on = !store.selection.has(id);
      const next = new Set(store.selection);
      for (const m of members) on ? next.add(m) : next.delete(m);
      store.select([...next]);
      if (!on) return;
    } else if (!store.selection.has(id)) {
      store.select(members);
    } else if (e.altKey && found.clip.group && store.selection.size > 1) {
      if (found.track.locked) store.select([id]);
      else isolateOnClick = true;
    }
    if (found.track.locked) return;
    e.preventDefault();
    clipNode.focus({ preventScroll: true });
    tracksEl.setPointerCapture(e.pointerId);
    if (edge) startTrim(e, id, edge, p);
    else startMove(e, id, p, { isolateOnClick });
  });

  tracksEl.addEventListener('dblclick', (e) => {
    const volLine = e.target.closest?.('.clip-wave-vol');
    if (!volLine) return;
    const clipNode = volLine.closest('.tl-clip');
    const id = clipNode?.dataset.id;
    const found = id && T.findClip(store.project, id);
    if (!found || found.track.locked) return;
    e.stopPropagation();
    e.stopImmediatePropagation();
    if ((found.clip.volume ?? 1) !== 1) {
      store.update('Reset volume', (proj) => {
        const f = T.findClip(proj, id);
        if (!f || f.track.locked) return false;
        f.clip.volume = 1;
      }, { structural: false });
    }
    waveTip.show(e, formatVolumeTip(1), 900);
  });

  /** Drag the volume rubber-band line vertically (0..200%, snaps near unity gain). */
  function startWaveVolDrag(e, id, clipNode, volLine) {
    const { clip } = T.findClip(store.project, id);
    const waveUi = volLine.closest('.clip-wave-ui');
    const stripH = Math.max(1, waveUi?.getBoundingClientRect().height || parseFloat(waveUi?.style.height) || 24);
    const origVol = clamp(clip.volume ?? 1, 0, 2);
    const origTop = volLine.style.top;
    const origDatasetVol = volLine.dataset.volume;
    const y0 = e.clientY;
    let moved = false;
    let next = origVol;
    drag = { type: 'wave-vol', waveClipId: id, ids: new Set([id]), cls: '', active: false };
    clipNode.classList.add('wave-dragging');
    if (waveUi) waveUi.dataset.dragging = 'vol';
    waveTip.show(e, formatVolumeTip(origVol));
    const move = (ev) => {
      if (ev.pointerId !== e.pointerId) return;
      const dy = ev.clientY - y0;
      if (!moved && Math.abs(dy) < 2) return;
      moved = true;
      drag.active = true;
      next = snapVolume(origVol - (dy / stripH) * 2);
      volLine.style.top = `${(1 - next / 2) * 100}%`;
      volLine.dataset.volume = String(next);
      waveTip.show(ev, formatVolumeTip(next));
    };
    const up = (ev) => {
      if (ev.pointerId !== e.pointerId) return;
      tracksEl.removeEventListener('pointermove', move);
      tracksEl.removeEventListener('pointerup', up);
      tracksEl.removeEventListener('pointercancel', up);
      clipNode.classList.remove('wave-dragging');
      if (waveUi) delete waveUi.dataset.dragging;
      waveTip.hide();
      drag = null;
      if (ev.type === 'pointercancel' || !moved || next === origVol) {
        volLine.style.top = origTop;
        volLine.dataset.volume = origDatasetVol ?? String(origVol);
        return;
      }
      store.update('Volume', (proj) => {
        const f = T.findClip(proj, id);
        if (!f || f.track.locked) return false;
        f.clip.volume = next;
      }, { structural: false });
    };
    tracksEl.addEventListener('pointermove', move);
    tracksEl.addEventListener('pointerup', up);
    tracksEl.addEventListener('pointercancel', up);
  }

  /** Drag a fade-in or fade-out corner handle horizontally (clamped to clip duration). */
  function startWaveFadeDrag(e, id, clipNode, fadeHandle) {
    const { clip } = T.findClip(store.project, id);
    const waveUi = fadeHandle.closest('.clip-wave-ui');
    const side = fadeHandle.classList.contains('clip-wave-fade-in') ? 'in' : 'out';
    const prop = side === 'in' ? 'fadeIn' : 'fadeOut';
    const otherProp = side === 'in' ? 'fadeOut' : 'fadeIn';
    const origFade = Math.max(0, clip[prop] || 0);
    const maxFade = Math.max(0, clip.duration - (clip[otherProp] || 0));
    const origPos = side === 'in' ? fadeHandle.style.left : fadeHandle.style.right;
    const origHasFade = fadeHandle.dataset.hasFade;
    const x0 = e.clientX;
    let moved = false;
    let next = origFade;
    drag = { type: 'wave-fade', waveClipId: id, ids: new Set([id]), cls: '', active: false };
    clipNode.classList.add('wave-dragging');
    if (waveUi) waveUi.dataset.dragging = side === 'in' ? 'fade-in' : 'fade-out';
    waveTip.show(e, formatFadeTip(side, origFade));
    const move = (ev) => {
      if (ev.pointerId !== e.pointerId) return;
      const dx = ev.clientX - x0;
      if (!moved && Math.abs(dx) < 2) return;
      moved = true;
      drag.active = true;
      const pps = getPps();
      const signedDx = side === 'in' ? dx : -dx;
      let raw = origFade + (signedDx / pps) * US;
      if (raw <= (4 / pps) * US) raw = 0;
      next = Math.round(clamp(raw, 0, maxFade));
      const px = clamp((next / US) * pps, 0, Math.max(0, (clip.duration / US) * pps));
      if (side === 'in') fadeHandle.style.left = `${px}px`;
      else fadeHandle.style.right = `${px}px`;
      fadeHandle.dataset.hasFade = String(next > 0);
      waveTip.show(ev, formatFadeTip(side, next));
    };
    const up = (ev) => {
      if (ev.pointerId !== e.pointerId) return;
      tracksEl.removeEventListener('pointermove', move);
      tracksEl.removeEventListener('pointerup', up);
      tracksEl.removeEventListener('pointercancel', up);
      clipNode.classList.remove('wave-dragging');
      if (waveUi) delete waveUi.dataset.dragging;
      waveTip.hide();
      drag = null;
      if (ev.type === 'pointercancel' || !moved || next === origFade) {
        if (side === 'in') fadeHandle.style.left = origPos;
        else fadeHandle.style.right = origPos;
        fadeHandle.dataset.hasFade = origHasFade ?? String(origFade > 0);
        return;
      }
      store.update(side === 'in' ? 'Fade in' : 'Fade out', (proj) => {
        const f = T.findClip(proj, id);
        if (!f || f.track.locked) return false;
        f.clip[prop] = next;
      }, { structural: false });
    };
    tracksEl.addEventListener('pointermove', move);
    tracksEl.addEventListener('pointerup', up);
    tracksEl.addEventListener('pointercancel', up);
  }

  /** Drag a keyframe (every property keyed at that time) along its clip. */
  function startKeyDrag(e, id, from, p0) {
    const { clip } = T.findClip(store.project, id);
    const dot = e.target.closest('.kf-dot');
    let moved = false;
    let to = from;
    drag = { type: 'key' };
    const move = (ev) => {
      const pps = getPps();
      const p = contentPoint(ev);
      if (!moved && Math.abs(p.x - p0.x) < 3) return;
      moved = true;
      player.pause();
      const snapped = snapToFrame(clip.start + from + ((p.x - p0.x) / pps) * US, store.fps);
      to = Math.round(clamp(snapped - clip.start, 0, clip.duration));
      if (dot) dot.style.left = `${(to / US) * pps}px`;
      tip.show(ev, `Keyframe ${timecode(clip.start + to, store.fps)}`);
    };
    const up = () => {
      tracksEl.removeEventListener('pointermove', move);
      tracksEl.removeEventListener('pointerup', up);
      tracksEl.removeEventListener('pointercancel', up);
      tip.hide();
      drag = null;
      if (!moved) {
        // A click on a keyframe moves the playhead to it.
        store.seek(clip.start + from);
        return;
      }
      if (to !== from) actions.moveKeyframe(id, from, to);
      else render();
    };
    tracksEl.addEventListener('pointermove', move);
    tracksEl.addEventListener('pointerup', up);
    tracksEl.addEventListener('pointercancel', up);
  }

  function startMarquee(e, p0) {
    const startT = xToTime(p0.x);
    let moved = false;
    const additive = e.shiftKey || e.metaKey || e.ctrlKey;
    const base = additive ? new Set(store.selection) : new Set();
    let selectRaf = 0;
    let pendingRect = null;
    let lastSelectedKey = null;
    tracksEl.setPointerCapture(e.pointerId);
    const applySelection = (rect) => {
      if (!rect) return;
      const { x0, x1, y0, y1 } = rect;
      const ta = xToTime(x0);
      const tbb = xToTime(x1);
      const ids = new Set(base);
      for (const row of getRows()) {
        if (row.y + row.h < y0 || row.y > y1) continue;
        for (const c of row.track.clips) if (T.clipEnd(c) > ta && c.start < tbb) ids.add(c.id);
      }
      const next = T.expandGroups(store.project, [...ids]);
      const key = next.join('\0');
      if (key === lastSelectedKey) return;
      lastSelectedKey = key;
      store.select(next);
    };
    const updateAt = (ev) => {
      const p = contentPoint(ev);
      if (!moved && Math.hypot(p.x - p0.x, p.y - p0.y) < 4) return;
      moved = true;
      drag.active = true;
      drag.last = ev;
      const x0 = Math.min(p0.x, p.x);
      const x1 = Math.max(p0.x, p.x);
      const y0 = Math.min(p0.y, p.y);
      const y1 = Math.max(p0.y, p.y);
      Object.assign(marquee.style, { left: `${x0}px`, top: `${y0}px`, width: `${x1 - x0}px`, height: `${y1 - y0}px` });
      marquee.hidden = false;
      pendingRect = { x0, x1, y0, y1 };
      if (!selectRaf) {
        selectRaf = requestAnimationFrame(() => {
          selectRaf = 0;
          const rect = pendingRect;
          pendingRect = null;
          applySelection(rect);
        });
      }
    };
    drag = { type: 'marquee', ids: new Set(), cls: '', active: false, move: (ev) => updateAt(ev), last: null };
    const move = (ev) => {
      drag.last = ev;
      updateAt(ev);
      if (moved) autoScroll(ev, () => updateAt(drag.last));
    };
    const up = (ev) => {
      marquee.hidden = true;
      tracksEl.removeEventListener('pointermove', move);
      tracksEl.removeEventListener('pointerup', up);
      tracksEl.removeEventListener('pointercancel', up);
      stopAutoScroll();
      drag = null;
      if (selectRaf) {
        cancelAnimationFrame(selectRaf);
        selectRaf = 0;
      }
      if (moved) {
        if (ev?.type !== 'pointercancel' && pendingRect) applySelection(pendingRect);
        pendingRect = null;
        return;
      }
      pendingRect = null;
      if (!additive) store.clearSelection();
      let t = startT;
      if (store.toggles.snap !== ev?.altKey) {
        const s = T.snap(t, T.snapPoints(store.project, {}), snapThreshold());
        if (s.snapped) t = s.time;
      }
      store.seek(snapToFrame(t, store.fps));
    };
    tracksEl.addEventListener('pointermove', move);
    tracksEl.addEventListener('pointerup', up);
    tracksEl.addEventListener('pointercancel', up);
  }

  function startMove(e, id, p0, { withGroup = false, isolateOnClick = false } = {}) {
    const { clip, track } = T.findClip(store.project, id);
    const kind = track.kind;
    // A finger picks one clip (the phone's clip tools are for one), but a group still moves as one.
    const group = withGroup ? new Set(T.groupMembers(store.project, id)) : null;
    // Where each moving clip starts, found in one pass (selections can hold thousands of clips).
    const starts = new Map();
    let allSameTrack = true;
    for (const t of store.project.tracks) {
      if (t.locked) continue;
      for (const c of t.clips) {
        if (store.selection.has(c.id) || c.id === id || group?.has(c.id)) {
          starts.set(c.id, c.start);
          if (t !== track) allSameTrack = false;
        }
      }
    }
    const moving = [...starts.keys()];
    const copying = Boolean(e.altKey);
    const exclude = new Set(moving);
    drag = { type: 'move', ids: exclude, cls: '', copying, active: false, move: (ev) => move(ev), last: null };
    const points = T.snapPoints(store.project, { exclude: copying ? new Set() : exclude, playhead: store.time });
    let nodes = [];
    let ghosts = [];
    const origStart = clip.start;
    const startRow = getRows().find((r) => r.track === track);
    let minStart = origStart;
    for (const st of starts.values()) minStart = Math.min(minStart, st);
    let moved = false;
    let dt = 0;
    let target = { start: origStart, trackId: track.id };
    const move = (ev) => {
      const pps = getPps();
      drag.last = ev;
      const p = contentPoint(ev);
      if (!moved && Math.abs(p.x - p0.x) < 3 && Math.abs(p.y - p0.y) < 3) return;
      autoScroll(ev); // reads layout, so before the writes below
      if (!moved) {
        moved = true;
        drag.active = true;
        // Builds the off-screen moving clips too (drag.ids keeps them), then holds them all.
        render();
        const clipEls = getClipEls();
        nodes = moving.map((mid) => clipEls.get(mid)?.node).filter(Boolean);
        player.pause();
        if (copying) {
          drag.cls = '';
          tracksEl.classList.add('tl-copying');
          ghosts = nodes.map((n) => {
            const ghost = n.cloneNode(true);
            ghost.removeAttribute('data-id');
            ghost.setAttribute('aria-hidden', 'true');
            ghost.classList.remove('selected', 'dragging');
            ghost.classList.add('copying', 'copy-ghost', 'dragging');
            n.parentElement?.append(ghost);
            return { ghost, id: n.dataset.id };
          });
        } else {
          drag.cls = 'dragging';
          nodes.forEach((n) => n.classList.add('dragging'));
        }
      }
      let start = origStart + ((p.x - p0.x) / pps) * US;
      start = Math.max(origStart - minStart, start); // keep the group at or after 0
      let snapAt = null;
      const shouldSnap = copying ? store.toggles.snap : store.toggles.snap !== ev.altKey;
      if (shouldSnap && !isAutoScrolling()) {
        const s = T.snapRange(start, clip.duration, points, snapThreshold());
        if (s.snapped) {
          start = s.start;
          snapAt = s.at;
        }
      }
      start = Math.max(0, Math.round(start));
      showSnap(snapAt);
      dt = start - origStart;
      let dy = 0;
      insertLine.hidden = true;
      const canDropTrack = moving.length === 1 || (!copying && allSameTrack && !track.main);
      const rawDrop = canDropTrack ? dropTarget(kind, p.y) : null;
      const dropT = (moving.length > 1 && rawDrop?.row?.track?.main) ? null : rawDrop;
      // Avoid accidental tiny horizontal shift when dragging a multi-clip stack straight up/down onto another track.
      if (moving.length > 1 && dropT && (dropT.newTrackAt !== undefined || dropT.row?.track !== track) && Math.abs(p.x - p0.x) < 12) {
        start = origStart;
        dt = 0;
        showSnap(null);
      }
      if (dropT?.row) {
        dy = dropT.row.y - startRow.y;
        target = { start, trackId: dropT.row.track.id };
        if (dropT.row.track.main && store.toggles.ripple) {
          // Show where the clip will be inserted.
          const idx = T.mainInsertIndex(store.project, start, copying ? null : id);
          const others = copying ? dropT.row.track.clips : dropT.row.track.clips.filter((c) => c.id !== id);
          const at = idx < others.length ? others[idx].start : others.length ? T.clipEnd(others[others.length - 1]) : 0;
          insertLine.hidden = false;
          Object.assign(insertLine.style, { transform: `translateX(${timeToX(at)}px)`, top: `${dropT.row.y - 2}px`, height: `${dropT.row.h + 4}px`, width: '' });
        }
      } else if (dropT && dropT.newTrackAt !== undefined) {
        dy = dropT.y - startRow.y - startRow.h / 2;
        target = { start, newTrackAt: dropT.newTrackAt };
        insertLine.hidden = false;
        Object.assign(insertLine.style, { transform: `translateX(${timeToX(start)}px)`, top: `${dropT.y}px`, height: '3px', width: `${(clip.duration / US) * pps}px` });
      } else {
        target = { start, trackId: track.id };
      }
      const moveAllY = allSameTrack && Boolean(dropT);
      if (copying) {
        for (const g of ghosts) {
          const st = starts.get(g.id);
          if (st === undefined) continue;
          g.ghost.style.transform = `translate(${timeToX(st + dt)}px, ${g.id === id ? dy : 0}px)`;
        }
      } else {
        for (const n of nodes) {
          const st = starts.get(n.dataset.id);
          if (st === undefined) continue;
          n.style.transform = `translate(${timeToX(st + dt)}px, ${(moveAllY || n.dataset.id === id) ? dy : 0}px)`;
        }
      }
    };
    const up = (ev) => {
      tracksEl.removeEventListener('pointermove', move);
      tracksEl.removeEventListener('pointerup', up);
      tracksEl.removeEventListener('pointercancel', up);
      showSnap(null);
      insertLine.hidden = true;
      drag = null;
      stopAutoScroll();
      tracksEl.classList.remove('tl-copying');
      ghosts.forEach((g) => g.ghost.remove());
      nodes.forEach((n) => n.classList.remove('dragging'));
      if (!moved) {
        if (isolateOnClick && ev?.type !== 'pointercancel') store.select([id]);
        return;
      }
      if (copying) {
        let createdIds = [];
        const label = moving.length > 1 ? 'Duplicate clips' : 'Duplicate clip';
        const ok = store.update(label, (proj) => {
          if (moving.length === 1) {
            const found = T.findClip(proj, id);
            if (!found || found.track.locked) return false;
            const copy = structuredClone(found.clip);
            copy.id = uid('c');
            copy.start = Math.max(0, Math.round(target.start));
            delete copy.group;
            let added;
            if (target.newTrackAt !== undefined) {
              const dest = T.addTrack(proj, found.track.kind, target.newTrackAt);
              added = T.addClip(proj, copy, { ...store.opts, ripple: false, main: false, trackId: dest.id });
            } else {
              const dest = target.trackId ? T.findTrack(proj, target.trackId) : found.track;
              if (dest && dest.main) {
                added = T.addClip(proj, copy, { ...store.opts, main: true });
              } else {
                const trackId = dest && !dest.locked && T.trackAccepts(dest, copy) ? dest.id : found.track.id;
                added = T.addClip(proj, copy, { ...store.opts, ripple: false, main: false, trackId });
              }
            }
            if (added?.clip) createdIds = [added.clip.id];
            return createdIds.length > 0;
          }
          const clips = [];
          for (const tr of proj.tracks) {
            if (tr.locked) continue;
            for (const c of tr.clips) {
              if (starts.has(c.id)) clips.push({ ...structuredClone(c), _main: Boolean(tr.main), _track: tr.id });
            }
          }
          if (!clips.length) return false;
          const created = T.pasteClips(proj, clips, Math.max(0, Math.round(minStart + dt)), { ...store.opts, keepTracks: true });
          createdIds = created.filter(Boolean).map((c) => c.id);
          return createdIds.length > 0;
        });
        if (ok && createdIds.length) store.select(createdIds);
        else if (!ok) render(true);
        return;
      }
      const ok = store.update(moving.length > 1 ? 'Move clips' : 'Move clip', (proj) => T.moveClip(proj, id, target, { ...store.opts, with: moving }));
      if (!ok) render(true);
    };
    tracksEl.addEventListener('pointermove', move);
    tracksEl.addEventListener('pointerup', up);
    tracksEl.addEventListener('pointercancel', up);
  }

  function startTrim(e, id, edge, p0) {
    const { clip } = T.findClip(store.project, id);
    const bounds = T.trimBounds(store.project, id, edge, store.opts);
    const points = T.snapPoints(store.project, { exclude: new Set([id]), playhead: store.time });
    const node = getClipEls().get(id).node;
    const origEdge = edge === 'start' ? clip.start : T.clipEnd(clip);
    let at = origEdge;
    let moved = false;
    drag = { type: 'trim', ids: new Set([id]), cls: '', active: false, move: (ev) => move(ev), last: null };
    const move = (ev) => {
      const pps = getPps();
      drag.last = ev;
      const p = contentPoint(ev);
      if (!moved && Math.abs(p.x - p0.x) < 2) return;
      autoScroll(ev, null, { vertical: false }); // reads layout, so before the writes below
      if (!moved) {
        moved = true;
        drag.active = true;
        drag.cls = 'trimming';
        player.pause();
        node.classList.add('trimming');
      }
      let t = origEdge + ((p.x - p0.x) / pps) * US;
      let snapAt = null;
      if (store.toggles.snap !== ev.altKey && !isAutoScrolling()) {
        const s = T.snap(t, points, snapThreshold());
        if (s.snapped) {
          t = s.time;
          snapAt = s.time;
        }
      }
      at = Math.round(clamp(t, bounds.lo, bounds.hi));
      if (snapAt !== null && at !== snapAt) snapAt = null;
      showSnap(snapAt);
      const start = edge === 'start' ? at : clip.start;
      const end = edge === 'end' ? at : T.clipEnd(clip);
      const visualStart = Math.max(0, start);
      const previewAt = Math.max(0, at);
      node.style.transform = `translateX(${timeToX(visualStart)}px)`;
      node.style.width = `${Math.max(2, ((end - start) / US) * pps)}px`;
      // Preview the frame at the new edge.
      player.setPreview(edge === 'start' ? previewAt : Math.max(visualStart, previewAt - Math.round(US / store.fps)));
      tip.show(ev, `${edge === 'start' ? 'Start' : 'End'} ${timecode(previewAt, store.fps)}  Duration ${timecode(end - start, store.fps)}`);
    };
    const up = () => {
      tracksEl.removeEventListener('pointermove', move);
      tracksEl.removeEventListener('pointerup', up);
      tracksEl.removeEventListener('pointercancel', up);
      node.classList.remove('trimming');
      showSnap(null);
      tip.hide();
      drag = null;
      stopAutoScroll();
      player.setPreview(null);
      if (!moved || at === origEdge) {
        render();
        return;
      }
      store.update('Trim', (proj) => T.trimClip(proj, id, edge, at, store.opts));
    };
    tracksEl.addEventListener('pointermove', move);
    tracksEl.addEventListener('pointerup', up);
    tracksEl.addEventListener('pointercancel', up);
  }

  /**
   * The transition chip sits on the trim grips of the clips either side of
   * its cut. A click is the chip's; a drag trims the edge on the side it
   * started (the right clip's start, or the left clip's end), as the grip would.
   */
  function chipDown(e, aId) {
    if (e.button !== 0 || getTool() === 'split' || drag || touch.isTouchDrag()) return;
    const a = T.findClip(store.project, aId);
    const b = a && T.nextAdjacent(store.project, aId);
    if (!b) return;
    const p0 = contentPoint(e);
    const left = p0.x < timeToX(T.clipEnd(a.clip));
    const id = left ? aId : b.id;
    const f = T.findClip(store.project, id);
    // On touch only the selected clip's grips trim (see touchDown).
    if (f.track.locked || (e.pointerType === 'touch' && !store.selection.has(id))) return;
    const chip = e.currentTarget;
    try {
      chip.setPointerCapture(e.pointerId);
    } catch {
      /* the pointer already ended */
    }
    const off = () => {
      chip.removeEventListener('pointermove', move);
      chip.removeEventListener('pointerup', off);
      chip.removeEventListener('pointercancel', off);
    };
    const move = (ev) => {
      if (ev.pointerId !== e.pointerId || Math.abs(contentPoint(ev).x - p0.x) < 3) return;
      off();
      if (!store.selection.has(id)) store.select(e.altKey ? [id] : T.groupMembers(store.project, id));
      setActiveId(id);
      if (e.pointerType === 'touch') touch.holdTouch(e.pointerId);
      else tracksEl.setPointerCapture(e.pointerId);
      startTrim(e, id, left ? 'end' : 'start', p0);
      drag.move(ev);
    };
    chip.addEventListener('pointermove', move);
    chip.addEventListener('pointerup', off);
    chip.addEventListener('pointercancel', off);
  }

  const touch = createTimelineTouch({
    content, scroller, tracksEl, store,
    getPps, setPps, getTool, getCentered, setActiveId,
    contentPoint, xToTime, headerWidth, startTrim, startMove,
  });
  const touchDown = touch.touchDown;

  return {
    tip,
    getDrag: () => drag,
    rowAt,
    dropTarget,
    snapThreshold,
    showSnap,
    chipDown,
    autoScroll,
    stopAutoScroll,
    isAutoScrolling,
    dispose() {
      waveTip.hide();
      stopAutoScroll();
      touch.dispose();
    },
  };
}
