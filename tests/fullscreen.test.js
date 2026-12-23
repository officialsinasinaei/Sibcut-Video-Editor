// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createPlayerView } from '../src/ui/player-view.js';
import { EditorStore } from '../src/model/store.js';
import * as scene from '../src/engine/scene.js';
import * as compound from '../src/model/compound.js';
import { fixture, clip, onMain } from './helpers.js';

vi.mock('../src/engine/scene.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, evaluate: vi.fn(actual.evaluate) };
});
vi.mock('../src/model/compound.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, allClipsDeep: vi.fn(actual.allClipsDeep) };
});

function makePlayerMock(overrides = {}) {
  const listeners = new Map();
  const canvas = document.createElement('canvas');
  const mock = {
    canvas,
    supported: true,
    playing: false,
    time: 0,
    quality: 'auto',
    showOriginal: false,
    waitingForCutout: false,
    _hasCutout: false,
    layout: vi.fn((w, h) => ({ cssW: Math.round(w), cssH: Math.round(h) })),
    boxFor: vi.fn(() => null),
    toggle: vi.fn(),
    pause: vi.fn(),
    on(event, fn) {
      const set = listeners.get(event) || new Set();
      set.add(fn);
      listeners.set(event, set);
      return () => set.delete(fn);
    },
    emit(event, payload) {
      for (const fn of listeners.get(event) || []) fn(payload);
    },
    ...overrides,
  };
  return mock;
}

function makeProxiesMock(initialSummary = null) {
  const listeners = new Set();
  let summary = initialSummary;
  return {
    on(event, fn) {
      if (event === 'change') listeners.add(fn);
      return () => listeners.delete(fn);
    },
    isReady: vi.fn(() => false),
    getSummary: vi.fn(() => summary),
    setSummary(next) {
      summary = next;
      for (const fn of listeners) fn();
    },
  };
}

function mountPlayerView({ stageWidth = 640, stageHeight = 360, playerOverrides = {}, proxies = null, assets = null, project = null } = {}) {
  const store = new EditorStore(project || fixture());
  const player = makePlayerMock(playerOverrides);
  const view = createPlayerView({
    store,
    player,
    proxies,
    assets,
    actions: { setProjectSettings: vi.fn(), importFiles: vi.fn() },
    commands: { keyFor: (id) => (id === 'fullscreen' ? 'Ctrl+Shift+F' : '') },
  });
  document.body.append(view.el);
  const stage = view.el.querySelector('.player-stage');
  vi.spyOn(stage, 'getBoundingClientRect').mockImplementation(() => ({
    left: 0,
    top: 0,
    right: stageWidth,
    bottom: stageHeight,
    width: stageWidth,
    height: stageHeight,
    x: 0,
    y: 0,
    toJSON() {},
  }));
  const fsBtn = view.el.querySelector('.player-bar-right button[data-tip-cmd="fullscreen"]');
  const cutoutPill = view.el.querySelector('.player-cutout-pill');
  return { view, store, player, fsBtn, cutoutPill, stage };
}

function setFullscreenElement(value) {
  Object.defineProperty(document, 'fullscreenElement', { value, configurable: true });
}

function setFullscreenEnabled(value) {
  Object.defineProperty(document, 'fullscreenEnabled', { value, configurable: true });
}

