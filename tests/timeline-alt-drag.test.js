import { describe, it, expect, afterEach, vi } from 'vitest';
import { EditorStore } from '../src/model/store.js';
import { createActions } from '../src/ui/actions.js';
import { createTimeline } from '../src/ui/timeline/timeline.js';
import * as T from '../src/model/timeline.js';
import { fixture, clip, onMain, s } from './helpers.js';

function mountTimeline(p) {
  const store = new EditorStore(p);
  const ctx = {
    store,
    player: { playing: false, pause() {}, setPreview() {} },
    media: { on: () => () => {}, thumb: () => null, peaksNow: () => null, peaks() {} },
    commands: { keyFor: () => '', run() {} },
    assets: { show() {} },
  };
  ctx.actions = createActions(ctx);
  const tl = createTimeline(ctx);
  document.body.append(tl.el);
  tl.mounted();
  const content = tl.el.querySelector('.tl-content');
  const tracks = tl.el.querySelector('.tl-tracks');
  const scroller = tl.el.querySelector('.tl-scroll');
  const contentAt = (left) => {
    content.getBoundingClientRect = () => ({ left, top: 0, right: left + 5000, bottom: 400, width: 5000, height: 400, x: left, y: 0 });
  };
  contentAt(0);
  const node = (id) => tl.el.querySelector(`.tl-clip[data-id="${id}"]`);
  const pointer = (target, type, x, y = 0, extra = {}) =>
    target.dispatchEvent(new PointerEvent(type, {
      bubbles: true,
      clientX: x,
      clientY: y,
      pointerId: 1,
      pointerType: 'mouse',
      button: 0,
      buttons: type === 'pointerup' ? 0 : 1,
      ...extra,
    }));
  return { store, ctx, tl, content, tracks, scroller, contentAt, node, pointer };
}

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('Alt+drag duplication on timeline', () => {
  it('duplicates a single video clip on the main track, keeps original, shows copy ghost, and selects copy in one undo step', () => {
    const p = fixture();
    const [v] = onMain(p, clip('video', 0, 2));
    const { store, tl, tracks, node, pointer } = mountTimeline(p);
    store.setToggle('snap', false);
    store.setToggle('ripple', false);
    const pps = tl.pps;
    const x0 = 16 + 10;
    const stepsBefore = store.history.undoStack.length;

    pointer(node(v.id), 'pointerdown', x0, 0, { altKey: true });
    pointer(tracks, 'pointermove', x0 + 3 * pps, 0, { altKey: true });

    // Visual copy indicator while dragging
    expect(tracks.classList.contains('tl-copying')).toBe(true);
    const ghosts = tl.el.querySelectorAll('.tl-clip.copy-ghost');
    expect(ghosts.length).toBe(1);
    expect(ghosts[0].classList.contains('copying')).toBe(true);
    expect(ghosts[0].hasAttribute('data-id')).toBe(false);
    // Original stays un-dragged in place
    expect(node(v.id).classList.contains('dragging')).toBe(false);

    pointer(tracks, 'pointerup', x0 + 3 * pps, 0, { altKey: true });

    // Copy indicators cleared
    expect(tracks.classList.contains('tl-copying')).toBe(false);
    expect(tl.el.querySelectorAll('.tl-clip.copy-ghost').length).toBe(0);

    const all = T.allClips(store.project);
    expect(all.length).toBe(2);
    const orig = T.findClip(store.project, v.id);
    expect(orig.clip.start).toBe(0);
    const copy = all.find((c) => c.id !== v.id);
    expect(copy.type).toBe('video');
    expect(copy.start).toBe(s(3));
    expect(store.selectedIds).toEqual([copy.id]);
    expect(store.history.undoStack.length).toBe(stepsBefore + 1);
    expect(store.history.undoStack.at(-1).label).toBe('Duplicate clip');

    // Undo removes the duplicate in a single step
    store.undo();
    expect(T.allClips(store.project).length).toBe(1);
    expect(T.findClip(store.project, v.id).clip.start).toBe(0);
    tl.dispose();
  });

  it.each([
    ['image', () => clip('image', 0, 2)],
    ['text', () => clip('text', 0, 2)],
    ['audio', () => clip('audio', 0, 2)],
    ['sticker', () => clip('sticker', 0, 2)],
  ])('duplicates a single %s clip with Alt+drag', (type, make) => {
    const p = fixture();
    onMain(p, clip('video', 0, 4));
    const c = make();
    T.addClip(p, c, { ripple: false });
    const { store, tl, tracks, node, pointer } = mountTimeline(p);
    store.setToggle('snap', false);
    const pps = tl.pps;
    const x0 = 16 + 10;

    pointer(node(c.id), 'pointerdown', x0, 0, { altKey: true });
    pointer(tracks, 'pointermove', x0 + 3 * pps, 0, { altKey: true });
    pointer(tracks, 'pointerup', x0 + 3 * pps, 0, { altKey: true });

    const ofType = T.allClips(store.project).filter((x) => x.type === type);
    expect(ofType.length).toBe(2);
    expect(T.findClip(store.project, c.id).clip.start).toBe(0);
    const copy = ofType.find((x) => x.id !== c.id);
    expect(copy.start).toBe(s(3));
    expect(store.selectedIds).toEqual([copy.id]);
    tl.dispose();
  });

  it('keeps snapping enabled during Alt+drag duplication', () => {
    const p = fixture();
    const [v] = onMain(p, clip('video', 0, 2));
    const { store, tl, tracks, node, pointer } = mountTimeline(p);
    store.setToggle('snap', true);
    store.setToggle('ripple', false);
    const pps = tl.pps;
    const x0 = 16 + 10;

    // Drag to 2s + 4px (within default 8px snap threshold of original's end at 2s)
    pointer(node(v.id), 'pointerdown', x0, 0, { altKey: true });
    pointer(tracks, 'pointermove', x0 + 2 * pps + 4, 0, { altKey: true });
    pointer(tracks, 'pointerup', x0 + 2 * pps + 4, 0, { altKey: true });

    const copy = T.allClips(store.project).find((c) => c.id !== v.id);
    expect(copy).toBeTruthy();
    expect(copy.start).toBe(s(2));
    tl.dispose();
  });

  it('Alt+click without dragging still picks a single member out of a group', () => {
    const p = fixture();
    const [a] = onMain(p, clip('video', 0, 2));
    const b = clip('text', 0, 2);
    T.addClip(p, b, { ripple: false });
    a.group = 'g1';
    b.group = 'g1';
    const { store, tl, tracks, node, pointer } = mountTimeline(p);

    // Normal click selects whole group
    pointer(node(a.id), 'pointerdown', 20, 0);
    pointer(tracks, 'pointerup', 20, 0);
    expect(new Set(store.selectedIds)).toEqual(new Set([a.id, b.id]));

    // Clear and Alt+click single member
    store.clearSelection();
    pointer(node(b.id), 'pointerdown', 20, 0, { altKey: true });
    pointer(tracks, 'pointerup', 20, 0, { altKey: true });
    expect(store.selectedIds).toEqual([b.id]);
    expect(T.allClips(store.project).length).toBe(2);
    tl.dispose();
  });

  it('holding Alt during an active NON-duplicating drag still temporarily toggles snapping', () => {
    const p = fixture();
    const [a] = onMain(p, clip('video', 0, 2));
    const title = clip('text', 0, 1);
    T.addClip(p, title, { ripple: false });
    const { store, tl, tracks, node, pointer } = mountTimeline(p);
    store.setToggle('snap', true);
    const pps = tl.pps;
    const x0 = 16 + 10;

    // Start normal drag (altKey false), then hold Alt while moving near 2s
    pointer(node(title.id), 'pointerdown', x0, 0, { altKey: false });
    pointer(tracks, 'pointermove', x0 + 2 * pps + 4, 0, { altKey: true });
    pointer(tracks, 'pointerup', x0 + 2 * pps + 4, 0, { altKey: true });

    // Should NOT duplicate and should NOT snap to 2s
    expect(T.allClips(store.project).length).toBe(2);
    const moved = T.findClip(store.project, title.id).clip;
    expect(moved.start).toBeGreaterThan(s(2));
    expect(T.findClip(store.project, a.id).clip.start).toBe(0);
    tl.dispose();
  });

  it('duplicates a multi-clip selection preserving relative timing and tracks without overwriting originals', () => {
    const p = fixture();
    const [v] = onMain(p, clip('video', 0, 2));
    const txt = clip('text', 0.5, 1);
    const aud = clip('audio', 0.25, 1.5);
    const txtTrack = T.addClip(p, txt, { ripple: false }).track;
    const audTrack = T.addClip(p, aud, { ripple: false }).track;
    const { store, tl, tracks, node, pointer } = mountTimeline(p);
    store.setToggle('snap', false);
    store.setToggle('ripple', false);
    store.select([v.id, txt.id, aud.id]);
    tl.render();

    const pps = tl.pps;
    const x0 = 16 + 10;
    const stepsBefore = store.history.undoStack.length;

    pointer(node(v.id), 'pointerdown', x0, 0, { altKey: true });
    pointer(tracks, 'pointermove', x0 + 4 * pps, 0, { altKey: true });
    expect(tl.el.querySelectorAll('.tl-clip.copy-ghost').length).toBe(3);
    pointer(tracks, 'pointerup', x0 + 4 * pps, 0, { altKey: true });

    expect(T.allClips(store.project).length).toBe(6);
    expect(store.selectedIds.length).toBe(3);
    expect(store.history.undoStack.length).toBe(stepsBefore + 1);
    expect(store.history.undoStack.at(-1).label).toBe('Duplicate clips');

    // Originals untouched
    expect(T.findClip(store.project, v.id).clip.start).toBe(0);
    expect(T.findClip(store.project, txt.id).clip.start).toBe(s(0.5));
    expect(T.findClip(store.project, aud.id).clip.start).toBe(s(0.25));

    // Duplicates placed at +4s with preserved relative timing and tracks
    const dupVideo = store.selectedIds.map((id) => T.findClip(store.project, id)).find((f) => f.clip.type === 'video');
    const dupText = store.selectedIds.map((id) => T.findClip(store.project, id)).find((f) => f.clip.type === 'text');
    const dupAudio = store.selectedIds.map((id) => T.findClip(store.project, id)).find((f) => f.clip.type === 'audio');
    expect(dupVideo.clip.start).toBe(s(4));
    expect(dupText.clip.start).toBe(s(4.5));
    expect(dupAudio.clip.start).toBe(s(4.25));
    expect(dupText.track.id).toBe(txtTrack.id);
    expect(dupAudio.track.id).toBe(audTrack.id);

    store.undo();
    expect(T.allClips(store.project).length).toBe(3);
    tl.dispose();
  });

  it('places duplicate on another free track when dropped overlapping original with ripple off', () => {
    const p = fixture();
    const t = clip('text', 0, 3);
    const { track: origTrack } = T.addClip(p, t, { ripple: false });
    const { store, tl, tracks, node, pointer } = mountTimeline(p);
    store.setToggle('snap', false);
    store.setToggle('ripple', false);
    const pps = tl.pps;
    const x0 = 16 + 10;

    pointer(node(t.id), 'pointerdown', x0, 0, { altKey: true });
    pointer(tracks, 'pointermove', x0 + 1 * pps, 0, { altKey: true });
    pointer(tracks, 'pointerup', x0 + 1 * pps, 0, { altKey: true });

    const allText = T.allClips(store.project).filter((c) => c.type === 'text');
    expect(allText.length).toBe(2);
    const copy = T.findClip(store.project, store.selectedIds[0]);
    expect(copy.clip.start).toBe(s(1));
    expect(copy.track.id).not.toBe(origTrack.id);
    expect(T.findClip(store.project, t.id).clip.start).toBe(0);
    tl.dispose();
  });

  it('creates a new track when Alt+dragging a single clip above the first row', () => {
    const p = fixture();
    const t = clip('text', 0, 2);
    T.addClip(p, t, { ripple: false });
    const { store, tl, tracks, node, pointer } = mountTimeline(p);
    store.setToggle('snap', false);
    const trackCountBefore = store.project.tracks.length;
    const pps = tl.pps;
    const x0 = 16 + 10;

    // Move above y = 0 (y = -10) to trigger newTrackAt
    pointer(node(t.id), 'pointerdown', x0, 10, { altKey: true });
    pointer(tracks, 'pointermove', x0 + 2 * pps, -10, { altKey: true });
    pointer(tracks, 'pointerup', x0 + 2 * pps, -10, { altKey: true });

    expect(store.project.tracks.length).toBe(trackCountBefore + 1);
    const copy = T.findClip(store.project, store.selectedIds[0]);
    expect(copy.clip.id).not.toBe(t.id);
    expect(copy.clip.start).toBe(s(2));
    expect(copy.track.id).not.toBe(T.findClip(store.project, t.id).track.id);
    tl.dispose();
  });

  it('respects locked-track guards for Alt+drag', () => {
    const p = fixture();
    const [v] = onMain(p, clip('video', 0, 2));
    const txt = clip('text', 0, 2);
    const { track: txtTrack } = T.addClip(p, txt, { ripple: false });
    txtTrack.locked = true;
    const { store, tl, tracks, node, pointer } = mountTimeline(p);
    store.setToggle('snap', false);
    const pps = tl.pps;
    const x0 = 16 + 10;

    // Single clip on locked track cannot be Alt+drag duplicated
    pointer(node(txt.id), 'pointerdown', x0, 0, { altKey: true });
    pointer(tracks, 'pointermove', x0 + 3 * pps, 0, { altKey: true });
    pointer(tracks, 'pointerup', x0 + 3 * pps, 0, { altKey: true });
    expect(T.allClips(store.project).length).toBe(2);

    // Multi-selection including locked track only duplicates unlocked clip
    store.select([v.id, txt.id]);
    tl.render();
    pointer(node(v.id), 'pointerdown', x0, 0, { altKey: true });
    pointer(tracks, 'pointermove', x0 + 3 * pps, 0, { altKey: true });
    pointer(tracks, 'pointerup', x0 + 3 * pps, 0, { altKey: true });
    expect(T.allClips(store.project).length).toBe(3);
    expect(T.allClips(store.project).filter((c) => c.type === 'text').length).toBe(1);
    expect(T.allClips(store.project).filter((c) => c.type === 'video').length).toBe(2);
    tl.dispose();
  });

  it('keeps the copy ghost and target.start synced when scrolling during Alt+drag duplication', () => {
    const p = fixture();
    const [v] = onMain(p, clip('video', 0, 2));
    const { store, tl, tracks, scroller, contentAt, node, pointer } = mountTimeline(p);
    store.setToggle('snap', false);
    store.setToggle('ripple', false);
    const pps = tl.pps;
    const x0 = 16 + 10;

    pointer(node(v.id), 'pointerdown', x0, 0, { altKey: true });
    pointer(tracks, 'pointermove', x0 + pps, 0, { altKey: true });
    const ghost = tl.el.querySelector('.tl-clip.copy-ghost');
    expect(ghost).toBeTruthy();
    const beforeTransform = ghost.style.transform;
    expect(node(v.id).classList.contains('dragging')).toBe(false);

    // Scroll 2 s further under the still pointer: ghost and drop target follow.
    contentAt(-2 * pps);
    scroller.dispatchEvent(new Event('scroll'));
    expect(ghost.style.transform).not.toBe(beforeTransform);
    expect(node(v.id).classList.contains('dragging')).toBe(false);

    pointer(tracks, 'pointerup', x0 + pps, 0, { altKey: true });
    const copy = T.allClips(store.project).find((c) => c.id !== v.id);
    expect(T.findClip(store.project, v.id).clip.start).toBe(0);
    expect(copy.start).toBe(s(3));
    tl.dispose();
  });

  it('updates copy ghost and drops at scrolled target during edge auto-scroll', () => {
    vi.useFakeTimers();
    try {
      const p = fixture();
      const [v] = onMain(p, clip('video', 0, 60));
      const { store, tl, tracks, scroller, contentAt, node, pointer } = mountTimeline(p);
      store.setToggle('snap', false);
      store.setToggle('ripple', false);
      scroller.getBoundingClientRect = () => ({ left: 0, top: 0, right: 600, bottom: 400, width: 600, height: 400, x: 0, y: 0 });
      Object.defineProperty(scroller, 'clientWidth', { configurable: true, value: 600 });
      Object.defineProperty(scroller, 'scrollWidth', { configurable: true, value: 3000 });
      let sl = 0;
      Object.defineProperty(scroller, 'scrollLeft', {
        configurable: true,
        get: () => sl,
        set: (val) => {
          sl = Math.max(0, Math.min(2400, val));
          contentAt(-sl);
          scroller.dispatchEvent(new Event('scroll'));
        },
      });

      const x0 = 16 + 10;
      pointer(node(v.id), 'pointerdown', x0, 0, { altKey: true });
      pointer(tracks, 'pointermove', 595, 0, { altKey: true });
      const ghost = tl.el.querySelector('.tl-clip.copy-ghost');
      const before = ghost.style.transform;
      vi.advanceTimersByTime(160);
      expect(sl).toBeGreaterThan(0);
      expect(ghost.style.transform).not.toBe(before);

      const expectedStart = Math.round(((595 + sl - x0) / tl.pps) * 1_000_000);
      pointer(tracks, 'pointerup', 595, 0, { altKey: true });
      const copy = T.allClips(store.project).find((c) => c.id !== v.id);
      expect(T.findClip(store.project, v.id).clip.start).toBe(0);
      expect(Math.abs(copy.start - expectedStart)).toBeLessThanOrEqual(2);
      tl.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('Alt+click isolates an already-selected group member while Alt+drag still duplicates the group', () => {
    const p = fixture();
    const [a] = onMain(p, clip('video', 0, 2));
    const b = clip('text', 0, 2);
    T.addClip(p, b, { ripple: false });
    a.group = 'g1';
    b.group = 'g1';
    const { store, tl, tracks, node, pointer } = mountTimeline(p);
    store.setToggle('snap', false);
    store.setToggle('ripple', false);

    // Select whole group first
    pointer(node(a.id), 'pointerdown', 20, 0);
    pointer(tracks, 'pointerup', 20, 0);
    expect(new Set(store.selectedIds)).toEqual(new Set([a.id, b.id]));

    // Alt+click already-selected member isolates selection to [b.id]
    pointer(node(b.id), 'pointerdown', 20, 0, { altKey: true });
    pointer(tracks, 'pointerup', 20, 0, { altKey: true });
    expect(store.selectedIds).toEqual([b.id]);

    // Select group again and Alt+drag duplicates both members
    pointer(node(a.id), 'pointerdown', 20, 0);
    pointer(tracks, 'pointerup', 20, 0);
    expect(new Set(store.selectedIds)).toEqual(new Set([a.id, b.id]));
    pointer(node(a.id), 'pointerdown', 20, 0, { altKey: true });
    pointer(tracks, 'pointermove', 20 + 3 * tl.pps, 0, { altKey: true });
    pointer(tracks, 'pointerup', 20 + 3 * tl.pps, 0, { altKey: true });
    expect(T.allClips(store.project).length).toBe(4);

    // Locked track: Alt+click already-selected group member isolates immediately
    T.findClip(store.project, b.id).track.locked = true;
    store.select([a.id, b.id]);
    tl.render();
    pointer(node(b.id), 'pointerdown', 20, 0, { altKey: true });
    pointer(tracks, 'pointerup', 20, 0, { altKey: true });
    expect(store.selectedIds).toEqual([b.id]);
    tl.dispose();
  });
});
