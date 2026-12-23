/**
 * Timeline ruler scrubbing and markers, hover preview, zoom/scroll listeners,
 * tracks context menu, roving keyboard navigation, and payload/file drops.
 */
import { announce } from '../../lib/dom.js';
import { US, timecode, snapToFrame, frameIndex } from '../../lib/time.js';
import * as T from '../../model/timeline.js';
import { isBodyEffect } from '../../model/body-effects.js';
import { canHaveEffects } from '../../model/clip-effects.js';
import { showMenu } from '../menu.js';
import { toast } from '../dialog.js';
import { openKeyMenu, openClipMenu } from './timeline-menus.js';

export function bindTimelineInput(ctx, env) {
  const { store, player, actions } = ctx;
  const {
    ruler, playhead, content, scroller, tracksEl, previewLine, insertLine, clipEls,
    dragCtrl, getRows, getPps, setPps, getCentered, getPressedId, getPointerFocus, setActiveId,
    contentPoint, timeToX, xToTime, headerWidth, drawRulerNow, setMarkerPreview, render, queueRender, notifyView, scrollSeek, revealPlayhead,
  } = env;
  const { tip, rowAt, dropTarget, snapThreshold, showSnap, autoScroll, stopAutoScroll, isAutoScrolling, getDrag } = dragCtrl;

  // Ruler and playhead scrubbing.
  function scrub(e) {
    e.preventDefault();
    player.beginScrub?.();
    if (!player.beginScrub) player.pause();
    const target = e.currentTarget;
    target.setPointerCapture(e.pointerId);
    // Gathered once for the drag (on first use), not on every move: they do not change while scrubbing.
    let pts = null;
    let lastEv = e;
    const at = (ev) => {
      const r = content.getBoundingClientRect();
      let t = xToTime(ev.clientX - r.left);
      let snapAt = null;
      // Alt flips snapping, as when dragging clips, trims and markers; pause snapping while edge-scrolling.
      if (store.toggles.snap !== ev.altKey && !isAutoScrolling()) {
        pts ||= T.snapPoints(store.project, {});
        const s = T.snap(t, pts, snapThreshold());
        if (s.snapped) {
          t = s.time;
          snapAt = s.time;
        }
      }
      showSnap(snapAt);
      store.seek(snapToFrame(t, store.fps));
    };
    at(e);
    const move = (ev) => {
      lastEv = ev;
      if (!getCentered()) autoScroll(ev, () => at(lastEv), { vertical: false });
      at(ev);
    };
    const up = () => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', up);
      target.removeEventListener('pointercancel', up);
      stopAutoScroll();
      showSnap(null);
      player.endScrub?.();
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', up);
    target.addEventListener('pointercancel', up);
  }

  /** Marker under a ruler x (client coordinates), within a few pixels. */
  function markerAt(clientX) {
    const r = content.getBoundingClientRect();
    const x = clientX - r.left;
    let best = null;
    let bestD = 6;
    for (const m of store.project.markers) {
      const d = Math.abs(timeToX(m.time) - x);
      if (d <= bestD) {
        best = m;
        bestD = d;
      }
    }
    return best;
  }

  // Markers can be dragged along the ruler; a click on one jumps to it.
  ruler.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const m = markerAt(e.clientX);
    if (!m) {
      scrub(e);
      return;
    }
    e.preventDefault();
    player.beginScrub?.();
    if (!player.beginScrub) player.pause();
    ruler.setPointerCapture(e.pointerId);
    const x0 = e.clientX - content.getBoundingClientRect().left;
    const t0 = m.time;
    const points = T.snapPoints(store.project, { playhead: store.time }).filter((p) => p !== t0);
    let moved = false;
    let to = t0;
    let lastEv = e;
    const updateAt = (ev) => {
      const x = ev.clientX - content.getBoundingClientRect().left;
      if (!moved && Math.abs(x - x0) < 3) return;
      moved = true;
      let t = Math.max(0, t0 + ((x - x0) / getPps()) * US);
      let snapAt = null;
      if (store.toggles.snap !== ev.altKey && !isAutoScrolling()) {
        const sn = T.snap(t, points, snapThreshold());
        if (sn.snapped) {
          t = sn.time;
          snapAt = sn.time;
        }
      }
      to = snapToFrame(t, store.fps);
      showSnap(snapAt);
      setMarkerPreview?.({ id: m.id, time: to });
      drawRulerNow();
      tip.show(ev, `Marker ${timecode(to, store.fps)}`);
    };
    const move = (ev) => {
      lastEv = ev;
      updateAt(ev);
      if (moved && !getCentered()) autoScroll(ev, () => updateAt(lastEv), { vertical: false });
    };
    const up = (ev) => {
      ruler.removeEventListener('pointermove', move);
      ruler.removeEventListener('pointerup', up);
      ruler.removeEventListener('pointercancel', up);
      stopAutoScroll();
      showSnap(null);
      tip.hide();
      setMarkerPreview?.(null);
      if (!moved) {
        store.seek(t0);
        player.endScrub?.();
        return;
      }
      if (ev?.type !== 'pointercancel' && to !== t0) actions.moveMarker(m.id, to);
      else drawRulerNow();
      player.endScrub?.();
    };
    ruler.addEventListener('pointermove', move);
    ruler.addEventListener('pointerup', up);
    ruler.addEventListener('pointercancel', up);
  });
  ruler.addEventListener('pointermove', (e) => {
    const m = e.buttons ? null : markerAt(e.clientX);
    ruler.classList.toggle('over-marker', Boolean(m));
    ruler.title = m ? (m.label ? `${m.label} (${timecode(m.time, store.fps)})` : `Marker at ${timecode(m.time, store.fps)}`) + (m.note ? `\n${m.note}` : '') : '';
  });
  ruler.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const m = markerAt(e.clientX);
    const r = content.getBoundingClientRect();
    const t = snapToFrame(xToTime(e.clientX - r.left), store.fps);
    const k = (id) => ctx.commands.keyFor(id);
    if (m) {
      showMenu({ x: e.clientX, y: e.clientY }, [
        { label: 'Edit marker...', icon: 'pencil', onSelect: () => actions.editMarker(m.id) },
        { label: 'Go to marker', icon: 'bookmark', onSelect: () => store.seek(m.time) },
        { label: 'Delete marker', icon: 'trash', danger: true, onSelect: () => actions.removeMarkerById(m.id) },
        'separator',
        { label: 'Delete all markers', danger: true, onSelect: () => actions.clearMarkers() },
      ], { label: 'Marker' });
      return;
    }
    showMenu({ x: e.clientX, y: e.clientY }, [
      { label: 'Add marker here', icon: 'bookmark', onSelect: () => actions.addMarkerAt(t) },
      { label: 'Set in point here', icon: 'markIn', onSelect: () => store.update('Set in point', (p) => void T.setRangeIn(p, t), { structural: false }) },
      { label: 'Set out point here', icon: 'markOut', onSelect: () => store.update('Set out point', (p) => void T.setRangeOut(p, t), { structural: false }) },
      store.project.range ? { label: 'Clear in and out', icon: 'range', shortcut: k('clearRange'), onSelect: () => actions.clearRange() } : null,
      'separator',
      { label: 'Previous marker', shortcut: k('prevMarker'), disabled: !T.adjacentMarker(store.project, store.time, -1), onSelect: () => actions.goToMarker(-1) },
      { label: 'Next marker', shortcut: k('nextMarker'), disabled: !T.adjacentMarker(store.project, store.time, 1), onSelect: () => actions.goToMarker(1) },
      store.project.markers.length ? { label: 'Delete all markers', danger: true, onSelect: () => actions.clearMarkers() } : null,
    ].filter(Boolean), { label: 'Ruler' });
  });
  playhead.querySelector('.tl-playhead-cap').addEventListener('pointerdown', scrub);
  const stepByFrames = (frames) => {
    if (player?.playing) player.pause();
    const target = Math.max(0, Math.min(store.duration, Math.round(((frameIndex(store.time, store.fps) + frames) * US) / store.fps)));
    store.seek(target);
    revealPlayhead?.();
  };
  const runStep = (dir, big) => {
    const id = big ? (dir < 0 ? 'framesBack' : 'framesForward') : (dir < 0 ? 'frameBack' : 'frameForward');
    if (ctx.commands?.run && ctx.commands.byId?.has(id)) {
      ctx.commands.run(id);
      return;
    }
    stepByFrames(dir * (big ? 10 : 1));
  };
  ruler.addEventListener('keydown', (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      e.stopPropagation();
      runStep(e.key === 'ArrowRight' ? 1 : -1, e.shiftKey);
    } else if (e.key === 'PageUp' || e.key === 'PageDown') {
      e.preventDefault();
      e.stopPropagation();
      stepByFrames((e.key === 'PageDown' ? 1 : -1) * Math.round(store.fps) * (e.shiftKey ? 10 : 1));
    } else if (e.key === 'Home') {
      e.preventDefault();
      e.stopPropagation();
      store.seek(0);
      revealPlayhead?.();
    } else if (e.key === 'End') {
      e.preventDefault();
      e.stopPropagation();
      store.seek(store.duration);
      revealPlayhead?.();
    }
  });
  ruler.addEventListener('dblclick', (e) => {
    const m = markerAt(e.clientX);
    if (m) actions.editMarker(m.id);
  });

  // Hover preview follows the pointer over the tracks.
  content.addEventListener('pointermove', (e) => {
    if (!store.toggles.hoverPreview || getDrag() || player.playing || e.pointerType === 'touch') return;
    const p = contentPoint(e);
    const t = xToTime(p.x);
    previewLine.hidden = false;
    previewLine.style.transform = `translateX(${timeToX(t)}px)`;
    player.setPreview(t);
  });
  content.addEventListener('pointerleave', () => {
    previewLine.hidden = true;
    if (!getDrag()) player.setPreview(null);
  });

  // Ctrl/Cmd + wheel (and trackpad pinch) zooms around the pointer.
  scroller.addEventListener('wheel', (e) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    const r = content.getBoundingClientRect();
    const x = e.clientX - r.left;
    const t = xToTime(x);
    const factor = Math.exp(-e.deltaY * 0.0025);
    setPps(getPps() * factor, { time: t, px: e.clientX - scroller.getBoundingClientRect().left - headerWidth() });
  }, { passive: false });

  scroller.addEventListener('scroll', () => {
    const drag = getDrag();
    // Scrolling under a drag (edge auto-scroll or the wheel) moves it with the view. A
    // press that hasn't started a drag yet stays put while playback scrolls the view.
    if (drag?.last && drag.active) drag.move(drag.last);
    queueRender();
    notifyView();
    if (getCentered()) scrollSeek();
  }, { passive: true });

  // Context menu on clips and empty space.
  tracksEl.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const clipNode = e.target.closest('.tl-clip');
    const dot = e.target.closest('.kf-dot');
    if (dot && clipNode) {
      openKeyMenu({ store, actions }, { x: e.clientX, y: e.clientY }, clipNode.dataset.id, Number(dot.dataset.t));
      return;
    }
    if (clipNode) {
      const id = clipNode.dataset.id;
      if (!store.selection.has(id)) store.select(T.groupMembers(store.project, id));
      openClipMenu(ctx, { x: e.clientX, y: e.clientY }, id);
    } else {
      const k = (id) => ctx.commands.keyFor(id);
      const range = store.project.range;
      showMenu({ x: e.clientX, y: e.clientY }, [
        { label: 'Paste', icon: 'paste', shortcut: k('paste'), disabled: !actions.hasClipboard(), onSelect: () => actions.paste() },
        { label: 'Select all', shortcut: k('selectAll'), onSelect: () => actions.selectAll() },
        { label: 'Select clips left of playhead', shortcut: k('selectLeft'), onSelect: () => actions.selectSide('left') },
        { label: 'Select clips right of playhead', shortcut: k('selectRight'), onSelect: () => actions.selectSide('right') },
        'separator',
        { label: 'Add marker', icon: 'bookmark', shortcut: k('marker'), onSelect: () => actions.addMarker() },
        { label: 'Set in point', icon: 'markIn', shortcut: k('markIn'), onSelect: () => actions.markIn() },
        { label: 'Set out point', icon: 'markOut', shortcut: k('markOut'), onSelect: () => actions.markOut() },
        range ? { label: 'Clear in and out', icon: 'range', shortcut: k('clearRange'), onSelect: () => actions.clearRange() } : null,
        range ? { label: 'Cut in to out and close the gap', icon: 'scissors', shortcut: k('cutRange'), onSelect: () => actions.removeRangeContent(true) } : null,
        range ? { label: 'Clear in to out, leave the gap', icon: 'trash', onSelect: () => actions.removeRangeContent(false) } : null,
        'separator',
        { label: 'Split all tracks here', icon: 'split', shortcut: k('splitAll'), onSelect: () => actions.splitAll() },
      ].filter(Boolean), { label: 'Timeline' });
    }
  });

  tracksEl.addEventListener('dblclick', (e) => {
    const id = e.target.closest('.tl-clip')?.dataset.id ?? (e.target === tracksEl ? getPressedId() : null);
    const c = id && T.findClip(store.project, id)?.clip;
    if (c?.type === 'compound') actions.openCompound(c.id);
  });

  function ensureVisible(clip) {
    const x = timeToX(clip.start);
    const vw = scroller.clientWidth - headerWidth();
    if (x < scroller.scrollLeft || x > scroller.scrollLeft + vw - 40) scroller.scrollLeft = Math.max(0, x - 60);
  }

  // Keyboard navigation inside the tracks (roving focus over clips).
  // Bare / Shift Left & Right step the playhead frame-by-frame like pro NLEs;
  // Ctrl/Cmd + Left & Right move selection between clips; Alt + Left & Right nudge.
  tracksEl.addEventListener('keydown', (e) => {
    if (!e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      e.preventDefault();
      e.stopPropagation();
      runStep(e.key === 'ArrowRight' ? 1 : -1, e.shiftKey);
      return;
    }
    const node = e.target.closest?.('.tl-clip');
    if (!node) return;
    const id = node.dataset.id;
    const f = T.findClip(store.project, id);
    if (!f) return;
    const rows = getRows();
    const rowIdx = rows.findIndex((r) => r.track === f.track);
    const fr = Math.round(US / store.fps);
    const go = (clip) => {
      if (!clip) return;
      setActiveId(clip.id);
      store.select(clip.id);
      render();
      const n = clipEls.get(clip.id)?.node;
      n?.focus();
      ensureVisible(clip);
      announce(n?.getAttribute('aria-label') || '');
    };
    if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      e.preventDefault();
      e.stopPropagation();
      const d = (e.key === 'ArrowRight' ? 1 : -1) * fr * (e.shiftKey ? 10 : 1);
      store.update('Nudge clip', (p) => T.nudgeClips(p, id, d, { ...store.opts, with: store.selectedIds }), { coalesce: `nudge:${id}` });
      return;
    }
    if ((e.ctrlKey || e.metaKey) && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
      e.preventDefault();
      e.stopPropagation();
      go(f.track.clips[f.index + (e.key === 'ArrowRight' ? 1 : -1)]);
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      e.stopPropagation();
      const r = rows[rowIdx + (e.key === 'ArrowDown' ? 1 : -1)];
      if (!r || !r.track.clips.length) return;
      const mid = f.clip.start + f.clip.duration / 2;
      go(r.track.clips.reduce((best, c) => (Math.abs(c.start + c.duration / 2 - mid) < Math.abs(best.start + best.duration / 2 - mid) ? c : best)));
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      e.stopPropagation();
      go(e.key === 'Home' ? f.track.clips[0] : f.track.clips[f.track.clips.length - 1]);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      store.seek(f.clip.start);
    } else if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
      e.preventDefault();
      const r = node.getBoundingClientRect();
      openClipMenu(ctx, { x: r.left + 12, y: r.bottom }, id);
    }
  });
  tracksEl.addEventListener('focusin', (e) => {
    const node = e.target.closest?.('.tl-clip');
    if (node) setActiveId(node.dataset.id);
  });

  // Make the timeline reachable by Tab: focusing the lanes area moves focus to a clip.
  tracksEl.tabIndex = 0;
  tracksEl.setAttribute('aria-label', 'Tracks. Use arrow keys to move between clips.');
  tracksEl.setAttribute('role', 'group');
  tracksEl.addEventListener('focus', (e) => {
    if (e.target !== tracksEl) return;
    const pointerFocus = getPointerFocus();
    // Shift+Tab from a clip lands here on the way out: leave it here, or focus could never leave.
    // (A click on empty track space still moves focus to a clip.)
    if (!pointerFocus && e.relatedTarget && tracksEl.contains(e.relatedTarget)) return;
    const sel = store.selectedIds[0];
    const first = sel || T.mainTrack(store.project)?.clips[0]?.id || T.allClips(store.project)[0]?.id;
    if (!first) return;
    setActiveId(first);
    render();
    clipEls.get(first)?.node.focus({ preventScroll: true });
    const clip = T.findClip(store.project, first)?.clip;
    if (!pointerFocus && clip) ensureVisible(clip);
  });

  // ---- Drops from the assets panel and the desktop ----------------------
  function dropPayload(raw, { start, y, clipId } = {}) {
    let d;
    try {
      d = JSON.parse(raw);
    } catch {
      return;
    }
    const kindOf = { asset: null, text: 'text', sticker: 'text', effect: 'effect', filter: 'filter', transition: 'video', adjust: 'adjust' };
    let trackId;
    const t = Math.max(0, start ?? store.time);
    if (d.kind === 'asset') {
      const asset = store.project.assets[d.assetId];
      if (!asset) return;
      const a = d.audioOnly ? { ...asset, kind: 'audio' } : asset;
      const kind = a.kind === 'audio' ? 'audio' : 'video';
      const target = y !== undefined ? dropTarget(kind, y) : null;
      if (target?.row) trackId = target.row.track.id;
      const main = Boolean(target?.row?.track.main) || (!target && kind === 'video' && T.mainTrack(store.project).clips.length === 0);
      // A fresh track at that spot, made in the same undo step as the clip on it.
      if (target?.newTrackAt !== undefined) {
        const beforeUndo = store.history.undoStack.length;
        const beforeRedo = store.history.redoStack.slice();
        const prevRev = store.revision;
        const prevSaved = store.savedRevision;
        const mark = store.beginBatch();
        store.update(`Add ${a.name}`, (p) => {
          const tr = T.addTrack(p, kind, target.newTrackAt);
          trackId = tr.id;
        }, { keepEmptyTracks: true });
        let added = null;
        try {
          added = actions.addAsset(a, { start: t, trackId: main ? undefined : trackId ?? (kind === 'video' ? null : undefined), main });
        } finally {
          if (added) {
            store.endBatch(mark, `Add ${a.name}`);
          } else {
            // Roll back the temporary empty track and undo/redo history on failure/cancel.
            const entry = store.endBatch(mark, 'Add track');
            if (entry) {
              store.undo();
              store.history.redoStack.splice(0, store.history.redoStack.length, ...beforeRedo);
              if (store.history.undoStack.length === beforeUndo) store.emit('history', { label: store.history.undoLabel });
              if (prevSaved === prevRev) store.savedRevision = store.revision;
            }
          }
        }
        return;
      }
      actions.addAsset(a, { start: t, trackId: main ? undefined : trackId ?? (kind === 'video' ? null : undefined), main });
      return;
    }
    if (d.kind === 'transition') {
      // Nearest cut to the drop point on the row.
      const row = y !== undefined ? rowAt(y) : null;
      const track = row?.track.kind === 'video' ? row.track : T.mainTrack(store.project);
      let best = null;
      let bestD = Infinity;
      for (const c of track.clips) {
        if (!T.canTransition(store.project, c)) continue;
        const dd = Math.abs(T.clipEnd(c) - t);
        if (dd < bestD) {
          best = c;
          bestD = dd;
        }
      }
      if (best) actions.applyTransition(d.id, { clipId: best.id });
      else toast('Drop a transition on a cut between two clips.', { kind: 'info' });
      return;
    }
    // An effect dropped on a visual clip joins that clip's own effects; a filter is applied to it.
    const onClip = clipId ? T.findClip(store.project, clipId) : null;
    if (onClip && !onClip.track.locked) {
      if (d.kind === 'effect' && canHaveEffects(onClip.clip)) {
        store.select(onClip.clip.id);
        actions.addClipEffect(onClip.clip.id, d.id);
        return;
      }
      if (d.kind === 'filter' && (onClip.clip.type === 'video' || onClip.clip.type === 'image')) {
        actions.addFilter(d.id, { toClip: onClip.clip });
        return;
      }
    }
    const target = y !== undefined ? dropTarget(kindOf[d.kind], y) : null;
    trackId = target?.row?.track.id;
    if (d.kind === 'text') actions.addText(d.id, { start: t, trackId });
    else if (d.kind === 'sticker') actions.addSticker(d.id, { start: t, trackId, color: d.color });
    else if (d.kind === 'effect' && isBodyEffect(d.id)) toast('Drop body effects on a video or image clip with people in it.', { kind: 'info' });
    else if (d.kind === 'effect') actions.addEffect(d.id, { start: t, trackId });
    else if (d.kind === 'filter') actions.addFilter(d.id, { start: t, trackId, asTrack: true });
    else if (d.kind === 'adjust') actions.addAdjustment({ start: t, trackId, name: d.name, adjust: d.adjust, grade: d.grade });
  }

  let dropLane = null;
  let dragSnapPts = null;
  function clearDropTarget() {
    insertLine.hidden = true;
    showSnap(null);
    dragSnapPts = null;
    if (dropLane) {
      dropLane.classList.remove('drop-target');
      dropLane = null;
    }
  }
  function highlightDropLane(trackId) {
    const next = trackId ? tracksEl.querySelector(`.tl-lane[data-track="${trackId}"]`) : null;
    if (next === dropLane) return;
    if (dropLane) dropLane.classList.remove('drop-target');
    dropLane = next;
    if (dropLane) dropLane.classList.add('drop-target');
  }

  content.addEventListener('dragover', (e) => {
    const types = [...(e.dataTransfer?.types || [])];
    if (!types.includes('application/x-video-studio') && !types.includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    const p = contentPoint(e);
    let t = xToTime(p.x);
    let snapAt = null;
    if (store.toggles.snap) {
      dragSnapPts ||= T.snapPoints(store.project, { playhead: store.time });
      const s = T.snap(t, dragSnapPts, snapThreshold());
      if (s.snapped) {
        t = s.time;
        snapAt = s.time;
      }
    }
    showSnap(snapAt);
    const rows = getRows();
    const row = rowAt(p.y);
    if (row && !row.track.locked) {
      highlightDropLane(row.track.id);
      insertLine.hidden = false;
      Object.assign(insertLine.style, { transform: `translateX(${timeToX(t)}px)`, top: `${row.y}px`, height: `${row.h}px`, width: '' });
    } else if (rows.length && p.y < rows[0].y) {
      highlightDropLane(null);
      insertLine.hidden = false;
      Object.assign(insertLine.style, { transform: `translateX(${timeToX(t)}px)`, top: `${Math.max(0, rows[0].y - 6)}px`, height: '3px', width: '64px' });
    } else if (rows.length && p.y >= rows.at(-1).y + rows.at(-1).h) {
      highlightDropLane(null);
      const last = rows.at(-1);
      insertLine.hidden = false;
      Object.assign(insertLine.style, { transform: `translateX(${timeToX(t)}px)`, top: `${last.y + last.h + 2}px`, height: '3px', width: '64px' });
    } else {
      highlightDropLane(null);
      insertLine.hidden = false;
      Object.assign(insertLine.style, { transform: `translateX(${timeToX(t)}px)`, top: '0px', height: '100%', width: '' });
    }
  });
  content.addEventListener('dragleave', (e) => {
    if (!content.contains(e.relatedTarget)) clearDropTarget();
  });
  content.addEventListener('drop', async (e) => {
    e.preventDefault();
    clearDropTarget();
    const p = contentPoint(e);
    let t = xToTime(p.x);
    if (store.toggles.snap) {
      const s = T.snap(t, T.snapPoints(store.project, { playhead: store.time }), snapThreshold());
      if (s.snapped) t = s.time;
    }
    if (e.dataTransfer.files?.length) {
      // One after another from the drop point, as one undo step.
      actions.addAssets(await actions.importFiles([...e.dataTransfer.files]), { start: t });
      return;
    }
    dropPayload(e.dataTransfer.getData('application/x-video-studio'), { start: t, y: p.y, clipId: e.target.closest?.('.tl-clip')?.dataset.id });
  });

  return { dropPayload };
}