describe('player fullscreen', () => {
  const origExit = document.exitFullscreen;

  beforeEach(() => {
    vi.useFakeTimers();
    setFullscreenElement(null);
    setFullscreenEnabled(true);
    document.body.innerHTML = '';
  });

  afterEach(() => {
    vi.useRealTimers();
    delete document.fullscreenElement;
    delete document.fullscreenEnabled;
    if (origExit === undefined) delete document.exitFullscreen;
    else document.exitFullscreen = origExit;
    document.body.innerHTML = '';
  });

  it('initializes fullscreen button accessibility and tooltip attributes', () => {
    const { view, fsBtn } = mountPlayerView();
    expect(fsBtn).toBeTruthy();
    expect(fsBtn.hidden).toBe(false);
    expect(fsBtn.getAttribute('aria-label')).toBe('Full screen');
    expect(fsBtn.getAttribute('aria-pressed')).toBe('false');
    expect(fsBtn.getAttribute('data-tip')).toBe('Full screen');
    expect(fsBtn.getAttribute('data-tip-cmd')).toBe('fullscreen');
    view.dispose();
  });

  it('keeps the button visible and uses pseudo-fullscreen when fullscreenEnabled is false', () => {
    setFullscreenEnabled(false);
    const { view, player, fsBtn } = mountPlayerView();
    expect(fsBtn.hidden).toBe(false);

    fsBtn.click();
    expect(view.el.classList.contains('is-fullscreen')).toBe(true);
    expect(fsBtn.getAttribute('aria-label')).toBe('Exit full screen');
    expect(fsBtn.getAttribute('aria-pressed')).toBe('true');
    expect(fsBtn.getAttribute('data-tip')).toBe('Exit full screen');
    expect(player.layout).toHaveBeenCalled();

    fsBtn.click();
    expect(view.el.classList.contains('is-fullscreen')).toBe(false);
    expect(fsBtn.getAttribute('aria-label')).toBe('Full screen');
    expect(fsBtn.getAttribute('aria-pressed')).toBe('false');
    expect(fsBtn.getAttribute('data-tip')).toBe('Full screen');
    view.dispose();
  });

  it('syncs class, icon, aria-label, aria-pressed, data-tip, and relayouts on native enter and exit', async () => {
    const { view, player, fsBtn } = mountPlayerView();
    const enterIconHtml = fsBtn.innerHTML;
    const reqFs = vi.fn().mockResolvedValue(undefined);
    const exitFs = vi.fn().mockResolvedValue(undefined);
    view.el.requestFullscreen = reqFs;
    document.exitFullscreen = exitFs;

    fsBtn.click();
    expect(reqFs).toHaveBeenCalledTimes(1);

    setFullscreenElement(view.el);
    document.dispatchEvent(new Event('fullscreenchange'));

    expect(view.el.classList.contains('is-fullscreen')).toBe(true);
    expect(fsBtn.getAttribute('aria-label')).toBe('Exit full screen');
    expect(fsBtn.getAttribute('aria-pressed')).toBe('true');
    expect(fsBtn.getAttribute('data-tip')).toBe('Exit full screen');
    expect(fsBtn.innerHTML).not.toBe(enterIconHtml);

    // Immediate relayout + rAF + settle timer
    expect(player.layout).toHaveBeenCalledTimes(1);
    vi.runAllTimers();
    expect(player.layout.mock.calls.length).toBeGreaterThanOrEqual(3);

    player.layout.mockClear();
    view.toggleFullscreen();
    expect(exitFs).toHaveBeenCalledTimes(1);

    setFullscreenElement(null);
    document.dispatchEvent(new Event('fullscreenchange'));

    expect(view.el.classList.contains('is-fullscreen')).toBe(false);
    expect(fsBtn.getAttribute('aria-label')).toBe('Full screen');
    expect(fsBtn.getAttribute('aria-pressed')).toBe('false');
    expect(fsBtn.getAttribute('data-tip')).toBe('Full screen');
    expect(fsBtn.innerHTML).toBe(enterIconHtml);

    expect(player.layout).toHaveBeenCalledTimes(1);
    vi.runAllTimers();
    expect(player.layout.mock.calls.length).toBeGreaterThanOrEqual(3);

    view.dispose();
  });

  it('falls back to CSS pseudo-fullscreen when requestFullscreen rejects', async () => {
    const { view, player, fsBtn } = mountPlayerView();
    view.el.requestFullscreen = vi.fn().mockRejectedValue(new Error('not allowed'));

    fsBtn.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(view.el.classList.contains('is-fullscreen')).toBe(true);
    expect(fsBtn.getAttribute('aria-label')).toBe('Exit full screen');
    expect(fsBtn.getAttribute('aria-pressed')).toBe('true');
    expect(fsBtn.getAttribute('data-tip')).toBe('Exit full screen');
    expect(player.layout).toHaveBeenCalled();

    player.layout.mockClear();
    fsBtn.click();
    expect(view.el.classList.contains('is-fullscreen')).toBe(false);
    expect(fsBtn.getAttribute('aria-label')).toBe('Full screen');
    expect(fsBtn.getAttribute('aria-pressed')).toBe('false');
    expect(fsBtn.getAttribute('data-tip')).toBe('Full screen');
    expect(player.layout).toHaveBeenCalled();

    view.dispose();
  });

  it('falls back to pseudo-fullscreen when requestFullscreen throws synchronously', () => {
    const { view, fsBtn } = mountPlayerView();
    view.el.requestFullscreen = vi.fn(() => {
      throw new Error('blocked');
    });

    fsBtn.click();
    expect(view.el.classList.contains('is-fullscreen')).toBe(true);
    expect(fsBtn.getAttribute('aria-pressed')).toBe('true');
    view.dispose();
  });

  it('falls back to pseudo-fullscreen on fullscreenerror event', () => {
    const { view, fsBtn } = mountPlayerView();
    view.el.requestFullscreen = vi.fn(() => new Promise(() => {}));

    fsBtn.click();
    document.dispatchEvent(new Event('fullscreenerror'));

    expect(view.el.classList.contains('is-fullscreen')).toBe(true);
    expect(fsBtn.getAttribute('aria-pressed')).toBe('true');
    expect(fsBtn.getAttribute('data-tip')).toBe('Exit full screen');
    view.dispose();
  });

  it('exits pseudo-fullscreen on Escape and ignores Escape when a dialog or menu is open', () => {
    setFullscreenEnabled(false);
    const { view, player, fsBtn } = mountPlayerView();
    const enterIconHtml = fsBtn.innerHTML;

    fsBtn.click();
    expect(view.el.classList.contains('is-fullscreen')).toBe(true);

    // Open menu should consume Escape first.
    const menu = document.createElement('div');
    menu.className = 'menu';
    document.body.append(menu);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(view.el.classList.contains('is-fullscreen')).toBe(true);
    menu.remove();

    // Now Escape exits pseudo-fullscreen cleanly.
    player.layout.mockClear();
    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    document.dispatchEvent(esc);
    expect(esc.defaultPrevented).toBe(true);
    expect(view.el.classList.contains('is-fullscreen')).toBe(false);
    expect(fsBtn.getAttribute('aria-label')).toBe('Full screen');
    expect(fsBtn.getAttribute('aria-pressed')).toBe('false');
    expect(fsBtn.getAttribute('data-tip')).toBe('Full screen');
    expect(fsBtn.innerHTML).toBe(enterIconHtml);
    expect(player.layout).toHaveBeenCalled();

    view.dispose();
  });

  it('cleans up listeners and pending timers on dispose', () => {
    const { view, player, fsBtn } = mountPlayerView();
    setFullscreenElement(view.el);
    document.dispatchEvent(new Event('fullscreenchange'));
    player.layout.mockClear();

    view.dispose();
    vi.runAllTimers();
    expect(player.layout).not.toHaveBeenCalled();

    setFullscreenElement(null);
    document.dispatchEvent(new Event('fullscreenchange'));
    expect(fsBtn.getAttribute('aria-label')).toBe('Exit full screen');
  });

  it('falls back to CSS pseudo-fullscreen after 600ms if requestFullscreen hangs', () => {
    const { view, player, fsBtn } = mountPlayerView();
    view.el.requestFullscreen = vi.fn(() => new Promise(() => {}));

    fsBtn.click();
    vi.advanceTimersByTime(599);
    expect(view.el.classList.contains('is-fullscreen')).toBe(false);
    expect(fsBtn.getAttribute('aria-pressed')).toBe('false');

    vi.advanceTimersByTime(1);
    expect(view.el.classList.contains('is-fullscreen')).toBe(true);
    expect(fsBtn.getAttribute('aria-label')).toBe('Exit full screen');
    expect(fsBtn.getAttribute('aria-pressed')).toBe('true');
    expect(fsBtn.getAttribute('data-tip')).toBe('Exit full screen');
    expect(player.layout).toHaveBeenCalled();

    // Exit pseudo-fullscreen keeps UI completely in sync.
    player.layout.mockClear();
    fsBtn.click();
    expect(view.el.classList.contains('is-fullscreen')).toBe(false);
    expect(fsBtn.getAttribute('aria-label')).toBe('Full screen');
    expect(fsBtn.getAttribute('aria-pressed')).toBe('false');
    expect(fsBtn.getAttribute('data-tip')).toBe('Full screen');
    expect(player.layout).toHaveBeenCalled();
    view.dispose();
  });

  it('cancels the 600ms safety timeout when fullscreenchange fires or on dispose', () => {
    const { view, fsBtn } = mountPlayerView();
    view.el.requestFullscreen = vi.fn(() => new Promise(() => {}));

    // Native fullscreenchange cancels fallback timer cleanly.
    fsBtn.click();
    setFullscreenElement(view.el);
    document.dispatchEvent(new Event('fullscreenchange'));
    setFullscreenElement(null);
    document.dispatchEvent(new Event('fullscreenchange'));
    vi.advanceTimersByTime(1000);
    expect(view.el.classList.contains('is-fullscreen')).toBe(false);
    view.dispose();

    // Dispose cancels pending fallback timer cleanly.
    const second = mountPlayerView();
    second.view.el.requestFullscreen = vi.fn(() => new Promise(() => {}));
    second.fsBtn.click();
    second.view.dispose();
    vi.advanceTimersByTime(1000);
    expect(second.view.el.classList.contains('is-fullscreen')).toBe(false);
  });
});

