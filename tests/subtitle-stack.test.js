import { describe, it, expect } from 'vitest';
import { createProject, makeTrack, makeClip } from '../src/model/project.js';
import { EditorStore } from '../src/model/store.js';
import { findClip, trackFree } from '../src/model/timeline.js';
import { STACKED_REVEAL_PRESET, applyStackedReveal, estimateLineCount } from '../src/model/subtitle-stack.js';

function makeVerticalProject(tracks) {
  const project = createProject({ name: 'Test 9:16', ratio: '9:16' });
  project.tracks = [...tracks, makeTrack('video', { main: true })];
  return project;
}

function textClip(id, text, startSec, durSec, extra = {}) {
  return makeClip('text', {
    id,
    text,
    start: Math.round(startSec * 1e6),
    duration: Math.round(durSec * 1e6),
    ...extra,
  });
}

function trackIndexOf(project, clipId) {
  return project.tracks.findIndex((t) => t.clips.some((c) => c.id === clipId));
}

function assertNoTrackOverlaps(project) {
  for (const track of project.tracks) {
    const sorted = [...track.clips].sort((a, b) => a.start - b.start);
    for (let i = 1; i < sorted.length; i++) {
      const prev = sorted[i - 1];
      const cur = sorted[i];
      expect(prev.start + prev.duration).toBeLessThanOrEqual(cur.start + 1);
    }
  }
}

describe('STACKED_REVEAL_PRESET', () => {
  it('matches Project 18 copy ground-truth defaults', () => {
    expect(STACKED_REVEAL_PRESET).toEqual({
      id: 'stacked-reveal',
      label: 'Stacked reveal',
      font: 'Doran',
      weight: 900,
      size: 109,
      lineHeight: 1.2,
      align: 'center',
      animInId: 'rise-in',
      animInDuration: 500_000,
      animOutId: 'slide-right-out',
      animOutDuration: 500_000,
    });
  });
});

