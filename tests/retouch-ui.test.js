import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const segState = { state: 'idle', error: '' };
const faceState = { state: 'idle', error: '' };
const hairState = { state: 'idle', error: '' };
const poseState = { state: 'idle', error: '' };

const segListeners = new Set();
const faceListeners = new Set();
const hairListeners = new Set();
const poseListeners = new Set();

vi.mock('../src/media/segmenter.js', () => ({
  SEG_SIZE: 256,
  segment: () => null,
  ready: vi.fn(() => Promise.resolve(false)),
  segmenterState: () => segState.state,
  segmenterError: () => segState.error,
  onSegmenterChange: (fn) => { segListeners.add(fn); return () => segListeners.delete(fn); },
}));
vi.mock('../src/media/face-landmarks.js', () => ({
  MAX_FACES: 3,
  FACE_POINTS: 478,
  detectFaces: () => null,
  faceModelReady: vi.fn(() => Promise.resolve(false)),
  faceModelState: () => faceState.state,
  faceModelError: () => faceState.error,
  onFaceModelChange: (fn) => { faceListeners.add(fn); return () => faceListeners.delete(fn); },
}));
vi.mock('../src/media/pose-landmarks.js', () => ({
  MAX_POSES: 3,
  POSE_POINTS: 33,
  detectPoses: () => null,
  poseModelReady: vi.fn(() => Promise.resolve(false)),
  poseModelState: () => poseState.state,
  poseModelError: () => poseState.error,
  onPoseModelChange: (fn) => { poseListeners.add(fn); return () => poseListeners.delete(fn); },
}));
vi.mock('../src/media/hair-segmenter.js', () => ({
  HAIR_SIZE: 512,
  segmentHair: () => null,
  hairModelReady: vi.fn(() => Promise.resolve(false)),
  hairModelState: () => hairState.state,
  hairModelError: () => hairState.error,
  onHairModelChange: (fn) => { hairListeners.add(fn); return () => hairListeners.delete(fn); },
}));

import {
  normalizeRetouch, normalizeHairColor, retouchMaster, isRetouchBypassed, eyeFixAmounts, faceModelsFor,
  HAIR_SWATCHES, LIP_SWATCHES,
} from '../src/model/retouch.js';
import { lookPartBadges, hasRetouch, lookMatches, applyLook, RETOUCH_LOOKS } from '../src/model/retouch-looks.js';
import { saveLookWithStatus, toggleFavoriteLook, updateLook, userLooks, MAX_LOOKS } from '../src/ui/retouch-looks.js';
import { modelStatusLine, retouchModelMessage, retryPeopleModels } from '../src/ui/inspector/model-status.js';
import { setPref } from '../src/ui/prefs.js';
import { ready as segReady } from '../src/media/segmenter.js';
import { faceModelReady } from '../src/media/face-landmarks.js';
import { poseModelReady } from '../src/media/pose-landmarks.js';
import { hairModelReady } from '../src/media/hair-segmenter.js';
import { createProject, makeClip } from '../src/model/project.js';
import { EditorStore } from '../src/model/store.js';
import { createActions } from '../src/ui/actions.js';
import { createInspector } from '../src/ui/inspector/index.js';
import * as T from '../src/model/timeline.js';
import { US } from '../src/lib/time.js';

