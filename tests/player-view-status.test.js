import { describe, it, expect, vi, afterEach } from 'vitest';
import { Emitter } from '../src/lib/emitter.js';
import { EditorStore } from '../src/model/store.js';
import { createProject, normalizeAsset, makeClip } from '../src/model/project.js';
import { mainTrack } from '../src/model/timeline.js';
import { createPlayerView } from '../src/ui/player-view.js';
import { setCutoutProgress, clearCutoutProgress } from '../src/engine/cutout.js';
import { s } from './helpers.js';

function makeFakePlayer(store) {
  const player = Object.assign(new Emitter(), {
    canvas: document.createElement('canvas'),
    supported: true,
    playing: false,
    state: 'paused',
    buffering: false,
    contextLost: false,
    waitingForCutout: false,
    showOriginal: false,
    _hasCutout: false,
    compositor: { lost: false },
    scheduler: { resumeClipBake: vi.fn() },
    get time() { return store.time; },
    layout: (w, h) => ({ cssW: Math.max(100, Math.floor(w)), cssH: Math.max(60, Math.floor(h)) }),
    boxFor: () => null,
    toggle: vi.fn(),
    pause: vi.fn(),
    cancelWaitingForCutout: vi.fn(),
    playAnyway: vi.fn(),
    previewAsset: (a) => a,
    setShowOriginal(on) {
      this.showOriginal = Boolean(on);
      this.emit('proxy', { original: this.showOriginal });
    },
  });
  return player;
}

function makeProxies(map = {}) {
  const em = new Emitter();
  return Object.assign(em, {
    map,
    status: (a) => map[a.id] || { state: 'none', progress: 0, size: 0, error: null },
    isReady: (a) => map[a.id]?.state === 'ready',
  });
}

const vid = (id, fields = {}) => normalizeAsset({
  id,
  kind: 'video',
  name: `${id}.mp4`,
  hash: `h${id}`,
  ext: 'mp4',
  width: 3840,
  height: 2160,
  duration: s(10),
  fps: 30,
  size: 50e6,
  hasAudio: true,
  ...fields,
});

