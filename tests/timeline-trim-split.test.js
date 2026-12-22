import { describe, it, expect } from 'vitest';
import { trimClip, trimBounds, trimToPlayhead, splitClip, splitAt, mainTrack, addClip, MIN_CLIP, sourceTimeAt, clipEnd } from '../src/model/timeline.js';
import { createActions } from '../src/ui/actions.js';
import { valueAt } from '../src/model/keyframes.js';
import { fixture, clip, onMain, spans, trackOf, s } from './helpers.js';

const RIPPLE = { ripple: true, linkOverlays: true };
const FREE = { ripple: false, linkOverlays: false };

describe('trimBounds', () => {
  it('limits the right edge to the remaining source, scaled by speed', () => {
    const p = fixture(); // vid is 10 s long
    const [c] = onMain(p, clip('video', 0, 4, { in: s(2) }));
    expect(trimBounds(p, c.id, 'end', FREE).hi).toBe(s(8));
    c.speed = 2;
    expect(trimBounds(p, c.id, 'end', FREE).hi).toBe(s(4));
  });

  it('limits the left edge to the start of the source, scaled by speed', () => {
    const p = fixture();
    const [c] = onMain(p, clip('video', 5, 2, { in: s(2), speed: 2 }));
    expect(trimBounds(p, c.id, 'start', FREE).lo).toBe(s(4));
  });

  it('keeps a minimum clip length', () => {
    const p = fixture();
    const [c] = onMain(p, clip('video', 1, 2));
    expect(trimBounds(p, c.id, 'start', FREE).hi).toBe(s(3) - MIN_CLIP);
    expect(trimBounds(p, c.id, 'end', FREE).lo).toBe(s(1) + MIN_CLIP);
  });

  it('stops at neighbors without ripple but not with it on the base track', () => {
    const p = fixture();
    const [, b, c] = onMain(p, clip('image', 0, 2), clip('image', 3, 2), clip('image', 6, 2));
    expect(trimBounds(p, b.id, 'start', FREE).lo).toBe(s(2));
    expect(trimBounds(p, b.id, 'end', FREE).hi).toBe(s(6));
    expect(trimBounds(p, b.id, 'end', RIPPLE).hi).toBe(Infinity);
    expect(trimBounds(p, c.id, 'start', RIPPLE).lo).toBeLessThan(0);
  });

  it('lets still images and text grow without a source limit', () => {
    const p = fixture();
    const t = clip('text', 0, 2);
    addClip(p, t, RIPPLE);
    expect(trimBounds(p, t.id, 'end', RIPPLE).hi).toBe(Infinity);
  });
});

