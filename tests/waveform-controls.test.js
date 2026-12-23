import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { EditorStore } from '../src/model/store.js';
import { createActions } from '../src/ui/actions.js';
import { createTimeline } from '../src/ui/timeline/timeline.js';
import { calcVideoWaveHeight, snapVolume, formatVolumeTip, formatFadeTip } from '../src/ui/timeline/timeline-clips.js';
import { openTrackMenu } from '../src/ui/timeline/timeline-menus.js';
import { TRACK_NAME } from '../src/ui/timeline/timeline-headers.js';
import { closeMenus } from '../src/ui/menu.js';
import { openPreferences, PREF_DEFAULTS } from '../src/ui/preferences-dialog.js';
import { setPref } from '../src/ui/prefs.js';
import * as T from '../src/model/timeline.js';
import { fixture, clip, onMain, s } from './helpers.js';

function createMockMedia(statusMap = {}) {
  const handlers = new Map();
  return {
    statusMap,
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event).add(fn);
      return () => handlers.get(event)?.delete(fn);
    },
    emit(event, payload) {
      handlers.get(event)?.forEach((fn) => fn(payload));
    },
    thumb: () => null,
    peaksNow: () => null,
    peaks() {},
    peaksStatus(asset) {
      if (!asset) return 'empty';
      return this.statusMap[asset.id] ?? 'ready';
    },
  };
}

function mountTimeline(p, media = createMockMedia()) {
  const store = new EditorStore(p);
  const ctx = {
    store,
    player: { playing: false, pause() {}, setPreview() {} },
    media,
    commands: { keyFor: () => '', run() {} },
    assets: { show() {} },
  };
  ctx.actions = createActions(ctx);
  const tl = createTimeline(ctx);
  document.body.append(tl.el);
  tl.mounted();
  const content = tl.el.querySelector('.tl-content');
  const tracks = tl.el.querySelector('.tl-tracks');
  content.getBoundingClientRect = () => ({ left: 0, top: 0, right: 5000, bottom: 400, width: 5000, height: 400, x: 0, y: 0 });
  tl.el.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1200, bottom: 400, width: 1200, height: 400, x: 0, y: 0 });
  const node = (id) => tl.el.querySelector(`.tl-clip[data-id="${id}"]`);
  const pointer = (target, type, x, y, extra = {}) =>
    target.dispatchEvent(new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      clientX: x,
      clientY: y,
      pointerId: 1,
      pointerType: 'mouse',
      button: 0,
      buttons: type === 'pointerup' || type === 'pointercancel' ? 0 : 1,
      ...extra,
    }));
  return { store, ctx, tl, media, content, tracks, node, pointer };
}

beforeEach(() => {
  for (const k of Object.keys(PREF_DEFAULTS)) setPref(k, undefined);
});