const cleanups = [];
afterEach(() => {
  cleanups.splice(0).forEach((fn) => fn());
  clearCutoutProgress();
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe('player-view status indicators and cleanup', () => {
  it('shows recovery overlay on webglcontextlost, hides buffering, and clears on webglcontextrestored', () => {
    const p = createProject();
    const store = new EditorStore(p);
    const player = makeFakePlayer(store);
    const view = createPlayerView({ store, player, actions: {} });
    cleanups.push(view.dispose);
    document.body.append(view.el);

    const banner = view.el.querySelector('.player-context-lost');
    const buffering = view.el.querySelector('.player-buffering');
    expect(banner.hidden).toBe(true);
    expect(buffering.hidden).toBe(true);

    player.buffering = true;
    player.emit('buffering', { buffering: true });
    expect(buffering.hidden).toBe(false);

    player.contextLost = true;
    player.compositor.lost = true;
    player.emit('webglcontextlost', { lost: true });
    expect(banner.hidden).toBe(false);
    expect(buffering.hidden).toBe(true);
    expect(banner.textContent).toMatch(/Graphics context lost/i);
    expect(banner.querySelector('button')?.textContent).toBe('Reload');

    player.contextLost = false;
    player.compositor.lost = false;
    player.emit('webglcontextrestored', { lost: false });
    expect(banner.hidden).toBe(true);
    expect(buffering.hidden).toBe(false);

    player.buffering = false;
    player.emit('buffering', { buffering: false });
    expect(buffering.hidden).toBe(true);
  });

  it('shows proxy status pill for generating, queued, error, missing, and ready states', () => {
    const p = createProject();
    p.settings.proxy = 'on';
    const v1 = vid('v1');
    p.assets.v1 = v1;
    const store = new EditorStore(p);
    const player = makeFakePlayer(store);
    const proxies = makeProxies();
    const view = createPlayerView({ store, player, actions: {}, proxies });
    cleanups.push(view.dispose);
    document.body.append(view.el);

    const pill = view.el.querySelector('.proxy-toggle');
    const label = pill.querySelector('.proxy-toggle-label');

    // Missing in 'on' mode.
    expect(pill.hidden).toBe(false);
    expect(pill.dataset.state).toBe('missing');
    expect(pill.disabled).toBe(true);
    expect(label.textContent).toBe('No proxy');

    // Hidden in 'auto' mode with no proxy activity.
    store.update('auto', (proj) => { proj.settings.proxy = 'auto'; }, { structural: false });
    expect(pill.hidden).toBe(true);

    // Queued.
    proxies.map.v1 = { state: 'queued', progress: 0, error: null };
    proxies.emit('change', { hash: v1.hash });
    expect(pill.hidden).toBe(false);
    expect(pill.dataset.state).toBe('queued');
    expect(pill.disabled).toBe(true);
    expect(label.textContent).toBe('Proxy queued');

    // Generating.
    proxies.map.v1 = { state: 'generating', progress: 0.42, error: null };
    proxies.emit('change', { hash: v1.hash });
    expect(pill.dataset.state).toBe('generating');
    expect(label.textContent).toBe('Proxy 42%');
    expect(pill.dataset.tip).toMatch(/Building 1 proxy/i);

    // Error.
    proxies.map.v1 = { state: 'error', progress: 0, error: 'Codec failed' };
    proxies.emit('change', { hash: v1.hash });
    expect(pill.dataset.state).toBe('error');
    expect(label.textContent).toBe('Proxy failed');
    expect(pill.dataset.tip).toMatch(/Codec failed/);

    // Ready -> interactive compare toggle.
    proxies.map.v1 = { state: 'ready', progress: 1, error: null };
    proxies.emit('change', { hash: v1.hash });
    expect(pill.dataset.state).toBe('ready');
    expect(pill.disabled).toBe(false);
    expect(label.textContent).toBe('Proxy');
    pill.click();
    expect(player.showOriginal).toBe(true);
    expect(pill.dataset.state).toBe('original');
    expect(label.textContent).toBe('Original');
  });

  it('keeps cutout pill visible with Resume/Retry when paused, canceled, or failed', async () => {
    const p = createProject();
    const asset = vid('cut');
    p.assets.cut = asset;
    const c = makeClip('video', { assetId: 'cut', start: 0, duration: s(5), cutout: { feather: 10, shrink: 0, smooth: 0 } });
    mainTrack(p).clips.push(c);
    const store = new EditorStore(p);
    const player = makeFakePlayer(store);
    player._hasCutout = true;
    const view = createPlayerView({ store, player, actions: {} });
    cleanups.push(view.dispose);
    document.body.append(view.el);

    const pill = view.el.querySelector('.player-cutout-pill');
    const label = pill.querySelector('.cutout-pill-label');
    const actions = pill.querySelector('.cutout-pill-actions');
    const buttons = [...actions.querySelectorAll('button')];
    const resumeBtn = buttons.find((b) => b.textContent === 'Resume' || b.textContent === 'Retry');

    const flushCutout = async () => {
      await Promise.resolve();
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
    };

    // Paused while editor paused -> visible with Resume.
    setCutoutProgress(asset, { done: 3, total: 10, status: 'analyzing', bakeState: 'paused' });
    await flushCutout();
    expect(pill.hidden).toBe(false);
    expect(pill.dataset.mode).toBe('paused');
    expect(label.textContent).toMatch(/paused/i);
    expect(actions.hidden).toBe(false);
    expect(resumeBtn.hidden).toBe(false);
    expect(resumeBtn.textContent).toBe('Resume');

    // Clicking Resume triggers scheduler.resumeClipBake(asset).
    resumeBtn.click();
    expect(player.scheduler.resumeClipBake).toHaveBeenCalledWith(asset);

    // Canceled -> visible with Resume.
    setCutoutProgress(asset, { done: 4, total: 10, status: 'analyzing', bakeState: 'canceled' });
    await flushCutout();
    expect(pill.hidden).toBe(false);
    expect(pill.dataset.mode).toBe('canceled');
    expect(label.textContent).toMatch(/canceled/i);
    expect(resumeBtn.textContent).toBe('Resume');

    // Failed -> visible with Retry.
    setCutoutProgress(asset, { done: 4, total: 10, status: 'analyzing', bakeState: 'failed' });
    await flushCutout();
    expect(pill.hidden).toBe(false);
    expect(pill.dataset.mode).toBe('failed');
    expect(label.textContent).toMatch(/failed/i);
    expect(resumeBtn.textContent).toBe('Retry');
  });

  it('clears pending zoom badge timer on dispose', () => {
    vi.useFakeTimers();
    const p = createProject();
    const store = new EditorStore(p);
    const player = makeFakePlayer(store);
    const view = createPlayerView({ store, player, actions: {} });
    document.body.append(view.el);

    const badge = view.el.querySelector('.player-zoom-badge');
    view.zoomIn();
    expect(badge.hidden).toBe(false);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    view.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
});
