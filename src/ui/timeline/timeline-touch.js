/**
 * Touch input for the timeline: two-finger pinch zoom, long-press clip move,
 * immediate trim-grip drag on the selected clip, and tap to select/seek/split.
 */
import { snapToFrame } from '../../lib/time.js';
import * as T from '../../model/timeline.js';
import { createPinch, longPress } from '../../lib/gestures.js';

export function createTimelineTouch({
  content, scroller, tracksEl, store,
  getPps, setPps, getTool, getCentered, setActiveId,
  contentPoint, xToTime, headerWidth, startTrim, startMove,
}) {
  let press = null;
  let touchDrag = false;

  // One finger pans natively (touch-action on .tl-content). A long press on a
  // clip lifts it for dragging, so scrolling never moves clips by accident;
  // the trim handles of the selected clip act at once; two fingers pinch to
  // zoom. While a gesture owns the touch, touchmove is cancelled so the page
  // does not scroll under it.
  const pinch = createPinch({
    onStart: () => {
      press?.cancel();
      press = null;
    },
    onChange: (step, total, c) => {
      const pps = getPps();
      if (getCentered()) {
        setPps(pps * step);
        return;
      }
      const r = content.getBoundingClientRect();
      setPps(pps * step, { time: xToTime(c.x - r.left), px: c.x - scroller.getBoundingClientRect().left - headerWidth() });
    },
  });

  function blockTouchScroll(e) {
    if (touchDrag || pinch.active || e.touches.length > 1) e.preventDefault();
  }
  const onPointerMove = (e) => {
    if (e.pointerType === 'touch') pinch.move(e);
  };
  const pinchUp = (e) => {
    if (e.pointerType === 'touch') pinch.up(e);
  };
  // Android opens a context menu on long press; the press is a drag here.
  const blockContextMenu = (e) => {
    if (!touchDrag) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  tracksEl.addEventListener('touchmove', blockTouchScroll, { passive: false });
  tracksEl.addEventListener('pointermove', onPointerMove);
  tracksEl.addEventListener('pointerup', pinchUp);
  tracksEl.addEventListener('pointercancel', pinchUp);
  tracksEl.addEventListener('contextmenu', blockContextMenu, true);

  function holdTouch(pointerId) {
    touchDrag = true;
    try {
      tracksEl.setPointerCapture(pointerId);
    } catch {
      /* the pointer already ended */
    }
    const end = (ev) => {
      if (ev.pointerId !== pointerId) return;
      touchDrag = false;
      tracksEl.removeEventListener('pointerup', end);
      tracksEl.removeEventListener('pointercancel', end);
    };
    tracksEl.addEventListener('pointerup', end);
    tracksEl.addEventListener('pointercancel', end);
  }

  function touchDown(e) {
    if (touchDrag) return;
    if (pinch.down(e)) return;
    const clipNode = e.target.closest('.tl-clip');
    const p = contentPoint(e);
    const id = clipNode?.dataset.id;
    const found = id ? T.findClip(store.project, id) : null;
    const edge = e.target.closest('.clip-trim')?.dataset.edge;
    if (found && edge && store.selection.has(id) && !found.track.locked && getTool() !== 'split') {
      setActiveId(id);
      holdTouch(e.pointerId);
      startTrim(e, id, edge, p);
      return;
    }
    press?.cancel();
    const pointerId = e.pointerId;
    const lp = longPress(e, {
      onPress: () => {
        if (!found || found.track.locked || getTool() === 'split' || pinch.active) return;
        setActiveId(id);
        if (!store.selection.has(id)) store.select(id);
        navigator.vibrate?.(8);
        holdTouch(pointerId);
        startMove(e, id, p, { withGroup: true });
      },
    });
    press = lp;
    const cleanup = () => {
      lp.cancel();
      tracksEl.removeEventListener('pointermove', move);
      tracksEl.removeEventListener('pointerup', up);
      tracksEl.removeEventListener('pointercancel', up);
      if (press === lp) press = null;
    };
    const move = (ev) => {
      if (ev.pointerId === pointerId && !lp.move(ev)) cleanup();
    };
    const up = (ev) => {
      if (ev.pointerId !== pointerId) return;
      const tap = ev.type === 'pointerup' && !lp.fired && !pinch.active && pinch.count === 0;
      cleanup();
      if (!tap) return;
      if (!found) {
        store.clearSelection();
        if (!getCentered()) store.seek(snapToFrame(xToTime(p.x), store.fps));
        return;
      }
      setActiveId(id);
      if (getTool() === 'split') {
        store.update('Split', (proj) => Boolean(T.splitClip(proj, id, snapToFrame(xToTime(p.x), store.fps))));
        return;
      }
      store.select(id);
      clipNode.focus({ preventScroll: true });
    };
    tracksEl.addEventListener('pointermove', move);
    tracksEl.addEventListener('pointerup', up);
    tracksEl.addEventListener('pointercancel', up);
  }

  return {
    isTouchDrag: () => touchDrag,
    holdTouch,
    touchDown,
    dispose() {
      press?.cancel();
      tracksEl.removeEventListener('touchmove', blockTouchScroll);
      tracksEl.removeEventListener('pointermove', onPointerMove);
      tracksEl.removeEventListener('pointerup', pinchUp);
      tracksEl.removeEventListener('pointercancel', pinchUp);
      tracksEl.removeEventListener('contextmenu', blockContextMenu, true);
    },
  };
}