describe('trimClip', () => {
  it('moves the source in point along with the left edge', () => {
    const p = fixture();
    const [c] = onMain(p, clip('video', 0, 6, { in: s(1), speed: 2 }));
    trimClip(p, c.id, 'start', s(1), FREE);
    expect(c.start).toBe(s(1));
    expect(c.duration).toBe(s(5));
    expect(c.in).toBe(s(3));
    // The frame shown at 2 s is unchanged by the trim.
    expect(sourceTimeAt(c, s(2))).toBe(s(5));
  });

  it('clamps to the source length', () => {
    const p = fixture();
    const [c] = onMain(p, clip('video', 0, 4));
    trimClip(p, c.id, 'end', s(60), FREE);
    expect(c.duration).toBe(s(10));
  });

  it('ripples later base clips with ripple', () => {
    const p = fixture();
    const [a, b] = onMain(p, clip('video', 0, 4), clip('video', 4, 4));
    trimClip(p, a.id, 'end', s(2), RIPPLE);
    expect(spans(mainTrack(p))).toEqual([[0, 2], [2, 4]]);
    trimClip(p, b.id, 'start', s(3), RIPPLE);
    expect(spans(mainTrack(p))).toEqual([[0, 2], [2, 3]]);
    expect(b.in).toBe(s(1));
    expect(a.start).toBe(0);
  });

  it('leaves a gap without ripple', () => {
    const p = fixture();
    onMain(p, clip('video', 0, 4), clip('video', 4, 4));
    trimClip(p, mainTrack(p).clips[0].id, 'end', s(2), FREE);
    expect(spans(mainTrack(p))).toEqual([[0, 2], [4, 4]]);
  });

  it('shifts keyframes with a left trim so they stay on the same frames', () => {
    const p = fixture();
    const [c] = onMain(p, clip('video', 0, 6, { keyframes: { x: [{ t: s(2), v: 0, ease: 'linear' }, { t: s(4), v: 1, ease: 'linear' }] } }));
    trimClip(p, c.id, 'start', s(1), FREE);
    expect(c.keyframes.x.map((k) => k.t)).toEqual([s(1), s(3)]);
  });

  it('keeps the visible motion when a trim cuts through keyframed motion', () => {
    const p = fixture();
    const keys = [{ t: 0, v: 0, ease: 'linear' }, { t: s(4), v: 1, ease: 'linear' }];
    const [c] = onMain(p, clip('video', 0, 4, { keyframes: { x: keys } }));
    trimClip(p, c.id, 'end', s(2), FREE);
    // Halfway through the old motion, x was 0.5 at 2 s and 0.25 at 1 s.
    expect(valueAt(c.keyframes, 'x', s(1), 0)).toBeCloseTo(0.25);
    expect(valueAt(c.keyframes, 'x', s(2), 0)).toBeCloseTo(0.5);
    trimClip(p, c.id, 'start', s(1), FREE);
    expect(valueAt(c.keyframes, 'x', 0, 0)).toBeCloseTo(0.25);
    expect(valueAt(c.keyframes, 'x', s(1), 0)).toBeCloseTo(0.5);
  });

  it('drops a transition when the trim pulls the clip away from its neighbor', () => {
    const p = fixture();
    const [a] = onMain(p, clip('video', 0, 4, { transition: { id: 'mix', duration: s(0.5) } }), clip('video', 4, 4));
    trimClip(p, a.id, 'end', s(3), FREE);
    expect(a.transition).toBe(null);
  });

  it('keeps a transition when ripple closes the gap the trim opens', () => {
    const p = fixture();
    const [a] = onMain(p, clip('video', 0, 4, { transition: { id: 'mix', duration: s(0.5) } }), clip('video', 4, 4));
    trimClip(p, a.id, 'end', s(3), RIPPLE);
    expect(a.transition).toEqual({ id: 'mix', duration: s(0.5) });
  });

  it('does nothing on a locked track', () => {
    const p = fixture();
    const [c] = onMain(p, clip('video', 0, 4));
    mainTrack(p).locked = true;
    expect(trimClip(p, c.id, 'end', s(2), FREE)).toBe(false);
    expect(c.duration).toBe(s(4));
  });
});