describe('applyStackedReveal', () => {
  it.each([
    [
      '2 clips',
      [
        ['c1', 'سلام', 0.5, 0.8],
        ['c2', 'دنیا', 1.3, 1.2],
      ],
    ],
    [
      '3 clips',
      [
        ['c1', 'ما', 0.4, 0.5],
        ['c2', 'شروع', 0.9, 0.7],
        ['c3', 'کردیم', 1.6, 1.0],
      ],
    ],
    [
      '4 clips (Project 18 copy)',
      [
        ['c1', 'ما بالاخره', 0.467324, 0.899343],
        ['c2', 'شروع به', 1.366667, 0.367742],
        ['c3', 'کــــــــــار', 1.734409, 0.385383],
        ['c4', 'کردیــــم', 2.119792, 0.960208],
      ],
    ],
  ])('stacks %s onto separate non-overlapping tracks ending together and centered vertically', (_label, defs) => {
    const clips = defs.map(([id, text, start, dur]) => textClip(id, text, start, dur));
    const originalStarts = clips.map((c) => c.start);
    const expectedGroupEnd = Math.max(...clips.map((c) => c.start + c.duration));
    const project = makeVerticalProject([makeTrack('text', { clips: [...clips] })]);

    const res = applyStackedReveal(project, clips.map((c) => c.id));

    expect(res).toEqual({
      applied: defs.length,
      tracksCreated: defs.length - 1,
      groupEnd: expectedGroupEnd,
      skippedLocked: 0,
    });
    assertNoTrackOverlaps(project);

    const trackIndices = clips.map((c) => trackIndexOf(project, c.id));
    const ys = [];
    for (let i = 0; i < clips.length; i++) {
      const c = clips[i];
      // Start preserved, all end at groupEnd.
      expect(c.start).toBe(originalStarts[i]);
      expect(c.start + c.duration).toBe(expectedGroupEnd);
      // Centered horizontally.
      expect(c.transform.x).toBe(0);
      ys.push(c.transform.y);
      // Distinct tracks, ordered visually bottom-to-top (largest array index -> smallest).
      if (i > 0) {
        expect(trackIndices[i]).toBeLessThan(trackIndices[i - 1]);
        expect(ys[i]).toBeGreaterThan(ys[i - 1]);
        // Non-overlapping vertical spacing (~0.082 * frame height on 1920px = ~158 px).
        const stepPx = (ys[i] - ys[i - 1]) * project.settings.height;
        expect(stepPx).toBeGreaterThanOrEqual(109 * 1.45 - 1);
      }
    }

    // Centered vertically around 0.
    const meanY = (ys[0] + ys[ys.length - 1]) / 2;
    expect(Math.abs(meanY)).toBeLessThan(0.001);
  });

  it('sorts chronologically with track index descending and id as tie-breakers', () => {
    const cLate = textClip('c-late', 'سوم', 2.0, 1.0);
    const cTieTop = textClip('a-top', 'دوم', 1.0, 1.0);
    const cTieBot = textClip('z-bot', 'اول', 1.0, 1.0);
    const project = makeVerticalProject([
      makeTrack('text', { clips: [cTieTop, cLate] }),
      makeTrack('text', { clips: [cTieBot] }),
    ]);

    applyStackedReveal(project, ['c-late', 'a-top', 'z-bot']);

    // Bottom-most tie clip comes first (highest visually on canvas = smallest y).
    expect(cTieBot.transform.y).toBeLessThan(cTieTop.transform.y);
    expect(cTieTop.transform.y).toBeLessThan(cLate.transform.y);
    // And bottom-most timeline track holds the first clip.
    expect(trackIndexOf(project, 'z-bot')).toBeGreaterThan(trackIndexOf(project, 'a-top'));
    expect(trackIndexOf(project, 'a-top')).toBeGreaterThan(trackIndexOf(project, 'c-late'));
  });

  it('reuses free unlocked text tracks and avoids collisions with unselected clips', () => {
    const u1 = textClip('u1', 'keep-1', 0.2, 1.2); // overlaps c1 [0.5, 3.0], NOT c2 [2.0, 3.0]
    const u2 = textClip('u2', 'keep-2', 1.0, 2.5); // overlaps both c1 and c2
    const c1 = textClip('c1', 'اول', 0.5, 1.0);
    const c2 = textClip('c2', 'دوم', 2.0, 1.0);
    const project = makeVerticalProject([
      makeTrack('text', { clips: [u2] }),
      makeTrack('text', { clips: [u1, c2] }),
      makeTrack('text', { clips: [c1] }),
    ]);

    const res = applyStackedReveal(project, ['c1', 'c2']);
    expect(res.applied).toBe(2);
    expect(res.groupEnd).toBe(3_000_000);
    assertNoTrackOverlaps(project);

    // Unselected clips stay intact.
    expect(findClip(project, 'u1')).not.toBeNull();
    expect(findClip(project, 'u2')).not.toBeNull();
    // c1 stays on the bottom text track (index 2), which is free for [0.5, 3.0].
    expect(trackIndexOf(project, 'c1')).toBe(2);
    // c2 reuses track 1 because u1 ended at 1.4s < 2.0s.
    expect(trackIndexOf(project, 'c2')).toBe(trackIndexOf(project, 'u1'));
    expect(res.tracksCreated).toBe(0);
    // Double-check c1 and c2 still strictly ordered bottom-to-top.
    expect(trackIndexOf(project, 'c1')).toBeGreaterThan(trackIndexOf(project, 'c2'));
    expect(trackFree(project.tracks[trackIndexOf(project, 'u2')], c1.start, 3_000_000)).toBe(false);
  });

  it('creates a new track when unselected clips block all existing tracks', () => {
    const u = textClip('u', 'blocker', 0.0, 4.0);
    const c1 = textClip('c1', 'اول', 0.5, 1.0);
    const c2 = textClip('c2', 'دوم', 1.5, 1.0);
    const project = makeVerticalProject([
      makeTrack('text', { clips: [u] }),
      makeTrack('text', { clips: [c1, c2] }),
    ]);

    const res = applyStackedReveal(project, ['c1', 'c2']);
    expect(res.applied).toBe(2);
    expect(res.tracksCreated).toBe(1);
    assertNoTrackOverlaps(project);
    expect(trackIndexOf(project, 'c1')).toBeGreaterThan(trackIndexOf(project, 'c2'));
    expect(trackIndexOf(project, 'c1')).not.toBe(trackIndexOf(project, 'u'));
    expect(trackIndexOf(project, 'c2')).not.toBe(trackIndexOf(project, 'u'));
  });

  it('applies typography, animations, clears animLoop & stale keyframes, preserves existing color', () => {
    const c1 = textClip('c1', 'زرد', 0.5, 1.5);
    c1.style.color = '#fff700';
    c1.style.font = 'Inter';
    c1.style.weight = 400;
    c1.style.bold = false;
    c1.style.size = 48;
    c1.style.align = 'left';
    c1.style.lineHeight = 1.0;
    c1.animLoop = { id: 'float', duration: 1_000_000 };
    c1.keyframes = {
      x: [{ t: 0, v: 0.2, ease: 'linear' }],
      y: [{ t: 0, v: 0.3, ease: 'linear' }],
      size: [{ t: 0, v: 64, ease: 'linear' }],
      opacity: [{ t: 0, v: 0.5, ease: 'linear' }],
    };
    c1.timing = {
      animIn: { duration: 1_000_000, clock: [] },
      animOut: { duration: 1_000_000, clock: [] },
      animLoop: { duration: 1_000_000, clock: [] },
    };

    const c2 = textClip('c2', 'سفید', 1.0, 1.5);
    c2.style.color = '';
    c2.keyframes = {
      x: [{ t: 0, v: 0.1, ease: 'linear' }],
      y: [{ t: 0, v: -0.1, ease: 'linear' }],
      size: [{ t: 0, v: 80, ease: 'linear' }],
    };

    const project = makeVerticalProject([makeTrack('text', { clips: [c1, c2] })]);
    applyStackedReveal(project, ['c1', 'c2']);

    for (const c of [c1, c2]) {
      expect(c.style.font).toBe('Doran');
      expect(c.style.weight).toBe(900);
      expect(c.style.bold).toBe(true);
      expect(c.style.size).toBe(109);
      expect(c.style.lineHeight).toBe(1.2);
      expect(c.style.align).toBe('center');
      expect(c.animIn).toEqual({ id: 'rise-in', duration: 500_000 });
      expect(c.animOut).toEqual({ id: 'slide-right-out', duration: 500_000 });
      expect(c.animLoop).toBeNull();
      expect(c.timing).toBeUndefined();
    }

    // Color preserved on c1, defaulted to #ffffff on c2.
    expect(c1.style.color).toBe('#fff700');
    expect(c2.style.color).toBe('#ffffff');

    // Unrelated opacity keyframe preserved on c1; empty keyframes object deleted on c2.
    expect(c1.keyframes).toEqual({ opacity: [{ t: 0, v: 0.5, ease: 'linear' }] });
    expect(c2.keyframes).toBeUndefined();
  });

  it('clamps animation durations cleanly on short clips', () => {
    const c1 = textClip('c1', 'تند', 0.0, 0.3);
    const c2 = textClip('c2', 'خیلی تند', 0.2, 0.4); // groupEnd = 0.6s -> c2 duration = 0.4s
    const project = makeVerticalProject([makeTrack('text', { clips: [c1, c2] })]);

    applyStackedReveal(project, ['c1', 'c2']);

    // c1 duration = 0.6s -> each anim clamped to 0.3s.
    expect(c1.duration).toBe(600_000);
    expect(c1.animIn.duration).toBe(300_000);
    expect(c1.animOut.duration).toBe(300_000);
    expect(c1.animIn.duration + c1.animOut.duration).toBeLessThanOrEqual(c1.duration);

    // c2 duration = 0.4s -> each anim clamped to 0.2s.
    expect(c2.duration).toBe(400_000);
    expect(c2.animIn.duration).toBe(200_000);
    expect(c2.animOut.duration).toBe(200_000);
    expect(c2.animIn.duration + c2.animOut.duration).toBeLessThanOrEqual(c2.duration);
  });

  it('accounts for multi-line (\\n) and wrapped long captions so lines never overlap', () => {
    const c1 = textClip('c1', 'خط اول\nخط دوم', 0.0, 1.0);
    const c2 = textClip('c2', 'خط سوم', 0.5, 1.0);
    const c3 = textClip('c3', 'این یک جمله بسیار طولانی است که قطعا روی عرض ۱۰۸۰ باید در چند خط شکسته شود تا روی هم نیفتد', 1.0, 1.0);
    const project = makeVerticalProject([makeTrack('text', { clips: [c1, c2, c3] })]);

    applyStackedReveal(project, ['c1', 'c2', 'c3']);

    const frameH = project.settings.height;
    const stepPx = 109 * 1.45;
    const boxW = project.settings.width * 0.9;
    const h1 = estimateLineCount(c1.text, 109, boxW) * stepPx;
    const h2 = estimateLineCount(c2.text, 109, boxW) * stepPx;
    const h3 = estimateLineCount(c3.text, 109, boxW) * stepPx;

    expect(estimateLineCount(c1.text, 109, boxW)).toBe(2);
    expect(estimateLineCount(c3.text, 109, boxW)).toBeGreaterThanOrEqual(2);

    const dist12 = (c2.transform.y - c1.transform.y) * frameH;
    const dist23 = (c3.transform.y - c2.transform.y) * frameH;
    expect(dist12).toBeGreaterThanOrEqual((h1 + h2) / 2 - 1);
    expect(dist23).toBeGreaterThanOrEqual((h2 + h3) / 2 - 1);
  });

  it('keeps large stacks clamped safely inside [-0.45, 0.45] in monotonic order', () => {
    const clips = Array.from({ length: 12 }, (_, i) => textClip(`c${i}`, `خط ${i + 1}`, i * 0.2, 0.5));
    const project = makeVerticalProject([makeTrack('text', { clips: [...clips] })]);

    applyStackedReveal(project, clips.map((c) => c.id));

    for (let i = 0; i < clips.length; i++) {
      expect(clips[i].transform.y).toBeGreaterThanOrEqual(-0.45);
      expect(clips[i].transform.y).toBeLessThanOrEqual(0.45);
      if (i > 0) expect(clips[i].transform.y).toBeGreaterThan(clips[i - 1].transform.y);
    }
  });

  it('skips locked tracks safely and returns applied: 0 with no mutations when fewer than 2 unlocked text clips are selected', () => {
    const locked1 = textClip('l1', 'قفل 1', 0.0, 1.0);
    const locked2 = textClip('l2', 'قفل 2', 1.0, 1.0);
    const free1 = textClip('f1', 'آزاد', 0.5, 1.0);
    free1.style.font = 'Inter';
    free1.transform.x = 0.25;

    const project = makeVerticalProject([
      makeTrack('text', { locked: true, clips: [locked1, locked2] }),
      makeTrack('text', { clips: [free1] }),
    ]);
    const before = structuredClone(project);

    const res = applyStackedReveal(project, ['l1', 'l2', 'f1']);
    expect(res).toEqual({ applied: 0, tracksCreated: 0, groupEnd: 0, skippedLocked: 2 });
    expect(project).toEqual(before);

    // Non-text clips are ignored too.
    const video = makeClip('video', { id: 'v1', start: 0, duration: 2_000_000 });
    project.tracks.at(-1).clips.push(video);
    const res2 = applyStackedReveal(project, ['f1', 'v1']);
    expect(res2).toEqual({ applied: 0, tracksCreated: 0, groupEnd: 0, skippedLocked: 0 });
  });

  it('applies unlocked clips even when another selected clip is on a locked track', () => {
    const locked = textClip('l1', 'قفل', 0.0, 1.0);
    const c1 = textClip('c1', 'اول', 0.5, 1.0);
    const c2 = textClip('c2', 'دوم', 1.0, 1.0);
    const project = makeVerticalProject([
      makeTrack('text', { locked: true, clips: [locked] }),
      makeTrack('text', { clips: [c1, c2] }),
    ]);

    const res = applyStackedReveal(project, ['l1', 'c1', 'c2']);
    expect(res.applied).toBe(2);
    expect(res.skippedLocked).toBe(1);
    expect(findClip(project, 'l1').clip.style.font).toBe('Inter');
    expect(findClip(project, 'c1').clip.style.font).toBe('Doran');
    expect(findClip(project, 'c2').clip.style.font).toBe('Doran');
  });

  it('supports opts.centerY override', () => {
    const c1 = textClip('c1', 'اول', 0.0, 1.0);
    const c2 = textClip('c2', 'دوم', 0.5, 1.0);
    const project = makeVerticalProject([makeTrack('text', { clips: [c1, c2] })]);

    applyStackedReveal(project, ['c1', 'c2'], { centerY: -0.2 });

    const meanY = (c1.transform.y + c2.transform.y) / 2;
    expect(meanY).toBeCloseTo(-0.2, 3);
  });

  it('is cleanly reversible in a single undo step via store.update', () => {
    const c1 = textClip('c1', 'اول', 0.5, 0.8);
    const c2 = textClip('c2', 'دوم', 1.3, 0.7);
    const c3 = textClip('c3', 'سوم', 2.0, 1.0);
    const project = makeVerticalProject([makeTrack('text', { clips: [c1, c2, c3] })]);
    const store = new EditorStore(project);
    const snapshotBefore = structuredClone(store.project);

    const res = store.update('Apply Stacked reveal preset', (p) => applyStackedReveal(p, ['c1', 'c2', 'c3']));
    expect(res.applied).toBe(3);
    expect(store.project.tracks.filter((t) => t.kind === 'text')).toHaveLength(3);
    expect(findClip(store.project, 'c1').clip.style.font).toBe('Doran');

    const undoneLabel = store.undo();
    expect(undoneLabel).toBe('Apply Stacked reveal preset');
    expect(store.project.tracks.filter((t) => t.kind === 'text')).toHaveLength(1);
    expect(store.project.tracks).toEqual(snapshotBefore.tracks);
  });
});
