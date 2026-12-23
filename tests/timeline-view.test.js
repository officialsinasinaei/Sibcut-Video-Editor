// The timeline panel in jsdom: there is no layout, so tests place the
// content box by hand (contentAt) to stand in for scrolling.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { EditorStore } from '../src/model/store.js';
import { createActions } from '../src/ui/actions.js';
import { createTimeline } from '../src/ui/timeline/timeline.js';
import * as T from '../src/model/timeline.js';
import { drawRuler } from '../src/ui/timeline/ruler.js';
import { createCompound } from '../src/model/compound.js';
import { setCutoutProgress, clearCutoutProgress } from '../src/engine/cutout.js';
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
  // Where the content box starts on screen (it moves left as the view scrolls).
  const contentAt = (left) => {
    content.getBoundingClientRect = () => ({ left, top: 0, right: left + 5000, bottom: 400, width: 5000, height: 400, x: left, y: 0 });
  };
  contentAt(0);
  const node = (id) => tl.el.querySelector(`.tl-clip[data-id="${id}"]`);
  const pointer = (target, type, x, y = 0, extra = {}) => target.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: x, clientY: y, pointerId: 1, pointerType: 'mouse', button: 0, buttons: type === 'pointerup' ? 0 : 1, ...extra }));
  return { store, ctx, tl, content, tracks, scroller, contentAt, node, pointer };
}

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('timeline drags', () => {
  it('keeps a dragged clip under the pointer while the view scrolls, and drops it there', () => {
    const p = fixture();
    const [a] = onMain(p, clip('video', 0, 2), clip('video', 2, 2));
    const title = clip('text', 0, 1);
    T.addClip(p, title, { ripple: false });
    const { store, tl, tracks, scroller, contentAt, node, pointer } = mountTimeline(p);
    store.setToggle('snap', false);
    const pps = tl.pps;
    const x0 = 16 + 10;
    pointer(node(title.id), 'pointerdown', x0);
    pointer(tracks, 'pointermove', x0 + pps); // 1 s to the right
    const el = node(title.id);
    expect(el.classList.contains('dragging')).toBe(true);
    const held = el.style.transform;
    // A render while the drag is held (scroll, selection) keeps the preview.
    tl.render();
    expect(el.style.transform).toBe(held);
    expect(el.classList.contains('dragging')).toBe(true);
    // The view scrolls 2 s further under the still pointer: the clip follows.
    contentAt(-2 * pps);
    scroller.dispatchEvent(new Event('scroll'));
    expect(el.style.transform).not.toBe(held);
    pointer(tracks, 'pointerup', x0 + pps);
    expect(T.findClip(store.project, title.id).clip.start).toBe(s(3));
    expect(T.findClip(store.project, a.id).clip.start).toBe(0);
    tl.dispose();
  });

  it('leaves a pressed clip alone while playback scrolls the view before a drag starts', () => {
    const p = fixture();
    onMain(p, clip('video', 0, 2), clip('video', 2, 2));
    const title = clip('text', 0, 1);
    T.addClip(p, title, { ripple: false });
    const { store, tl, tracks, scroller, contentAt, node, pointer } = mountTimeline(p);
    const steps = store.history.undoStack.length;
    const x0 = 16 + 10;
    pointer(node(title.id), 'pointerdown', x0);
    pointer(tracks, 'pointermove', x0 + 1); // a 1 px wobble: not a drag yet
    contentAt(-tl.pps); // the view follows the playhead
    scroller.dispatchEvent(new Event('scroll'));
    expect(node(title.id).classList.contains('dragging')).toBe(false);
    pointer(tracks, 'pointerup', x0 + 1);
    expect(T.findClip(store.project, title.id).clip.start).toBe(0);
    expect(store.history.undoStack.length).toBe(steps);
    tl.dispose();
  });

  it('trims to where the pointer is after the view scrolled', () => {
    const p = fixture();
    const [a] = onMain(p, clip('video', 0, 2));
    const { store, tl, tracks, scroller, contentAt, node, pointer } = mountTimeline(p);
    store.setToggle('snap', false);
    store.select(a.id);
    tl.render();
    const pps = tl.pps;
    const edge = node(a.id).querySelector('.clip-trim.r');
    const x0 = 16 + 2 * pps;
    pointer(edge, 'pointerdown', x0);
    pointer(tracks, 'pointermove', x0 - pps); // 1 s shorter
    tl.render();
    expect(node(a.id).style.width).toBe(`${pps}px`);
    contentAt(0.5 * pps); // scrolled back half a second
    scroller.dispatchEvent(new Event('scroll'));
    pointer(tracks, 'pointerup', x0 - pps);
    expect(T.findClip(store.project, a.id).clip.duration).toBe(s(0.5));
    tl.dispose();
  });

  it('does not initiate drag-move when Shift/Cmd-clicking a selected clip to deselect it', () => {
    const p = fixture();
    onMain(p, clip('video', 0, 2));
    const title = clip('text', 0, 1);
    T.addClip(p, title, { ripple: false });
    const { store, tl, tracks, node, pointer } = mountTimeline(p);
    store.setToggle('snap', false);
    const pps = tl.pps;
    const x0 = 16 + 10;
    const steps = store.history.undoStack.length;

    for (const mod of [{ shiftKey: true }, { metaKey: true }, { ctrlKey: true }]) {
      store.select(title.id);
      tl.render();
      pointer(node(title.id), 'pointerdown', x0, 0, mod);
      expect(store.selectedIds).toEqual([]);
      pointer(tracks, 'pointermove', x0 + pps, 0, mod);
      expect(node(title.id).classList.contains('dragging')).toBe(false);
      pointer(tracks, 'pointerup', x0 + pps, 0, mod);
      expect(T.findClip(store.project, title.id).clip.start).toBe(0);
      expect(store.history.undoStack.length).toBe(steps);
    }
    tl.dispose();
  });
});