describe('splitClip', () => {
  it('cuts the clip in two continuous pieces', () => {
    const p = fixture();
    const [c] = onMain(p, clip('video', 1, 6, { in: s(1), speed: 2 }));
    const right = splitClip(p, c.id, s(3));
    expect(spans(mainTrack(p))).toEqual([[1, 2], [3, 4]]);
    expect(right.in).toBe(s(5));
    expect(right.id).not.toBe(c.id);
    expect(sourceTimeAt(right, s(3))).toBe(sourceTimeAt(c, s(3)));
  });

  it('refuses cuts closer than one frame to an edge', () => {
    const p = fixture();
    const [c] = onMain(p, clip('video', 0, 2));
    expect(splitClip(p, c.id, 1000)).toBe(null);
    expect(splitClip(p, c.id, s(2) - 1000)).toBe(null);
    expect(mainTrack(p).clips).toHaveLength(1);
  });

  it('splits keyframes so the value at the cut is continuous', () => {
    const p = fixture();
    const kf = {
      x: [{ t: 0, v: 0, ease: 'linear' }, { t: s(4), v: 1, ease: 'linear' }],
      scale: [{ t: s(1), v: 1, ease: 'easeInOut' }, { t: s(3), v: 2, ease: 'linear' }],
    };
    const [c] = onMain(p, clip('video', 0, 4, { keyframes: structuredClone(kf) }));
    const right = splitClip(p, c.id, s(2));
    for (const prop of ['x', 'scale']) {
      const atCut = valueAt(kf, prop, s(2), 0);
      expect(valueAt(c.keyframes, prop, s(2), 0)).toBeCloseTo(atCut);
      expect(valueAt(right.keyframes, prop, 0, 0)).toBeCloseTo(atCut);
    }
    // Linear motion is reproduced exactly on both sides.
    expect(valueAt(c.keyframes, 'x', s(1), 0)).toBeCloseTo(0.25);
    expect(valueAt(right.keyframes, 'x', s(1), 0)).toBeCloseTo(0.75);
    expect(right.keyframes.x.at(-1)).toMatchObject({ t: s(2), v: 1 });
  });

  it('keeps fades and in/out animations on the outer ends', () => {
    const p = fixture();
    const [c] = onMain(p, clip('video', 0, 4, {
      fadeIn: s(0.5), fadeOut: s(0.5),
      animIn: { id: 'fade-in', duration: s(0.5) }, animOut: { id: 'fade-out', duration: s(0.5) },
    }));
    const right = splitClip(p, c.id, s(2));
    expect([c.fadeIn, c.fadeOut, right.fadeIn, right.fadeOut]).toEqual([s(0.5), 0, 0, s(0.5)]);
    expect(c.animIn?.id).toBe('fade-in');
    expect(c.animOut).toBe(null);
    expect(right.animIn).toBe(null);
    expect(right.animOut?.id).toBe('fade-out');
  });

  it('gives the outgoing transition to the right-hand piece', () => {
    const p = fixture();
    const [c] = onMain(p, clip('video', 0, 4, { transition: { id: 'mix', duration: s(0.5) } }), clip('video', 4, 4));
    const right = splitClip(p, c.id, s(2));
    expect(c.transition).toBe(null);
    expect(right.transition).toEqual({ id: 'mix', duration: s(0.5) });
  });

  it('works on text clips (no source or fades)', () => {
    const p = fixture();
    const t = clip('text', 0, 4, { text: 'Hello' });
    addClip(p, t, RIPPLE);
    const right = splitClip(p, t.id, s(1));
    expect(right.text).toBe('Hello');
    expect(spans(trackOf(p, t.id))).toEqual([[0, 1], [1, 3]]);
  });
});

describe('splitAt', () => {
  it('splits every unlocked clip under the playhead when nothing is selected', () => {
    const p = fixture();
    onMain(p, clip('video', 0, 4));
    const t = clip('text', 1, 4);
    const fx = clip('effect', 3, 2); // not under 2 s
    addClip(p, t, RIPPLE);
    addClip(p, fx, RIPPLE);
    const audio = clip('audio', 0, 5);
    addClip(p, audio, RIPPLE);
    trackOf(p, audio.id).locked = true;
    const made = splitAt(p, s(2));
    expect(made).toHaveLength(2);
    expect(trackOf(p, audio.id).clips).toHaveLength(1);
    expect(trackOf(p, fx.id).clips).toHaveLength(1);
  });

  it('splits only the given clips', () => {
    const p = fixture();
    onMain(p, clip('video', 0, 4));
    const t = clip('text', 1, 4);
    addClip(p, t, RIPPLE);
    const made = splitAt(p, s(2), [t.id]);
    expect(made).toHaveLength(1);
    expect(mainTrack(p).clips).toHaveLength(1);
  });
});