describe('syncCutoutPill early-out optimization', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = '';
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('skips evaluate() and allClipsDeep() when !player._hasCutout && !player.waitingForCutout', () => {
    const project = fixture();
    onMain(project, clip('video', 0, 10));
    const { view, store, player, cutoutPill } = mountPlayerView({ project });
    expect(cutoutPill.hidden).toBe(true);

    scene.evaluate.mockClear();
    compound.allClipsDeep.mockClear();
    const hiddenSetter = vi.spyOn(cutoutPill, 'hidden', 'set');

    for (let i = 1; i <= 10; i++) {
      player.time = i * 33333;
      store.seek(player.time);
    }

    expect(store.time).toBe(333330);
    expect(scene.evaluate).not.toHaveBeenCalled();
    expect(compound.allClipsDeep).not.toHaveBeenCalled();
    expect(hiddenSetter).not.toHaveBeenCalled();
    view.dispose();
  });

  it('throttles cutout progress evaluation to ~4 Hz during active playback', () => {
    const project = fixture();
    onMain(project, clip('video', 0, 10));
    const { view, store } = mountPlayerView({ project, playerOverrides: { _hasCutout: true, playing: true } });

    scene.evaluate.mockClear();
    // 10 rapid time ticks within 100ms (< 250ms throttle) -> zero evaluations.
    for (let i = 1; i <= 10; i++) {
      vi.advanceTimersByTime(10);
      store.seek(i * 33333);
    }
    expect(store.time).toBe(333330);
    expect(scene.evaluate).toHaveBeenCalledTimes(0);

    // Advancing past 250ms allows the next update.
    vi.advanceTimersByTime(260);
    store.seek(500000);
    expect(scene.evaluate).toHaveBeenCalledTimes(1);
    view.dispose();
  });
});

describe('player fullscreen CSS contract', () => {
  const css = fs.readFileSync(path.resolve('src/styles/editor.css'), 'utf8');

  it('defines matching native and pseudo-fullscreen rules keeping controls bar visible', () => {
    expect(css).toContain('.player-panel:fullscreen,');
    expect(css).toContain('.player-panel.is-fullscreen {');
    expect(css).toContain('.player-panel.is-fullscreen:not(:fullscreen)');
    expect(css).toContain('z-index: 950;');
    expect(css).toContain('.player-panel:fullscreen .player-stage,');
    expect(css).toContain('.player-panel.is-fullscreen .player-stage');
    expect(css).toContain('.player-panel:fullscreen .player-bar,');
    expect(css).toContain('.player-panel.is-fullscreen .player-bar');
    expect(css).toContain('.player-panel:fullscreen .panel-head,');
    expect(css).toContain('.player-panel.is-fullscreen .panel-head');
  });
});