describe('opening compound clips', () => {
  it('opens a compound clip on a double-click, though the press captured the pointer to the lanes', () => {
    const p = fixture();
    const [a] = onMain(p, clip('video', 0, 2), clip('video', 2, 2));
    const { store, tl, tracks, node, pointer } = mountTimeline(p);
    store.update('Compound', (proj) => Boolean(createCompound(proj, [a.id], { ripple: true })));
    tl.render();
    const c = store.project.tracks.flatMap((t) => t.clips).find((x) => x.type === 'compound');
    // A real mouse press captures the pointer, so the clicks and the dblclick land on the lanes.
    for (let i = 0; i < 2; i++) {
      pointer(node(c.id), 'pointerdown', 20);
      pointer(tracks, 'pointerup', 20);
    }
    tracks.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, detail: 2 }));
    expect(store.nest.length).toBe(1);
    store.closeCompound();
    // A double-click that started on the empty lanes opens nothing.
    pointer(tracks, 'pointerdown', 3000, 300);
    pointer(tracks, 'pointerup', 3000, 300);
    tracks.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, detail: 2 }));
    expect(store.nest.length).toBe(0);
    tl.dispose();
  });
});

describe('timeline focus', () => {
  it('a click on empty track space keeps the view where it is; Tab brings the clip into view', async () => {
    const p = fixture();
    const [a] = onMain(p, clip('video', 0, 2), clip('video', 2, 2));
    const { tl, tracks, scroller, pointer, node } = mountTimeline(p);
    scroller.scrollLeft = 3000;
    // jsdom does not scroll on focus, so check that every focus asks not to.
    const focus = vi.spyOn(HTMLElement.prototype, 'focus');
    pointer(tracks, 'pointerdown', 3200, 300);
    tracks.dispatchEvent(new FocusEvent('focus')); // the browser focuses the lanes on mousedown
    pointer(tracks, 'pointerup', 3200, 300);
    expect(focus.mock.calls.length).toBeGreaterThan(0);
    for (const [opts] of focus.mock.calls) expect(opts?.preventScroll).toBe(true);
    expect(scroller.scrollLeft).toBe(3000);
    expect(document.activeElement).toBe(node(a.id));
    focus.mockRestore();
    await new Promise((r) => setTimeout(r));
    // Keyboard focus (no pointer involved) scrolls to the clip it lands on.
    document.activeElement.blur(); // focus comes from outside the timeline
    tracks.focus();
    expect(document.activeElement).toBe(node(a.id));
    expect(scroller.scrollLeft).toBe(0);
    tl.dispose();
  });
});

describe('timeline rendering', () => {
  it('only builds transition chips for the cuts in view', () => {
    const p = fixture();
    onMain(p, ...Array.from({ length: 300 }, (_, i) => clip('video', i, 1)));
    const { tl, scroller } = mountTimeline(p);
    const chips = () => tl.el.querySelectorAll('.tl-transition').length;
    const near = chips();
    expect(near).toBeGreaterThan(0);
    expect(near).toBeLessThan(60);
    expect(tl.el.querySelectorAll('.tl-clip').length).toBeLessThan(60);
    scroller.scrollLeft = 150 * tl.pps;
    tl.render();
    expect(chips()).toBeGreaterThan(0);
    expect(chips()).toBeLessThan(60);
    tl.dispose();
  });
});

describe('transition chips', () => {
  it('trim the edge under them when dragged', () => {
    const p = fixture();
    const [a, b] = onMain(p, clip('video', 0, 2), clip('video', 2, 2));
    const { store, tl, tracks, pointer } = mountTimeline(p);
    store.setToggle('snap', false);
    store.setToggle('ripple', false);
    const pps = tl.pps;
    const chip = () => tl.el.querySelector('.tl-transition');
    const cut = 16 + 2 * pps;
    // Just left of the cut: the first clip's end grip, under the chip.
    pointer(chip(), 'pointerdown', cut - 2);
    pointer(chip(), 'pointermove', cut - 2 - pps / 2);
    pointer(tracks, 'pointerup', cut - 2 - pps / 2);
    expect(T.findClip(store.project, a.id).clip.duration).toBe(s(1.5));
    expect(store.selectedIds).toEqual([a.id]);
    expect(T.findClip(store.project, b.id).clip.start).toBe(s(2));
    expect(T.findClip(store.project, a.id).clip.transition).toBe(null);
    tl.dispose();
  });

  it('let a click through to the transition', () => {
    const p = fixture();
    const [a] = onMain(p, clip('video', 0, 2), clip('video', 2, 2));
    const { store, tl, pointer } = mountTimeline(p);
    const chip = tl.el.querySelector('.tl-transition');
    const x = 16 + 2 * tl.pps + 1;
    pointer(chip, 'pointerdown', x);
    pointer(chip, 'pointerup', x);
    chip.click();
    expect(T.findClip(store.project, a.id).clip.transition?.id).toBe('mix');
    expect(T.findClip(store.project, a.id).clip.duration).toBe(s(2));
    tl.dispose();
  });

  it('trim the next clip\'s start when dragged from the right of the cut', () => {
    const p = fixture();
    const [a, b] = onMain(p, clip('video', 0, 2), clip('video', 2, 2, { in: s(1) }));
    const { store, tl, tracks, pointer } = mountTimeline(p);
    store.setToggle('snap', false);
    store.setToggle('ripple', false);
    const pps = tl.pps;
    const cut = 16 + 2 * pps;
    pointer(tl.el.querySelector('.tl-transition'), 'pointerdown', cut + 2);
    pointer(tl.el.querySelector('.tl-transition'), 'pointermove', cut + 2 + pps / 2);
    pointer(tracks, 'pointerup', cut + 2 + pps / 2);
    expect(T.findClip(store.project, b.id).clip.start).toBe(s(2.5));
    expect(T.findClip(store.project, a.id).clip.duration).toBe(s(2));
    tl.dispose();
  });

  it('does not open transitions panel or select a ghost transition when the track is locked', () => {
    const p = fixture();
    const [a] = onMain(p, clip('video', 0, 2), clip('video', 2, 2));
    T.mainTrack(p).locked = true;
    const { store, ctx, tl } = mountTimeline(p);
    const show = vi.spyOn(ctx.assets, 'show');
    const chip = tl.el.querySelector('.tl-transition');
    chip.click();
    expect(T.findClip(store.project, a.id).clip.transition).toBe(null);
    expect(store.transition).toBe(null);
    expect(show).not.toHaveBeenCalled();
    tl.dispose();
  });

  it('does not open transitions panel or select a ghost transition when clips are too short', () => {
    const p = fixture();
    const [a] = onMain(p, clip('video', 0, 0.05), clip('video', 0.05, 0.05));
    const { store, ctx, tl } = mountTimeline(p);
    const show = vi.spyOn(ctx.assets, 'show');
    const chip = tl.el.querySelector('.tl-transition');
    chip.click();
    expect(T.findClip(store.project, a.id).clip.transition).toBe(null);
    expect(store.transition).toBe(null);
    expect(show).not.toHaveBeenCalled();
    tl.dispose();
  });
});