describe('trimToPlayhead', () => {
  it('trims all selected stacked clips left with ripple ON and keeps them aligned to the base cut', () => {
    const p = fixture();
    const [m0, m1, m2] = onMain(p, clip('video', 0, 2), clip('video', 2, 6, { in: s(1) }), clip('video', 8, 2));
    const overlay = clip('video', 2, 6, { in: s(0.5) });
    const text = clip('text', 1, 8, { text: 'Caption' });
    const audio = clip('audio', 2, 6, { in: s(0) });
    addClip(p, overlay, RIPPLE);
    addClip(p, text, RIPPLE);
    addClip(p, audio, RIPPLE);

    const changed = trimToPlayhead(p, s(4), 'left', [m1.id, overlay.id, text.id, audio.id], RIPPLE);

    expect(changed).toBe(4);
    expect([m0.start, m1.start, m1.duration, m2.start]).toEqual([0, s(2), s(4), s(6)]);
    expect([overlay.start, overlay.duration, overlay.in]).toEqual([s(2), s(4), s(2.5)]);
    expect([text.start, text.duration]).toEqual([s(2), s(5)]);
    expect([audio.start, audio.duration, audio.in]).toEqual([s(2), s(4), s(2)]);
    expect(m1.in).toBe(s(3));
  });

  it('does not double-shift overlays when closing a pre-existing gap on the main track', () => {
    const p = fixture();
    const [, m1] = onMain(p, clip('video', 0, 2), clip('video', 4, 6));
    const overlay = clip('video', 4, 6);
    addClip(p, overlay, FREE);

    const changed = trimToPlayhead(p, s(6), 'left', [m1.id, overlay.id], RIPPLE);

    expect(changed).toBe(2);
    expect([m1.start, m1.duration]).toEqual([s(2), s(4)]);
    expect([overlay.start, overlay.duration]).toEqual([s(2), s(4)]);
  });

  it('clamps aligned stacked clips safely to >= 0 at the start of the timeline', () => {
    const p = fixture();
    const [m] = onMain(p, clip('video', 0, 8));
    const overlay = clip('video', 0, 8);
    const text = clip('text', 1, 6);
    addClip(p, overlay, RIPPLE);
    addClip(p, text, RIPPLE);

    const changed = trimToPlayhead(p, s(3), 'left', [m.id, overlay.id, text.id], RIPPLE);

    expect(changed).toBe(3);
    expect([m.start, m.duration]).toEqual([0, s(5)]);
    expect([overlay.start, overlay.duration]).toEqual([0, s(5)]);
    expect([text.start, text.duration]).toEqual([0, s(4)]);
  });

  it('trims all selected stacked clips left with ripple OFF and leaves them at the playhead', () => {
    const p = fixture();
    const [m] = onMain(p, clip('video', 0, 6));
    const overlay = clip('video', 1, 5);
    const text = clip('text', 0, 6);
    const audio = clip('audio', 0, 6);
    addClip(p, overlay, FREE);
    addClip(p, text, FREE);
    addClip(p, audio, FREE);

    const changed = trimToPlayhead(p, s(2), 'left', [m.id, overlay.id, text.id, audio.id], FREE);

    expect(changed).toBe(4);
    expect([m.start, m.duration]).toEqual([s(2), s(4)]);
    expect([overlay.start, overlay.duration]).toEqual([s(2), s(4)]);
    expect([text.start, text.duration]).toEqual([s(2), s(4)]);
    expect([audio.start, audio.duration]).toEqual([s(2), s(4)]);
  });

  it('trims all selected stacked clips right with ripple ON and OFF', () => {
    const run = (opts) => {
      const p = fixture();
      const [m0, m1] = onMain(p, clip('video', 0, 6), clip('video', 6, 2));
      const overlay = clip('video', 1, 5);
      const text = clip('text', 2, 6);
      const audio = clip('audio', 0, 6);
      const tailOverlay = clip('video', 6, 2);
      addClip(p, overlay, opts);
      addClip(p, text, opts);
      addClip(p, audio, opts);
      addClip(p, tailOverlay, opts);

      const changed = trimToPlayhead(p, s(4), 'right', [m0.id, overlay.id, text.id, audio.id], opts);
      return { changed, m0, m1, overlay, text, audio, tailOverlay };
    };

    const rippled = run(RIPPLE);
    expect(rippled.changed).toBe(4);
    expect(clipEnd(rippled.m0)).toBe(s(4));
    expect(clipEnd(rippled.overlay)).toBe(s(4));
    expect(clipEnd(rippled.text)).toBe(s(4));
    expect(clipEnd(rippled.audio)).toBe(s(4));
    expect(rippled.m1.start).toBe(s(4));
    expect(rippled.tailOverlay.start).toBe(s(4));

    const free = run(FREE);
    expect(free.changed).toBe(4);
    expect(clipEnd(free.m0)).toBe(s(4));
    expect(clipEnd(free.overlay)).toBe(s(4));
    expect(clipEnd(free.text)).toBe(s(4));
    expect(clipEnd(free.audio)).toBe(s(4));
    expect(free.m1.start).toBe(s(6));
    expect(free.tailOverlay.start).toBe(s(6));
  });

  it('skips locked tracks and clips that do not span the playhead', () => {
    const p = fixture();
    const [m] = onMain(p, clip('video', 0, 6));
    const lockedOverlay = clip('video', 0, 6);
    const text = clip('text', 0, 6);
    const later = clip('audio', 5, 2);
    addClip(p, lockedOverlay, FREE);
    addClip(p, text, FREE);
    addClip(p, later, FREE);
    trackOf(p, lockedOverlay.id).locked = true;

    const changed = trimToPlayhead(p, s(2), 'left', [m.id, lockedOverlay.id, text.id, later.id], RIPPLE);

    expect(changed).toBe(2);
    expect([m.start, m.duration]).toEqual([0, s(4)]);
    expect([text.start, text.duration]).toEqual([0, s(4)]);
    expect([lockedOverlay.start, lockedOverlay.duration]).toEqual([0, s(6)]);
    expect([later.start, later.duration]).toEqual([s(5), s(2)]);
  });

  it('seeks playhead to the new cut point on deleteLeft with ripple ON for single and multiple stacked clips', () => {
    const makeStore = (project, selectedIds, time, ripple) => {
      const store = {
        project,
        selectedIds,
        time,
        toggles: { ripple, linkOverlays: true },
        opts: { ripple, linkOverlays: true },
        update(_label, fn) {
          return fn(this.project);
        },
        seek(t) {
          this.time = t;
        },
      };
      return store;
    };

    // Multiple stacked clips with a non-spanning clip listed first in selection.
    const p1 = fixture();
    const [, m1] = onMain(p1, clip('video', 0, 2), clip('video', 2, 6));
    const o1 = clip('video', 2, 6);
    const later = clip('text', 10, 2);
    addClip(p1, o1, RIPPLE);
    addClip(p1, later, RIPPLE);
    const store1 = makeStore(p1, [later.id, o1.id, m1.id], s(5), true);
    createActions({ store: store1 }).deleteLeft();
    expect(m1.start).toBe(s(2));
    expect(o1.start).toBe(s(2));
    expect(store1.time).toBe(s(2));

    // Ripple OFF leaves playhead at the cut point.
    const p2 = fixture();
    const [, m2] = onMain(p2, clip('video', 0, 2), clip('video', 2, 6));
    const o2 = clip('video', 2, 6);
    addClip(p2, o2, FREE);
    const store2 = makeStore(p2, [m2.id, o2.id], s(5), false);
    createActions({ store: store2 }).deleteLeft();
    expect(m2.start).toBe(s(5));
    expect(o2.start).toBe(s(5));
    expect(store2.time).toBe(s(5));
  });
});