describe('retouch 100x model & saved looks', () => {
  beforeEach(() => setPref('retouchLooks', []));

  it('normalizes master, bypass, porePreserve, eye fixes, hair shine/rootFeather and per-section targets', () => {
    const r = normalizeRetouch({
      smooth: 40,
      master: 65,
      porePreserve: 30,
      eyeWhiten: 25,
      eyeSparkle: 15,
      bypass: { skin: true, hair: false, bogus: true },
      target: 'largest',
      skinTarget: 'all',
      makeupTarget: 'largest',
    });
    expect(r).toEqual({
      smooth: 40,
      even: 0,
      brighten: 0,
      sharpen: 0,
      porePreserve: 30,
      eyeWhiten: 25,
      eyeSparkle: 15,
      master: 65,
      bypass: { skin: true },
      target: 'largest',
      makeupTarget: 'largest',
    });
    expect(retouchMaster(undefined)).toBe(1);
    expect(retouchMaster(r)).toBeCloseTo(0.65);
    expect(isRetouchBypassed(r, 'skin')).toBe(true);
    expect(isRetouchBypassed(r, 'bodyShape')).toBe(false);
    expect(isRetouchBypassed({ bypass: { all: true } }, 'bodyShape')).toBe(true);
    expect(eyeFixAmounts(r)).toEqual([0.25, 0.15]);
    expect(faceModelsFor({ retouch: { eyeWhiten: 20 } })).toEqual({ face: true, hair: false, pose: false });

    expect(normalizeHairColor({ color: '#112233', strength: 70, shine: 45, rootFeather: 60, faces: 'largest' }))
      .toEqual({ color: '#112233', strength: 70, shine: 45, rootFeather: 60, faces: 'largest' });
  });

  it('supports favorite toggle, updateLook, part badges and MAX_LOOKS eviction status', () => {
    const c = { retouch: normalizeRetouch({ smooth: 40, lips: 30 }), bodyShape: { slim: 0, waist: 20, legs: 0, head: 0, shoulders: 0, arms: 0, people: 'all' } };
    expect(lookPartBadges(c)).toEqual(['Face', 'Body', 'Makeup']);
    const first = saveLookWithStatus('First', c);
    expect(first.saved.name).toBe('First');
    expect(first.evicted).toBe(0);
    expect(toggleFavoriteLook(first.saved.id)).toBe(true);
    expect(userLooks()[0].favorite).toBe(true);

    const updated = updateLook(first.saved.id, { hairColor: { color: '#6a4aa8', strength: 80 } });
    expect(updated.values.hairColor).toEqual({ color: '#6a4aa8', strength: 80 });
    expect(lookPartBadges(updated.values)).toEqual(['Hair']);

    for (let i = 0; i < MAX_LOOKS; i++) saveLookWithStatus(`L${i}`, c);
    const over = saveLookWithStatus('Overflow', c);
    expect(over.evicted).toBe(1);
    expect(over.count).toBe(MAX_LOOKS);
  });
});

describe('modelStatusLine error separation & copy', () => {
  beforeEach(() => {
    segState.state = faceState.state = hairState.state = poseState.state = 'idle';
    segState.error = faceState.error = hairState.error = poseState.error = '';
    segReady.mockClear();
    faceModelReady.mockClear();
    hairModelReady.mockClear();
    poseModelReady.mockClear();
  });

  it('shows simultaneous errors without masking, rewrites cutout wording and retries only failed section models', () => {
    segState.state = 'failed';
    segState.error = 'Cutout requires the Sibcut Desktop app.';
    faceState.state = 'failed';
    faceState.error = 'Face model download failed.';
    poseState.state = 'failed';
    poseState.error = 'Pose error.';

    const line = modelStatusLine({ models: ['segmenter', 'face'], rewrite: retouchModelMessage });
    line.set([
      { model: 'segmenter', state: 'failed', error: segState.error, loading: 'Finding people...' },
      { model: 'face', state: 'failed', error: faceState.error, loading: 'Finding faces...' },
    ]);
    expect(line.text.textContent).toContain('Skin retouch requires the Sibcut Desktop app.');
    expect(line.text.textContent).toContain('Face model download failed.');
    expect(line.text.textContent).not.toContain('Cutout requires');

    line.el.querySelector('button').click();
    expect(segReady).toHaveBeenCalledWith({ retry: true });
    expect(faceModelReady).toHaveBeenCalledWith({ retry: true });
    expect(poseModelReady).not.toHaveBeenCalled();

    retryPeopleModels(['pose']);
    expect(poseModelReady).toHaveBeenCalledWith({ retry: true });
  });
});