describe('timeline with big selections', () => {
  it('keeps only the clips in view in the page when many are selected, and still drags them all', () => {
    const p = fixture();
    const titles = Array.from({ length: 300 }, (_, i) => clip('text', i, 1));
    for (const c of titles) T.addClip(p, c, { ripple: false });
    const { store, tl, tracks, node, pointer } = mountTimeline(p);
    store.setToggle('snap', false);
    store.select(titles.map((c) => c.id));
    tl.render();
    const count = () => tl.el.querySelectorAll('.tl-clip').length;
    expect(count()).toBeLessThan(60);
    const x0 = 16 + 10;
    pointer(node(titles[0].id), 'pointerdown', x0);
    pointer(tracks, 'pointermove', x0 + tl.pps); // 1 s to the right
    // While dragged, the off-screen ones are there to move into view with the drag.
    expect(count()).toBe(300);
    expect(node(titles[299].id).classList.contains('dragging')).toBe(true);
    pointer(tracks, 'pointerup', x0 + tl.pps);
    expect(titles.map((c) => T.findClip(store.project, c.id).clip.start)).toEqual(titles.map((_, i) => s(i + 1)));
    tl.render();
    expect(count()).toBeLessThan(60);
    tl.dispose();
  });
});

describe('timeline on phones', () => {
  it('zoom to fit keeps the playhead where it is when scrolling seeks', () => {
    const p = fixture();
    onMain(p, clip('video', 0, 10), clip('video', 10, 10));
    const { store, tl, scroller } = mountTimeline(p);
    tl.setCentered(true);
    store.seek(s(12.5));
    scroller.dispatchEvent(new Event('scroll'));
    tl.zoomBy(3);
    scroller.dispatchEvent(new Event('scroll'));
    expect(store.time).toBe(s(12.5));
    tl.zoomToFit();
    scroller.dispatchEvent(new Event('scroll'));
    expect(store.time).toBe(s(12.5));
    tl.dispose();
  });
});