afterEach(() => {
  closeMenus();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('waveform helper math', () => {
  it('computes inline video waveform strip height matching the shared contract', () => {
    // Main video track (64px): bodyH=46, 35%=16.1 -> 16px
    expect(calcVideoWaveHeight(64, { trackSize: 'medium', hasAudio: true, showWaveform: true, audioDetached: false })).toBe(16);
    // Large main track (102px): bodyH=84, 35%=29.4 -> 29px
    expect(calcVideoWaveHeight(102, { trackSize: 'large', hasAudio: true, showWaveform: true, audioDetached: false })).toBe(29);
    // Huge track caps at 32px
    expect(calcVideoWaveHeight(200, { trackSize: 'large', hasAudio: true, showWaveform: true, audioDetached: false })).toBe(32);
    // Overlay video track (52px): bodyH=34, 35%=11.9 -> clamped min 14px
    expect(calcVideoWaveHeight(52, { trackSize: 'medium', hasAudio: true, showWaveform: true, audioDetached: false })).toBe(14);
    // Returns 0 when suppressed or too short
    expect(calcVideoWaveHeight(64, { trackSize: 'small', hasAudio: true, showWaveform: true, audioDetached: false })).toBe(0);
    expect(calcVideoWaveHeight(64, { trackSize: 'medium', hasAudio: false, showWaveform: true, audioDetached: false })).toBe(0);
    expect(calcVideoWaveHeight(64, { trackSize: 'medium', hasAudio: true, showWaveform: false, audioDetached: false })).toBe(0);
    expect(calcVideoWaveHeight(64, { trackSize: 'medium', hasAudio: true, showWaveform: true, audioDetached: true })).toBe(0);
    expect(calcVideoWaveHeight(48, { trackSize: 'medium', hasAudio: true, showWaveform: true, audioDetached: false })).toBe(0);
  });

  it('snaps volume near unity gain and formats tips', () => {
    expect(snapVolume(1.04)).toBe(1);
    expect(snapVolume(0.95)).toBe(1);
    expect(snapVolume(0.01)).toBe(0);
    expect(snapVolume(1.99)).toBe(2);
    expect(snapVolume(1.324)).toBe(1.32);

    expect(formatVolumeTip(0)).toBe('-∞ dB (0%)');
    expect(formatVolumeTip(1)).toBe('0.0 dB (100%)');
    expect(formatVolumeTip(1.32)).toBe('+2.4 dB (132%)');
    expect(formatVolumeTip(0.5)).toBe('-6.0 dB (50%)');
    expect(formatFadeTip('in', s(0.45))).toBe('Fade in 0.45s');
    expect(formatFadeTip('out', s(0.3))).toBe('Fade out 0.30s');
  });
});

describe('.clip-wave-ui visibility rules', () => {
  it('renders handles on audio clips and eligible video clips, omitting silent/detached/locked/narrow/empty/small', () => {
    const p = fixture();
    const [vidOk] = onMain(p, clip('video', 0, 1.5));
    const [vidSilent] = onMain(p, clip('video', 1.5, 1.5, { assetId: 'silent' }));
    const [vidDetached] = onMain(p, clip('video', 3, 1.5, { audioDetached: true }));
    const [vidFrozen] = onMain(p, clip('video', 4.5, 1.5, { freeze: true }));
    const [vidNarrow] = onMain(p, clip('video', 6, 0.4)); // 0.4 * 40 = 16px < 28px
    const aud = clip('audio', 0, 2);
    T.addClip(p, aud, { ripple: false });
    const img = clip('image', 0, 2);
    T.addClip(p, img, { ripple: false });

    const { store, tl, node } = mountTimeline(p);
    expect(node(vidOk.id).querySelector('.clip-wave-ui')).toBeTruthy();
    expect(node(vidOk.id).querySelector('.clip-wave-vol')).toBeTruthy();
    expect(node(vidOk.id).querySelector('.clip-wave-fade-in')).toBeTruthy();
    expect(node(vidOk.id).querySelector('.clip-wave-fade-out')).toBeTruthy();
    expect(node(aud.id).querySelector('.clip-wave-ui')).toBeTruthy();

    expect(node(vidSilent.id).querySelector('.clip-wave-ui')).toBeNull();
    expect(node(vidDetached.id).querySelector('.clip-wave-ui')).toBeNull();
    expect(node(vidFrozen.id).querySelector('.clip-wave-ui')).toBeNull();
    expect(node(vidNarrow.id).querySelector('.clip-wave-ui')).toBeNull();
    expect(node(img.id).querySelector('.clip-wave-ui')).toBeNull();

    // Small track size suppresses video waveform UI (audio track stays visible).
    store.update('Size', (proj) => { T.mainTrack(proj).size = 'small'; }, { structural: false });
    tl.render();
    expect(node(vidOk.id).querySelector('.clip-wave-ui')).toBeNull();
    expect(node(aud.id).querySelector('.clip-wave-ui')).toBeTruthy();

    // Back to medium, then locked removes handles on that track.
    store.update('Size', (proj) => {
      T.mainTrack(proj).size = 'medium';
      T.mainTrack(proj).locked = true;
    }, { structural: false });
    tl.render();
    expect(node(vidOk.id).querySelector('.clip-wave-ui')).toBeNull();
    tl.dispose();
  });

  it('reacts to media peaks events and showVideoWaveforms preference changes', async () => {
    const p = fixture();
    const [vid] = onMain(p, clip('video', 0, 4));
    const media = createMockMedia({ vid: 'empty' });
    const { ctx, tl, node } = mountTimeline(p, media);

    expect(node(vid.id).querySelector('.clip-wave-ui')).toBeNull();

    // Peaks finish decoding -> emit 'peaks' triggers re-render.
    media.statusMap.vid = 'ready';
    media.emit('peaks', { assetId: 'vid' });
    await new Promise((r) => requestAnimationFrame(r));
    expect(node(vid.id).querySelector('.clip-wave-ui')).toBeTruthy();

    // Toggle global preference via Preferences dialog -> triggers re-render.
    const d = openPreferences(ctx);
    const sw = d.el.querySelector('#pref-showVideoWaveforms');
    sw.click();
    expect(node(vid.id).querySelector('.clip-wave-ui')).toBeNull();
    sw.click();
    expect(node(vid.id).querySelector('.clip-wave-ui')).toBeTruthy();
    d.close();
    tl.dispose();
  });
});

describe('video track waveform context menu toggle', () => {
  it('shows "Show audio waveform" only on video tracks and toggles track.showWaveform in one undo step', () => {
    const p = fixture();
    onMain(p, clip('video', 0, 4));
    const aud = clip('audio', 0, 4);
    T.addClip(p, aud, { ripple: false });
    const { store, ctx, tl, node } = mountTimeline(p);
    const main = T.mainTrack(store.project);
    const audioTrack = store.project.tracks.find((t) => t.kind === 'audio');
    const vid = main.clips[0];

    // Audio track menu should NOT contain "Show audio waveform".
    openTrackMenu({ store, actions: ctx.actions }, { x: 20, y: 20 }, audioTrack, TRACK_NAME);
    const audLabels = [...document.querySelectorAll('.menu-item')].map((b) => b.textContent.trim());
    expect(audLabels.some((l) => l.includes('Show audio waveform'))).toBe(false);
    closeMenus();

    // Video track menu DOES contain checkable "Show audio waveform".
    const stepsBefore = store.history.undoStack.length;
    openTrackMenu({ store, actions: ctx.actions }, { x: 20, y: 20 }, main, TRACK_NAME);
    const item = [...document.querySelectorAll('.menu-item')].find((b) => b.textContent.includes('Show audio waveform'));
    expect(item).toBeTruthy();
    expect(item.getAttribute('role')).toBe('menuitemcheckbox');
    expect(item.getAttribute('aria-checked')).toBe('true');

    item.click();
    expect(T.mainTrack(store.project).showWaveform).toBe(false);
    expect(store.history.undoStack.length).toBe(stepsBefore + 1);
    expect(store.history.undoLabel).toBe('Toggle audio waveform');
    tl.render();
    expect(node(vid.id).querySelector('.clip-wave-ui')).toBeNull();

    store.undo();
    expect(T.mainTrack(store.project).showWaveform).not.toBe(false);
    tl.render();
    expect(node(vid.id).querySelector('.clip-wave-ui')).toBeTruthy();
    tl.dispose();
  });
});

describe('interactive volume rubber-band and fade handle drags', () => {
  it('drags volume line vertically with live tip, snaps near unity, seals one undo step, and cancels cleanly', () => {
    const p = fixture();
    const [vid] = onMain(p, clip('video', 0, 4));
    const { store, tl, tracks, node, pointer } = mountTimeline(p);
    const volLine = () => node(vid.id).querySelector('.clip-wave-vol');
    const tip = () => tl.el.querySelector('.clip-wave-tip');
    const stepsBefore = store.history.undoStack.length;

    // Strip height is 16px on medium main track -> moving -8px adds +1.0 (to 2.0 / 200%).
    pointer(volLine(), 'pointerdown', 60, 50);
    expect(node(vid.id).classList.contains('dragging')).toBe(false);
    expect(tip().hidden).toBe(false);
    expect(tip().textContent).toBe('0.0 dB (100%)');

    pointer(tracks, 'pointermove', 60, 42); // -8px -> 2.0
    expect(node(vid.id).classList.contains('dragging')).toBe(false);
    expect(T.findClip(store.project, vid.id).clip.volume).toBe(1); // not mutated mid-drag
    expect(tip().textContent).toBe('+6.0 dB (200%)');
    expect(volLine().style.top).toBe('0%');

    pointer(tracks, 'pointerup', 60, 42);
    expect(tip().hidden).toBe(true);
    expect(T.findClip(store.project, vid.id).clip.volume).toBe(2);
    expect(store.history.undoStack.length).toBe(stepsBefore + 1);
    expect(store.history.undoLabel).toBe('Volume');

    // Drag down to 0 and test cancel restores previous volume.
    pointer(volLine(), 'pointerdown', 60, 50);
    pointer(tracks, 'pointermove', 60, 70);
    expect(tip().textContent).toBe('-∞ dB (0%)');
    pointer(tracks, 'pointercancel', 60, 70);
    expect(T.findClip(store.project, vid.id).clip.volume).toBe(2);
    expect(volLine().style.top).toBe('0%');
    expect(store.history.undoStack.length).toBe(stepsBefore + 1);

    // Double-click resets to 1.0 (0 dB) in one undo step.
    volLine().dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    expect(T.findClip(store.project, vid.id).clip.volume).toBe(1);
    expect(store.history.undoStack.length).toBe(stepsBefore + 2);
    expect(store.history.undoLabel).toBe('Reset volume');
    expect(tip().hidden).toBe(false);
    expect(tip().textContent).toBe('0.0 dB (100%)');
    tl.dispose();
  });

  it('drags fade-in and fade-out handles horizontally, clamps to clip duration minus other fade, and cancels cleanly', () => {
    const p = fixture();
    const [aud] = [clip('audio', 0, 2)];
    T.addClip(p, aud, { ripple: false });
    const { store, tl, tracks, node, pointer } = mountTimeline(p);
    const pps = tl.pps; // 40 px/s
    const fadeIn = () => node(aud.id).querySelector('.clip-wave-fade-in');
    const fadeOut = () => node(aud.id).querySelector('.clip-wave-fade-out');
    const tip = () => tl.el.querySelector('.clip-wave-tip');
    const stepsBefore = store.history.undoStack.length;

    // Drag fade-in right by 0.5s.
    pointer(fadeIn(), 'pointerdown', 16, 40);
    pointer(tracks, 'pointermove', 16 + 0.5 * pps, 40);
    expect(node(aud.id).classList.contains('dragging')).toBe(false);
    expect(tip().textContent).toBe('Fade in 0.50s');
    expect(T.findClip(store.project, aud.id).clip.fadeIn).toBe(0); // atomic until release
    pointer(tracks, 'pointerup', 16 + 0.5 * pps, 40);
    expect(T.findClip(store.project, aud.id).clip.fadeIn).toBe(s(0.5));
    expect(store.history.undoStack.length).toBe(stepsBefore + 1);
    expect(store.history.undoLabel).toBe('Fade in');

    // Drag fade-out far left -> clamped to duration - fadeIn (1.5s).
    pointer(fadeOut(), 'pointerdown', 96, 40);
    pointer(tracks, 'pointermove', 0, 40);
    expect(tip().textContent).toBe('Fade out 1.50s');
    pointer(tracks, 'pointerup', 0, 40);
    expect(T.findClip(store.project, aud.id).clip.fadeOut).toBe(s(1.5));
    expect(store.history.undoStack.length).toBe(stepsBefore + 2);
    expect(store.history.undoLabel).toBe('Fade out');

    // Cancel drag restores previous fadeOut.
    pointer(fadeOut(), 'pointerdown', 36, 40);
    pointer(tracks, 'pointermove', 96, 40);
    expect(tip().textContent).toBe('Fade out 0.00s');
    pointer(tracks, 'pointercancel', 96, 40);
    expect(T.findClip(store.project, aud.id).clip.fadeOut).toBe(s(1.5));
    expect(store.history.undoStack.length).toBe(stepsBefore + 2);

    // Drag fade-out near right edge snaps gently to 0.
    pointer(fadeOut(), 'pointerdown', 36, 40);
    pointer(tracks, 'pointermove', 36 + 1.5 * pps - 2, 40); // within 4px of edge
    expect(tip().textContent).toBe('Fade out 0.00s');
    pointer(tracks, 'pointerup', 36 + 1.5 * pps - 2, 40);
    expect(T.findClip(store.project, aud.id).clip.fadeOut).toBe(0);
    tl.dispose();
  });

  it('keeps normal clip body drag and trim completely unaffected', () => {
    const p = fixture();
    const [vid] = onMain(p, clip('video', 0, 4));
    const { store, tl, tracks, node, pointer } = mountTimeline(p);
    store.setToggle('snap', false);
    const pps = tl.pps;

    // Normal body drag moves the clip.
    pointer(node(vid.id), 'pointerdown', 16 + 40, 20);
    pointer(tracks, 'pointermove', 16 + 40 + pps, 20);
    expect(node(vid.id).classList.contains('dragging')).toBe(true);
    pointer(tracks, 'pointerup', 16 + 40 + pps, 20);
    expect(T.findClip(store.project, vid.id).clip.start).toBe(s(1));

    // Normal right trim handle trims the clip.
    const trimR = node(vid.id).querySelector('.clip-trim.r');
    pointer(trimR, 'pointerdown', 16 + 5 * pps, 20);
    pointer(tracks, 'pointermove', 16 + 4 * pps, 20);
    expect(node(vid.id).classList.contains('trimming')).toBe(true);
    pointer(tracks, 'pointerup', 16 + 4 * pps, 20);
    expect(T.findClip(store.project, vid.id).clip.duration).toBe(s(3));
    tl.dispose();
  });
});