describe('retouch inspector 100x UX & #53 fixes', () => {
  let env;
  beforeEach(() => {
    HTMLCanvasElement.prototype.getContext = () => null;
    setPref('retouchLooks', []);
    segState.state = faceState.state = hairState.state = poseState.state = 'idle';
    segState.error = faceState.error = hairState.error = poseState.error = '';
    segReady.mockClear();
    faceModelReady.mockClear();
    hairModelReady.mockClear();
    poseModelReady.mockClear();

    const p = createProject();
    p.assets.a = { id: 'a', kind: 'image', name: 'p.jpg', duration: 0, width: 800, height: 1000, fps: 0, hasVideo: false, hasAudio: false };
    const c = makeClip('image', { assetId: 'a', duration: 2 * US });
    T.mainTrack(p).clips.push(c);
    const store = new EditorStore(p);
    const player = { retouchCompare: null, invalidate: vi.fn() };
    const ctx = { store, player };
    ctx.actions = createActions(ctx);
    const insp = createInspector(ctx);
    document.body.append(insp.el);
    store.select(c.id);
    insp.showVideoSub('retouch');
    env = { store, player, el: insp.el, id: c.id };
  });
  afterEach(() => {
    env.el.remove();
    document.querySelectorAll('dialog').forEach((d) => d.remove());
  });

  const clip = () => T.findClip(env.store.project, env.id).clip;
  const field = (label) => [...env.el.querySelectorAll('.field')].find((f) => f.querySelector('.field-label')?.textContent === label);
  const seg = (name) => [...env.el.querySelectorAll('.retouch-segs [role=tab]')].find((t) => t.textContent.startsWith(name)).click();
  const drag = (label, v) => {
    const input = field(label).querySelector('input[type=range]');
    input.value = String(v);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  };

  it('adds centered styling to all 10 bipolar sliders, reset buttons, master slider and removes duplicate Lip shade', () => {
    expect(field('Master intensity').querySelector('.reset-btn')).toBeTruthy();
    expect(field('Master intensity').querySelector('input').value).toBe('100');

    for (const label of ['Slimmer face', 'Eye size', 'Slimmer nose', 'Smile', 'Chin length']) {
      expect(field(label).classList.contains('centered'), label).toBe(true);
      expect(field(label).querySelector('.reset-btn'), label).toBeTruthy();
    }
    seg('Body');
    for (const label of ['Slimmer body', 'Slimmer waist', 'Head size', 'Shoulder width', 'Slimmer arms']) {
      expect(field(label).classList.contains('centered'), label).toBe(true);
      expect(field(label).querySelector('.reset-btn'), label).toBeTruthy();
    }
    expect(field('Longer legs').classList.contains('centered')).toBe(false);

    seg('Makeup');
    expect(field('Lip shade')).toBeUndefined();
  });

  it('avoids no-op undo entries on swatches and target toggles, and preserves lipColor on Reset Skin', () => {
    const before = env.store.history.undoStack.length;
    // Clicking default All faces on a fresh clip must not push an undo step or write an object.
    [...field('Which faces').querySelectorAll('[role=radio]')].find((b) => b.textContent === 'All faces').click();
    expect(clip().faceShape).toBeUndefined();
    expect(env.store.history.undoStack.length).toBe(before);

    seg('Makeup');
    const red = env.el.querySelector(`[aria-label="Lip color shades"] [aria-label="${LIP_SWATCHES[2].label}"]`);
    red.click();
    const afterFirst = env.store.history.undoStack.length;
    red.click();
    expect(env.store.history.undoStack.length).toBe(afterFirst);

    // Custom color highlights custom well.
    const custom = env.el.querySelector('[aria-label="Lip color custom color"]');
    custom.value = '#11aa88';
    custom.dispatchEvent(new Event('change', { bubbles: true }));
    expect(custom.classList.contains('is-active')).toBe(true);

    // Set lips amount to 0 while keeping lipColor, then Reset Skin must still preserve lipColor.
    drag('Lip color', 0);
    seg('Face');
    drag('Smooth skin', 30);
    env.el.querySelector('[aria-label="Reset Skin"]').click();
    expect(clip().retouch.smooth).toBe(0);
    expect(clip().retouch.lipColor).toBe('#11aa88');
  });

  it('guards locked tracks: disables controls and skips model loads while keeping compare usable', () => {
    env.store.project.tracks[0].locked = true;
    env.store.emit('change');
    expect(field('Smooth skin').querySelector('input').disabled).toBe(true);
    expect(env.el.querySelector('.retouch-compare-btn').disabled).toBe(false);
    expect(env.el.querySelector('.retouch-split-btn').disabled).toBe(false);

    // Split & Compare buttons stay view-only on player.retouchCompare.
    env.el.querySelector('.retouch-split-btn').click();
    expect(env.player.retouchCompare).toEqual({ bypass: false, split: 0.5 });
    env.el.querySelector('.retouch-split-btn').click();
    expect(env.player.retouchCompare).toBeNull();

    // Locked track ignores edits/model loads.
    drag('Smooth skin', 50);
    expect(clip().retouch).toBeUndefined();
    expect(segReady).not.toHaveBeenCalled();
  });

  it('handles master, bypass, Reset all, hair-only looks, search, favorites, badges and DOM stability', () => {
    drag('Master intensity', 60);
    expect(clip().retouch.master).toBe(60);

    env.el.querySelector('[aria-label="Bypass Skin"]').click();
    expect(clip().retouch.bypass).toEqual({ skin: true });

    seg('Hair');
    env.el.querySelector(`[aria-label="Hair color shades"] [aria-label="${HAIR_SWATCHES[3].label}"]`).click();
    drag('Hair shine', 40);
    drag('Root feather', 55);
    expect(clip().hairColor).toMatchObject({ color: HAIR_SWATCHES[3].color, strength: 60, shine: 40, rootFeather: 55 });

    // Hair-only clip must not check None.
    env.el.querySelector('.retouch-reset-all').click();
    expect(clip().retouch).toBeUndefined();
    expect(clip().hairColor).toBeUndefined();

    // Set hair only and switch to Looks.
    env.el.querySelector(`[aria-label="Hair color shades"] [aria-label="${HAIR_SWATCHES[0].label}"]`).click();
    seg('Looks');
    const tile = (label) => [...env.el.querySelectorAll('.look-grid .choice')].find((b) => b.textContent === label);
    expect(tile('None').getAttribute('aria-checked')).toBe('false');
    expect(hasRetouch(clip())).toBe(true);

    const saved = saveLookWithStatus('Copper hair', clip()).saved;
    const saved2 = saveLookWithStatus('Athletic vibe', applyLook({}, RETOUCH_LOOKS.find((l) => l.id === 'athletic'))).saved;
    expect(saved.name).toBe('Copper hair');
    expect(saved2.name).toBe('Athletic vibe');

    // Favorite sorts saved2 before saved.
    toggleFavoriteLook(saved2.id);
    const names = [...env.el.querySelectorAll('.look-name')].map((n) => n.textContent);
    expect(names).toEqual(['Athletic vibe', 'Copper hair']);
    expect([...env.el.querySelectorAll('.look-badges')].map((b) => b.textContent)).toEqual(['FaceBodyMakeup', 'Hair']);

    // Unrelated store change does not rebuild the saved-look rows.
    const firstRow = env.el.querySelector('.look-row');
    env.store.project.name = 'Renamed project';
    env.store.emit('change');
    expect(env.el.querySelector('.look-row')).toBe(firstRow);

    // Search filters both built-in and saved looks.
    const search = env.el.querySelector('.look-search');
    search.value = 'copper';
    search.dispatchEvent(new Event('input'));
    expect([...env.el.querySelectorAll('.look-name')].map((n) => n.textContent)).toEqual(['Copper hair']);

    // Switching to built-in look clears hairColor cleanly.
    tile('Natural').click();
    expect(clip().hairColor).toBeUndefined();
    expect(lookMatches(clip(), RETOUCH_LOOKS.find((l) => l.id === 'natural'))).toBe(true);
  });

  it('uses flex layout (not hardcoded 5-col grid) for retouch-segs to work with fitTabs()', () => {
    const css = readFileSync(resolve(import.meta.dirname, '../src/styles/organize.css'), 'utf8');
    expect(css).not.toMatch(/\.insp-tabs\.retouch-segs\s*\{[^}]*repeat\(5,/);
    expect(css).toMatch(/\.insp-tabs\.retouch-segs\s*\{[^}]*display:\s*flex/);
    expect(css).toMatch(/\.insp-tabs-bar\.is-measuring\s+\.retouch-segs\s+\.insp-tab/);
  });
});