describe('scrubbing the ruler', () => {
  it('snaps to clip edges, with Alt flipping snapping either way', () => {
    const p = fixture();
    onMain(p, clip('video', 0, 2), clip('video', 2, 2));
    const { store, tl } = mountTimeline(p);
    const ruler = tl.el.querySelector('.tl-ruler');
    const near = 16 + 2 * tl.pps + 3; // 3 px past the cut at 2 s
    const scrub = (altKey) => {
      ruler.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: near, pointerId: 1, button: 0, altKey }));
      ruler.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: near, pointerId: 1 }));
      return store.time;
    };
    expect(scrub(false)).toBe(s(2));
    expect(scrub(true)).not.toBe(s(2));
    store.setToggle('snap', false);
    expect(scrub(false)).not.toBe(s(2));
    expect(scrub(true)).toBe(s(2));
    tl.dispose();
  });

  it('auto-scrolls forward and backward when holding the playhead at the timeline edges with progressive speed', () => {
    vi.useFakeTimers();
    try {
      const p = fixture();
      onMain(p, clip('video', 0, 60));
      const { store, tl, scroller, contentAt, pointer } = mountTimeline(p);
      // Viewport from x=0..600, header=0 in jsdom, scrollable up to 3000px.
      scroller.getBoundingClientRect = () => ({ left: 0, top: 0, right: 600, bottom: 400, width: 600, height: 400, x: 0, y: 0 });
      Object.defineProperty(scroller, 'clientWidth', { configurable: true, value: 600 });
      Object.defineProperty(scroller, 'scrollWidth', { configurable: true, value: 3000 });
      let sl = 0;
      Object.defineProperty(scroller, 'scrollLeft', {
        configurable: true,
        get: () => sl,
        set: (v) => {
          sl = Math.max(0, Math.min(2400, v));
          contentAt(-sl);
        },
      });

      const cap = tl.el.querySelector('.tl-playhead-cap');
      // Drag to 5px inside right edge (d = 15)
      pointer(cap, 'pointerdown', 300);
      pointer(cap, 'pointermove', 595);
      vi.advanceTimersByTime(160);
      const gentleScroll = sl;
      const gentleTime = store.time;
      expect(gentleScroll).toBeGreaterThan(0);
      expect(gentleTime).toBeGreaterThan(s(5));

      // Push 50px past the right edge -> faster progressive scroll
      pointer(cap, 'pointermove', 650);
      const beforeFast = sl;
      vi.advanceTimersByTime(160);
      const fastDelta = sl - beforeFast;
      expect(fastDelta).toBeGreaterThan(gentleScroll);

      // Drag to left edge -> scrolls backward
      const beforeBack = sl;
      const timeBeforeBack = store.time;
      pointer(cap, 'pointermove', 5);
      vi.advanceTimersByTime(160);
      expect(sl).toBeLessThan(beforeBack);
      expect(store.time).toBeLessThan(timeBeforeBack);

      // Releasing stops auto-scroll
      pointer(cap, 'pointerup', 5);
      const afterUp = sl;
      vi.advanceTimersByTime(160);
      expect(sl).toBe(afterUp);
      tl.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('pauses snapping while actively edge-scrolling and resumes when pulled back', () => {
    vi.useFakeTimers();
    try {
      const p = fixture();
      onMain(p, clip('video', 0, 12), clip('video', 12, 10));
      const { store, tl, scroller, contentAt, pointer } = mountTimeline(p);
      scroller.getBoundingClientRect = () => ({ left: 0, top: 0, right: 600, bottom: 400, width: 600, height: 400, x: 0, y: 0 });
      Object.defineProperty(scroller, 'clientWidth', { configurable: true, value: 600 });
      Object.defineProperty(scroller, 'scrollWidth', { configurable: true, value: 3000 });
      let sl = 0;
      Object.defineProperty(scroller, 'scrollLeft', {
        configurable: true,
        get: () => sl,
        set: (v) => {
          sl = Math.max(0, Math.min(2400, v));
          contentAt(-sl);
        },
      });

      const ruler = tl.el.querySelector('.tl-ruler');
      // Place cut at 12s at x = 500 (outside the 20px edge zone)
      const cutX = 16 + 12 * tl.pps;
      sl = Math.max(0, cutX - 500);
      contentAt(-sl);

      // Drag inside right edge zone -> edge-scrolling is active and snap is paused
      pointer(ruler, 'pointerdown', 500);
      pointer(ruler, 'pointermove', 592);
      expect(store.time).toBeGreaterThan(s(12));

      // Pull back out of the edge zone near the cut (2px past 12s) -> snap resumes
      const nearCutInView = cutX - sl + 2;
      pointer(ruler, 'pointermove', nearCutInView);
      expect(store.time).toBe(s(12));

      pointer(ruler, 'pointerup', nearCutInView);
      tl.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('timeline keyboard focus', () => {
  it('stays in the timeline when the focused clip is deleted or undone away', () => {
    const p = fixture();
    const [a, b, c] = onMain(p, clip('video', 0, 2), clip('video', 2, 2), clip('video', 4, 2));
    const t = clip('text', 0, 1);
    T.addClip(p, t, { ripple: false });
    const { store, ctx, tl, node } = mountTimeline(p);
    store.select(b.id);
    tl.render();
    node(b.id).focus();
    ctx.actions.deleteSelected();
    tl.render();
    // The clip now in its place on the base track.
    expect(document.activeElement).toBe(node(c.id));
    // Deleting the only clip of a track (the track goes too) moves focus to the base track.
    store.select(t.id);
    tl.render();
    node(t.id).focus();
    ctx.actions.deleteSelected();
    tl.render();
    expect(document.activeElement?.dataset.id).toBe(a.id);
    tl.dispose();
  });
});

describe('the ruler', () => {
  it('starts the first time label clear of the playhead handle resting on 0', () => {
    const texts = [];
    const g = new Proxy({ fillText: (t, x) => texts.push([t, x]), measureText: () => ({ width: 10 }) }, { get: (o, k) => o[k] ?? (() => {}), set: () => true });
    const canvas = { clientHeight: 26, width: 0, height: 0, style: {}, getContext: () => g };
    const colors = { major: '#888', minor: '#444', text: '#888', marker: '#f5b83d' };
    drawRuler(canvas, { scrollLeft: 0, width: 400, pps: 100, pad: 16, fps: 30, colors, startLabelX: 10 });
    expect(texts[0]).toEqual(['00:00', 16 + 0.5 + 10]);
    // The others sit just after their tick, as before.
    expect(texts[1][1]).toBe(16 + 100 + 0.5 + 3);
  });
});

describe('spoken names', () => {
  it('start with the text shown on the clip and the Cover button', () => {
    const p = fixture();
    const [a] = onMain(p, clip('video', 0, 2, { speed: 0.5 }), clip('image', 2, 2));
    const { tl, node } = mountTimeline(p);
    const shown = (el) => el.textContent.replace(/\s+/g, ' ').trim();
    expect(shown(node(a.id))).toMatch(/^vid 00:00:02:00 0\.5x$/);
    for (const el of tl.el.querySelectorAll('.tl-clip, .tl-cover')) expect(el.getAttribute('aria-label').startsWith(shown(el))).toBe(true);
    tl.dispose();
  });
});

describe('timeline lanes', () => {
  it('are named like their track headers, renamed tracks included', () => {
    const p = fixture();
    onMain(p, clip('video', 0, 2));
    T.addClip(p, clip('text', 0, 1), { ripple: false });
    const { store, tl } = mountTimeline(p);
    const lanes = () => [...tl.el.querySelectorAll('.tl-lane')].map((l) => l.getAttribute('aria-label'));
    expect(lanes()).toEqual(['Text track 1', 'Base track']);
    store.update('Rename track', (pp) => T.renameTrack(pp, pp.tracks[0].id, 'Titles'), { structural: false });
    tl.render();
    expect(lanes()).toEqual(['Titles', 'Base track']);
    expect(tl.el.querySelector('.tl-header').getAttribute('aria-label')).toBe('Titles');
    tl.dispose();
  });
});

describe('timeline drops', () => {
  it('undoes media dropped above the tracks without leaving its new track behind', () => {
    const p = fixture();
    onMain(p, clip('video', 0, 2));
    const { store, tl } = mountTimeline(p);
    const before = store.project.tracks.length;
    const steps = store.history.undoStack.length;
    // Above the first row: a new overlay track there.
    tl.dropPayload(JSON.stringify({ kind: 'asset', assetId: 'img' }), { start: 0, y: 2 });
    expect(store.project.tracks.length).toBe(before + 1);
    expect(store.project.tracks[0].clips).toHaveLength(1);
    expect(store.history.undoStack.length).toBe(steps + 1);
    store.undo();
    expect(store.project.tracks.length).toBe(before);
    store.redo();
    expect(store.project.tracks[0].clips).toHaveLength(1);
    tl.dispose();
  });
});

describe('dropping files from the desktop', () => {
  it('puts them on the timeline one after another as one undo step', async () => {
    const p = fixture();
    const { store, ctx, tl, content } = mountTimeline(p);
    let n = 0;
    ctx.library = { importFile: async (file) => ({ id: `f${n++}`, kind: 'image', name: file.name, width: 100, height: 100 }) };
    const drop = new Event('drop', { bubbles: true, cancelable: true });
    Object.assign(drop, { clientX: 16, clientY: 60 });
    drop.dataTransfer = { files: [new File(['x'], 'a.png'), new File(['y'], 'b.png')], getData: () => '' };
    content.dispatchEvent(drop);
    await vi.waitFor(() => expect(T.allClips(store.project)).toHaveLength(2));
    const [a, b] = T.mainTrack(store.project).clips;
    expect(b.start).toBe(T.clipEnd(a));
    store.undo();
    expect(T.allClips(store.project)).toHaveLength(0);
    tl.dispose();
  });
});

describe('the first clip of a project', () => {
  it('names its one undo step on the Undo button, the matched frame rate included', () => {
    const p = fixture();
    p.settings.ratio = 'original';
    p.assets.vid.fps = 25;
    const { store, ctx, tl } = mountTimeline(p);
    ctx.actions.addAsset(p.assets.vid);
    expect(store.project.settings.fps).toBe(25);
    expect(store.history.undoStack.map((e) => e.label)).toEqual(['Add vid']);
    expect(tl.el.querySelector('[data-cmd=undo]').getAttribute('data-tip')).toBe('Undo Add vid');
    store.undo();
    expect(T.allClips(store.project)).toHaveLength(0);
    expect(store.project.settings.fps).not.toBe(25);
    tl.dispose();
  });
});

describe('adding several media files', () => {
  it('is one undo step even when the history is full', () => {
    const p = fixture();
    const { store, ctx, tl } = mountTimeline(p);
    for (let i = 0; i < store.history.limit + 5; i++) store.update('Rename', (pp) => void (pp.name = `n${i}`), { structural: false });
    ctx.actions.addAssets([p.assets.vid, p.assets.silent, p.assets.img]);
    expect(T.allClips(store.project)).toHaveLength(3);
    expect(store.history.undoLabel).toBe('Add 3 clips');
    store.undo();
    expect(T.allClips(store.project)).toHaveLength(0);
    tl.dispose();
  });
});

describe('timeline keyboard focus with Shift+Tab', () => {
  it('lets Shift+Tab leave a clip instead of sending focus back into the timeline', () => {
    const p = fixture();
    const [a] = onMain(p, clip('video', 0, 2), clip('video', 2, 2));
    const { tracks, node } = mountTimeline(p);
    // Tabbing in moves focus to a clip.
    tracks.focus();
    expect(document.activeElement).toBe(node(a.id));
    // Shift+Tab from the clip reaches the tracks group first: it stays there, so the next one leaves.
    tracks.focus();
    expect(document.activeElement).toBe(tracks);
  });
});

describe('track header buttons', () => {
  it('keep keyboard focus when pressing one rebuilds the headers', () => {
    const p = fixture();
    onMain(p, clip('video', 0, 2));
    const { store, tl } = mountTimeline(p);
    const lock = () => tl.el.querySelector('.tl-header button[data-act="locked"]');
    const first = lock();
    first.focus();
    first.click();
    tl.render();
    expect(store.project.tracks[0].locked).toBe(true);
    expect(first.isConnected).toBe(false);
    expect(document.activeElement).toBe(lock());
    expect(lock().getAttribute('aria-label')).toMatch(/^Unlock/);
    tl.dispose();
  });
});

describe('touch drags', () => {
  it('move a grouped clip together with its group, though a finger selects one clip', async () => {
    const p = fixture();
    onMain(p, clip('video', 0, 6));
    const [a, b] = [clip('text', 0, 1), clip('sticker', 1, 1)];
    T.addClip(p, a, { ripple: false });
    T.addClip(p, b, { ripple: false });
    T.groupClips(p, [a.id, b.id]);
    const { store, tl, tracks, node } = mountTimeline(p);
    store.setToggle('snap', false);
    tracks.setPointerCapture = () => {};
    const touch = (target, type, x) => target.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: x, clientY: 0, pointerId: 7, pointerType: 'touch', button: 0, buttons: type === 'pointerup' ? 0 : 1, isPrimary: true }));
    const x0 = 16 + 10;
    touch(node(a.id), 'pointerdown', x0);
    await new Promise((r) => setTimeout(r, 400));
    expect([...store.selection]).toEqual([a.id]);
    touch(tracks, 'pointermove', x0 + 2 * tl.pps);
    touch(tracks, 'pointerup', x0 + 2 * tl.pps);
    const start = (id) => T.findClip(store.project, id).clip.start;
    expect(start(a.id)).toBe(s(2));
    expect(start(b.id)).toBe(s(3));
    tl.dispose();
  });
});

describe('cutout clip status bar', () => {
  it('renders pending, analyzing %, and ready states in place without rebuilding the clip node', async () => {
    clearCutoutProgress();
    const p = fixture();
    const [a] = onMain(p, clip('video', 0, 2));
    a.assetId = 'asset-cut';
    p.assets['asset-cut'] = { id: 'asset-cut', fingerprint: 'fp-cut', kind: 'video', name: 'talk.mp4', duration: s(2), width: 1080, height: 1920, fps: 30, hasVideo: true };
    const { store, tl, node } = mountTimeline(p);

    const clipNodeBefore = node(a.id);
    const bar = () => clipNodeBefore.querySelector('.clip-cutout-bar');
    expect(bar().hidden).toBe(true);

    // Enable cutout -> neutral pending bar.
    store.update('Enable cutout', (proj) => {
      T.findClip(proj, a.id).clip.cutout = { feather: 12, shrink: 0, smooth: 30 };
    });
    tl.render();
    expect(node(a.id)).toBe(clipNodeBefore);
    expect(bar().hidden).toBe(false);
    expect(bar().dataset.state).toBe('pending');
    expect(bar().title).toMatch(/pending/i);

    // Analyzing 42% -> blue fill updated in place.
    setCutoutProgress(p.assets['asset-cut'], { done: 25, total: 60 });
    await Promise.resolve();
    expect(node(a.id)).toBe(clipNodeBefore);
    expect(bar().dataset.state).toBe('analyzing');
    expect(bar().querySelector('.clip-cutout-fill').style.width).toBe('42%');
    expect(bar().title).toContain('42%');
    expect(bar().title).toContain('(25/60)');

    // Ready -> solid green bar updated in place.
    setCutoutProgress(p.assets['asset-cut'], { done: 60, total: 60 });
    await Promise.resolve();
    expect(node(a.id)).toBe(clipNodeBefore);
    expect(bar().dataset.state).toBe('ready');
    expect(bar().querySelector('.clip-cutout-fill').style.width).toBe('100%');
    expect(bar().title).toMatch(/ready/i);
    expect(bar().title).toContain('30 fps');

    // Trimmed clip range uses exact canonical matte frames inside [in..out].
    store.update('Trim cutout clip', (proj) => {
      const c = T.findClip(proj, a.id).clip;
      c.in = s(1);
      c.duration = s(1);
    });
    const partialFrames = new Set([30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44]); // 15/30 = 50%
    setCutoutProgress(p.assets['asset-cut'], { done: partialFrames.size, total: 60, cachedFrames: partialFrames });
    tl.render();
    await Promise.resolve();
    expect(bar().dataset.state).toBe('analyzing');
    expect(bar().querySelector('.clip-cutout-fill').style.width).toBe('50%');
    expect(bar().title).toContain('50%');
    expect(bar().title).toContain('(15/30)');

    clearCutoutProgress();
    tl.dispose();
  });
});

describe('Wave 2 timeline regressions', () => {
  it('does not record an empty Move clip undo step when a dragged clip snaps back to its origin', () => {
    const p = fixture();
    const [v] = onMain(p, clip('video', 0, 2));
    const { store, tl, tracks, node, pointer } = mountTimeline(p);
    store.setToggle('snap', true);
    store.setToggle('ripple', false);
    const steps = store.history.undoStack.length;
    const x0 = 16 + 10;
    pointer(node(v.id), 'pointerdown', x0, 50);
    pointer(tracks, 'pointermove', x0 + 5, 50); // past 3px threshold, still within 8px snap to 0
    pointer(tracks, 'pointerup', x0 + 5, 50);
    expect(T.findClip(store.project, v.id).clip.start).toBe(0);
    expect(store.history.undoStack.length).toBe(steps);
    tl.dispose();
  });

  it('clamps timeline keyframe drag after snapToFrame for off-frame clips', () => {
    const p = fixture();
    p.settings.fps = 30;
    const offStart = 10_000; // between frames at 30 fps (frame ~33333us)
    const [v] = onMain(p, clip('video', 0, 1, { start: offStart, duration: 500_000, keyframes: { opacity: [{ t: 0, v: 1, ease: 'linear' }, { t: 500_000, v: 0, ease: 'linear' }] } }));
    const { store, tl, tracks, node, pointer } = mountTimeline(p);
    store.select(v.id);
    tl.render();
    const dots = node(v.id).querySelectorAll('.kf-dot');
    const firstDot = dots[0];
    pointer(firstDot, 'pointerdown', 16 + (offStart / 1e6) * tl.pps);
    pointer(tracks, 'pointermove', 16 + (offStart / 1e6) * tl.pps - 20);
    pointer(tracks, 'pointerup', 16 + (offStart / 1e6) * tl.pps - 20);
    const keys = T.findClip(store.project, v.id).clip.keyframes.opacity;
    expect(keys.every((k) => k.t >= 0 && k.t <= 500_000)).toBe(true);
    tl.dispose();
  });

  it('keeps marker drag atomic, accounts for scroll, shows snapLine, and cancels cleanly', () => {
    const p = fixture();
    onMain(p, clip('video', 0, 4), clip('video', 4, 4));
    p.markers = [{ id: 'm1', time: s(1), color: '#f5b83d', label: 'Beat' }];
    const { store, tl, contentAt, pointer } = mountTimeline(p);
    store.setToggle('snap', true);
    const ruler = tl.el.querySelector('.tl-ruler');
    const snapLine = tl.el.querySelector('.tl-snap-line');
    const pps = tl.pps;
    const x0 = 16 + 1 * pps;
    // Start dragging m1, then scroll right by 2s and move near the 4s cut
    pointer(ruler, 'pointerdown', x0);
    contentAt(-2 * pps);
    pointer(ruler, 'pointermove', 16 + 2 * pps + 3);
    // Project marker must NOT be mutated during drag
    expect(store.project.markers[0].time).toBe(s(1));
    expect(snapLine.hidden).toBe(false);
    // Cancel leaves marker untouched
    pointer(ruler, 'pointercancel', 16 + 2 * pps + 3);
    expect(store.project.markers[0].time).toBe(s(1));
    expect(snapLine.hidden).toBe(true);

    // Drag again and commit on pointerup
    contentAt(0);
    pointer(ruler, 'pointerdown', x0);
    contentAt(-2 * pps);
    pointer(ruler, 'pointermove', 16 + 2 * pps + 3);
    expect(store.project.markers[0].time).toBe(s(1));
    pointer(ruler, 'pointerup', 16 + 2 * pps + 3);
    expect(store.project.markers[0].time).toBe(s(4));
    expect(snapLine.hidden).toBe(true);
    tl.dispose();
  });

  it('rolls back the empty track and undo/redo entry when asset drop onto a new track fails', () => {
    const p = fixture();
    onMain(p, clip('video', 0, 2));
    const { store, ctx, tl } = mountTimeline(p);
    // Seed a redo entry to confirm failed drop doesn't destroy it
    store.update('Rename', (proj) => void (proj.name = 'Temp'), { structural: false });
    store.undo();
    const tracksBefore = store.project.tracks.length;
    const undoBefore = store.history.undoStack.length;
    const redoBefore = store.history.redoStack.map((e) => e.label);

    vi.spyOn(ctx.actions, 'addAsset').mockReturnValue(null);
    tl.dropPayload(JSON.stringify({ kind: 'asset', assetId: 'img' }), { start: 0, y: 2 });

    expect(store.project.tracks.length).toBe(tracksBefore);
    expect(store.history.undoStack.length).toBe(undoBefore);
    expect(store.history.redoStack.map((e) => e.label)).toEqual(redoBefore);
    tl.dispose();
  });

  it('throttles marquee selection via rAF, flushes on pointerup, and snaps click-seek', () => {
    const p = fixture();
    const [a, b] = onMain(p, clip('video', 0, 2), clip('video', 2, 2));
    const { store, tl, tracks, pointer } = mountTimeline(p);
    const selectSpy = vi.spyOn(store, 'select');
    const pps = tl.pps;
    // Drag marquee across both clips with many pointermove events
    pointer(tracks, 'pointerdown', 16 + 10, 200);
    for (let dx = 10; dx <= 3 * pps; dx += 5) {
      pointer(tracks, 'pointermove', 16 + 10 + dx, 10);
    }
    expect(selectSpy.mock.calls.length).toBe(0); // throttled until rAF
    pointer(tracks, 'pointerup', 16 + 10 + 3 * pps, 10);
    expect(new Set(store.selectedIds)).toEqual(new Set([a.id, b.id]));

    // Click empty space near 2s cut snaps seek to 2s
    store.setToggle('snap', true);
    pointer(tracks, 'pointerdown', 16 + 2 * pps + 3, 200);
    pointer(tracks, 'pointerup', 16 + 2 * pps + 3, 200);
    expect(store.time).toBe(s(2));
    tl.dispose();
  });

  it('clamps trim preview transform, player preview time, and tooltip to >= 0 on rippled main stills', () => {
    const p = fixture();
    const [img] = onMain(p, clip('image', 0, 2));
    const { store, ctx, tl, tracks, node, pointer } = mountTimeline(p);
    const setPreview = vi.spyOn(ctx.player, 'setPreview');
    store.setToggle('ripple', true);
    store.setToggle('snap', false);
    const edge = node(img.id).querySelector('.clip-trim.l');
    pointer(edge, 'pointerdown', 16);
    pointer(tracks, 'pointermove', 16 - 2 * tl.pps);
    const tip = tl.el.querySelector('.tl-tip');
    expect(node(img.id).style.transform).toBe('translateX(16px)');
    expect(tip.textContent).not.toMatch(/-\d/);
    expect(setPreview.mock.calls.at(-1)?.[0]).toBe(0);
    pointer(tracks, 'pointerup', 16 - 2 * tl.pps);
    tl.dispose();
  });

  it('shows snapLine during ruler scrub and highlights target track with snapped insertLine on dragover', () => {
    const p = fixture();
    const [a] = onMain(p, clip('video', 0, 2), clip('video', 2, 2));
    const { store, tl, content } = mountTimeline(p);
    store.setToggle('snap', true);
    const ruler = tl.el.querySelector('.tl-ruler');
    const snapLine = tl.el.querySelector('.tl-snap-line');
    const insertLine = tl.el.querySelector('.tl-insert-line');
    const nearCut = 16 + 2 * tl.pps + 3;

    ruler.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: nearCut, pointerId: 1, button: 0 }));
    expect(snapLine.hidden).toBe(false);
    expect(snapLine.style.transform).toBe(`translateX(${16 + 2 * tl.pps}px)`);
    ruler.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: nearCut, pointerId: 1 }));
    expect(snapLine.hidden).toBe(true);

    const dragOver = new Event('dragover', { bubbles: true, cancelable: true });
    Object.assign(dragOver, { clientX: nearCut, clientY: 50, dataTransfer: { types: ['application/x-video-studio'], dropEffect: '' } });
    content.dispatchEvent(dragOver);
    expect(snapLine.hidden).toBe(false);
    expect(insertLine.hidden).toBe(false);
    expect(insertLine.style.transform).toBe(`translateX(${16 + 2 * tl.pps}px)`);
    expect(tl.el.querySelector(`.tl-lane[data-track="${T.findClip(store.project, a.id).track.id}"]`).classList.contains('drop-target')).toBe(true);

    const dragLeave = new Event('dragleave', { bubbles: true });
    Object.defineProperty(dragLeave, 'relatedTarget', { value: document.body });
    content.dispatchEvent(dragLeave);
    expect(snapLine.hidden).toBe(true);
    expect(insertLine.hidden).toBe(true);
    expect(tl.el.querySelector('.tl-lane.drop-target')).toBe(null);
    tl.dispose();
  });

  it('updates clip badge signature when clip.freeze toggles', () => {
    const p = fixture();
    const [v] = onMain(p, clip('video', 0, 2));
    const { store, tl, node } = mountTimeline(p);
    expect(node(v.id).querySelectorAll('.badge').length).toBe(0);
    store.update('Freeze', (proj) => {
      T.findClip(proj, v.id).clip.freeze = true;
    });
    tl.render();
    expect(node(v.id).querySelectorAll('.badge').length).toBe(1);
    tl.dispose();
  });

  it('invalidates only matching asset canvases on thumb/peaks events and tracks speedCurve/beats/pictureSize changes', async () => {
    const listeners = new Map();
    const media = {
      on: (evt, fn) => {
        if (!listeners.has(evt)) listeners.set(evt, new Set());
        listeners.get(evt).add(fn);
        return () => listeners.get(evt).delete(fn);
      },
      thumb: () => null,
      peaksNow: () => ({ rate: 10, max: 1, data: new Float32Array(100) }),
      peaks() {},
    };
    const p = fixture();
    p.assets.a1 = { id: 'a1', hash: 'h1', kind: 'video', name: 'a1', duration: s(5), width: 100, height: 100 };
    p.assets.a2 = { id: 'a2', hash: 'h2', kind: 'video', name: 'a2', duration: s(5), width: 100, height: 100 };
    const [c1] = onMain(p, clip('video', 0, 2, { assetId: 'a1' }));
    const c2 = clip('video', 0, 2, { assetId: 'a2' });
    T.addClip(p, c2, { ripple: false });
    const store = new EditorStore(p);
    const { createTimelineCanvases } = await import('../src/ui/timeline/timeline-canvases.js');
    const el = document.createElement('div');
    const scroller = { scrollLeft: 0, clientWidth: 600 };
    const mkEntry = (id) => {
      const node = document.createElement('div');
      document.body.append(node);
      const cv = document.createElement('canvas');
      cv.getContext = () => ({ setTransform() {}, clearRect() {}, save() {}, restore() {}, beginPath() {}, rect() {}, clip() {}, drawImage() {}, fillRect() {} });
      return { node, cv };
    };
    const clipEls = new Map([[c1.id, mkEntry(c1.id)], [c2.id, mkEntry(c2.id)]]);
    const canvases = createTimelineCanvases({
      el,
      scroller,
      store,
      media,
      getRows: () => p.tracks.map((track, i) => ({ track, y: i * 50, h: 50 })),
      getClipEls: () => clipEls,
      getPps: () => 40,
      timeToX: (t) => 16 + (t / 1e6) * 40,
    });
    const flush = () => new Promise((r) => requestAnimationFrame(r));
    canvases.queueCanvases();
    await flush();
    const sig1 = clipEls.get(c1.id)._cvSig;
    const sig2 = clipEls.get(c2.id)._cvSig;
    expect(sig1).toBeTruthy();
    expect(sig2).toBeTruthy();

    // Targeted thumb event for h1 only invalidates c1, not c2
    for (const fn of listeners.get('thumb')) fn({ hash: 'h1' });
    await flush();
    expect(clipEls.get(c1.id)._cvSig).not.toBe(sig1);
    expect(clipEls.get(c2.id)._cvSig).toBe(sig2);

    // speedCurve shape change invalidates c1 even with same mean speed
    const prevCurveSig = clipEls.get(c1.id)._cvSig;
    c1.speedCurve = [{ t: 0, s: 1 }, { t: 0.5, s: 2 }, { t: 1, s: 1 }];
    canvases.queueCanvases();
    await flush();
    expect(clipEls.get(c1.id)._cvSig).not.toBe(prevCurveSig);

    // pictureSize change invalidates c1
    const prevPicSig = clipEls.get(c1.id)._cvSig;
    c1.pictureSize = { width: 50, height: 100 };
    canvases.queueCanvases();
    await flush();
    expect(clipEls.get(c1.id)._cvSig).not.toBe(prevPicSig);

    // beat position change with same length invalidates c1
    c1.beats = [s(0.5), s(1.0)];
    canvases.queueCanvases();
    await flush();
    const prevBeatSig = clipEls.get(c1.id)._cvSig;
    c1.beats = [s(0.6), s(1.0)];
    canvases.queueCanvases();
    await flush();
    expect(clipEls.get(c1.id)._cvSig).not.toBe(prevBeatSig);

    canvases.dispose();
  });

  it('auto-scrolls vertically when dragging a clip near top/bottom edges of a scrollable timeline', () => {
    vi.useFakeTimers();
    try {
      const p = fixture();
      const [v] = onMain(p, clip('video', 0, 2));
      const { tl, tracks, scroller, node, pointer } = mountTimeline(p);
      scroller.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 200, width: 800, height: 200, x: 0, y: 0 });
      Object.defineProperty(scroller, 'clientWidth', { configurable: true, value: 800 });
      Object.defineProperty(scroller, 'scrollWidth', { configurable: true, value: 800 });
      Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 200 });
      Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 600 });
      let st = 0;
      Object.defineProperty(scroller, 'scrollTop', {
        configurable: true,
        get: () => st,
        set: (val) => {
          st = Math.max(0, Math.min(400, val));
        },
      });
      pointer(node(v.id), 'pointerdown', 120, 50);
      pointer(tracks, 'pointermove', 120, 196);
      vi.advanceTimersByTime(160);
      expect(st).toBeGreaterThan(0);
      pointer(tracks, 'pointerup', 120, 196);
      tl.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('timeline arrow keys step the playhead', () => {
  it('steps playhead frame-by-frame on Left/Right and 10 frames on Shift+Left/Right even with a clip focused, pausing playback', () => {
    const p = fixture();
    const [a, b] = onMain(p, clip('video', 0, 2), clip('video', 2, 2));
    const { store, tl, tracks, node, ctx } = mountTimeline(p);
    ctx.player.playing = true;
    ctx.player.pause = vi.fn(() => { ctx.player.playing = false; });
    node(a.id).focus();
    store.select(a.id);

    const key = (target, k, opts = {}) => {
      const ev = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...opts });
      target.dispatchEvent(ev);
      return ev;
    };

    key(node(a.id), 'ArrowRight');
    expect(ctx.player.pause).toHaveBeenCalledTimes(1);
    expect(store.time).toBe(33_333);
    expect(store.selection.has(a.id)).toBe(true);

    key(node(a.id), 'ArrowRight');
    expect(store.time).toBe(66_667);

    key(node(a.id), 'ArrowRight', { shiftKey: true });
    expect(store.time).toBe(400_000);

    key(node(a.id), 'ArrowLeft');
    expect(store.time).toBe(366_667);

    key(node(a.id), 'ArrowLeft', { shiftKey: true });
    expect(store.time).toBe(33_333);

    // Ctrl+ArrowRight still moves clip selection along the track
    key(node(a.id), 'ArrowRight', { ctrlKey: true });
    expect(store.selection.has(b.id)).toBe(true);
    expect(store.time).toBe(33_333);

    // Ruler Arrow keys also step on the exact whole-microsecond frame grid
    const ruler = tl.el.querySelector('.tl-ruler');
    store.seek(0);
    key(ruler, 'ArrowRight');
    expect(store.time).toBe(33_333);
    key(ruler, 'ArrowRight');
    expect(store.time).toBe(66_667);
    key(ruler, 'ArrowLeft');
    expect(store.time).toBe(33_333);

    // Works when focus is on tracks container itself
    tracks.focus();
    key(tracks, 'ArrowRight');
    expect(store.time).toBe(66_667);
    tl.dispose();
  });

  it('reveals the playhead when stepping off the right or left edge of the timeline view', () => {
    const p = fixture();
    onMain(p, clip('video', 0, 20));
    const { store, tl, scroller, node } = mountTimeline(p);
    Object.defineProperty(scroller, 'clientWidth', { configurable: true, value: 300 });
    Object.defineProperty(tl.el.querySelector('.tl-headers'), 'offsetWidth', { configurable: true, value: 98 });
    let sl = 0;
    Object.defineProperty(scroller, 'scrollLeft', {
      configurable: true,
      get: () => sl,
      set: (v) => { sl = v; },
    });
    store.seek(0);
    // Ensure zoomed in enough that stepping 6.7s crosses the right edge of the 202px viewport.
    while (tl.pps < 40) tl.zoomBy(2);
    const firstClip = tl.el.querySelector('.tl-clip');
    firstClip.focus();
    for (let i = 0; i < 20; i++) {
      firstClip.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', shiftKey: true, bubbles: true, cancelable: true }));
    }
    expect(store.time).toBeGreaterThan(5_000_000);
    expect(sl).toBeGreaterThan(0);
    // Stepping back to 0 pulls scrollLeft back left
    tl.el.querySelector('.tl-ruler').dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
    expect(store.time).toBe(0);
    expect(sl).toBe(0);
    tl.dispose();
  });
});


