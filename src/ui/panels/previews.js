/**
 * Thumbnail previews for effects, filters, transitions and color setups,
 * rendered with the real compositor onto category-specific sample photos so
 * each tile shows what the look actually does. One small offscreen GL context
 * serves every tile. Tiles render when they scroll into view, a few per frame,
 * so opening a tab with dozens of looks compiles only the shaders shown.
 */
import { Compositor } from '../../engine/compositor.js';
import { DEFAULT_ADJUST } from '../../model/project.js';
import { effectDefaults } from '../../model/effect-params.js';
import { isBodyEffect } from '../../model/body-effects.js';
import { EFFECTS, FILTERS, TRANSITIONS } from '../../model/catalog.js';

/** Search: a look matches by its label or its category's label. */
export function matchesLook(item, q, categories = []) {
  if (!q) return true;
  const cat = categories.find((c) => c.id === item.cat)?.label || '';
  return item.label.toLowerCase().includes(q) || cat.toLowerCase().includes(q);
}

/** Params a tile shows an effect with: its defaults, with on/off strength turned up enough to read. */
function previewParams(id) {
  const p = effectDefaults(id);
  if (typeof p.strength === 'number') p.strength = Math.max(p.strength, 60);
  return p;
}

const effectLayer = (id, t) => ({ kind: 'effect', effect: id, params: previewParams(id), local: t * 1e6, duration: 2e6 });

const W = 192;
const H = 108;

export const PREVIEW_ASSETS = {
  // Effects
  'fx:basic': 'fx-basic.jpg',
  'fx:motion': 'fx-motion.jpg',
  'fx:light': 'fx-light.jpg',
  'fx:retro': 'fx-retro.jpg',
  'fx:glitch': 'fx-glitch.jpg',
  'fx:distort': 'fx-distort.jpg',
  'fx:stylize': 'fx-stylize.jpg',
  'fx:party': 'fx-party.jpg',
  'fx:frames': 'fx-frames.jpg',
  'fx:weather': 'fx-weather.jpg',
  'fx:body': 'fx-body.jpg',
  'fx:body-matte': 'fx-body-matte.png',

  // Filters
  'filter:featured': 'filter-featured.jpg',
  'filter:portrait': 'filter-portrait.jpg',
  'filter:landscape': 'filter-landscape.jpg',
  'filter:food': 'filter-food.jpg',
  'filter:film': 'filter-film.jpg',
  'filter:vintage': 'filter-vintage.jpg',
  'filter:mono': 'filter-mono.jpg',
  'filter:cinematic': 'filter-cinematic.jpg',
  'filter:night': 'filter-night.jpg',
  'filter:warm': 'filter-warm.jpg',
  'filter:cool': 'filter-cool.jpg',

  // Transitions
  'trans:a:basic': 'trans-a-basic.jpg',
  'trans:b:basic': 'trans-b-basic.jpg',
  'trans:a:slide': 'trans-a-slide.jpg',
  'trans:b:slide': 'trans-b-slide.jpg',
  'trans:a:shape': 'trans-a-shape.jpg',
  'trans:b:shape': 'trans-b-shape.jpg',
  'trans:a:zoom': 'trans-a-zoom.jpg',
  'trans:b:zoom': 'trans-b-zoom.jpg',
  'trans:a:light': 'trans-a-light.jpg',
  'trans:b:light': 'trans-b-light.jpg',
  'trans:a:glitch': 'trans-a-glitch.jpg',
  'trans:b:glitch': 'trans-b-glitch.jpg',
  'trans:a:3d': 'trans-a-3d.jpg',
  'trans:b:3d': 'trans-b-3d.jpg',
  'trans:a:blur': 'trans-a-blur.jpg',
  'trans:b:blur': 'trans-b-blur.jpg',

  // Color
  'color:layer': 'color-layer.jpg',
  'color:luts': 'color-luts.jpg',
  'color:presets': 'color-presets.jpg',
};

const loadedImages = new Map();
const failedImages = new Set();
const pendingListeners = new Map();

function previewUrl(fileName) {
  if (typeof document !== 'undefined' && document.baseURI) {
    try {
      return new URL(`previews/${fileName}`, document.baseURI).href;
    } catch {}
  }
  return `previews/${fileName}`;
}

/** Center-crop (cover fit) an image into a 2x 16:9 canvas so tiles never stretch. */
function toCoverCanvas(img) {
  const iw = img.naturalWidth || img.width;
  const ih = img.naturalHeight || img.height;
  if (!iw || !ih || typeof document === 'undefined') return img;
  const cw = W * 2;
  const ch = H * 2;
  const c = document.createElement('canvas');
  c.width = cw;
  c.height = ch;
  const g = c.getContext('2d');
  if (!g) return img;
  const scale = Math.max(cw / iw, ch / ih);
  const dw = iw * scale;
  const dh = ih * scale;
  g.drawImage(img, (cw - dw) / 2, (ch - dh) / 2, dw, dh);
  return c;
}

function flushListeners(key, value) {
  const listeners = pendingListeners.get(key);
  if (!listeners) return;
  pendingListeners.delete(key);
  listeners.forEach((fn) => {
    try { fn(value); } catch {}
  });
}

export function loadPreviewImage(key) {
  if (loadedImages.has(key)) return loadedImages.get(key);
  if (failedImages.has(key)) return null;
  const fileName = PREVIEW_ASSETS[key];
  if (!fileName || typeof Image === 'undefined') return null;

  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.decoding = 'async';

  img.onload = () => {
    const prepared = toCoverCanvas(img);
    loadedImages.set(key, prepared);
    flushListeners(key, prepared);
  };
  img.onerror = () => {
    failedImages.add(key);
    flushListeners(key, null);
  };
  img.src = previewUrl(fileName);
  if (img.complete && img.naturalWidth > 0) {
    loadedImages.set(key, toCoverCanvas(img));
  }
  return loadedImages.get(key) || null;
}

export function isAssetReady(key) {
  return loadedImages.has(key);
}

export function onAssetReady(key, cb) {
  if (loadedImages.has(key)) {
    cb(loadedImages.get(key));
    return;
  }
  if (failedImages.has(key)) {
    cb(null);
    return;
  }
  let list = pendingListeners.get(key);
  if (!list) {
    list = new Set();
    pendingListeners.set(key, list);
  }
  list.add(cb);
  loadPreviewImage(key);
}

if (typeof Image !== 'undefined') {
  for (const k of Object.keys(PREVIEW_ASSETS)) {
    loadPreviewImage(k);
  }
}

function effectCategory(id, cat) {
  return cat || EFFECTS.find((e) => e.id === id)?.cat || 'basic';
}

function filterCategory(id, cat) {
  return cat || FILTERS.find((f) => f.id === id)?.cat || 'featured';
}

function transitionCategory(id, cat) {
  return cat || TRANSITIONS.find((t) => t.id === id)?.cat || 'basic';
}

export function getRequiredAssetKeys(kind, id, cat) {
  if (kind === 'effect') {
    return isBodyEffect(id) ? ['fx:body', 'fx:body-matte'] : [`fx:${effectCategory(id, cat)}`];
  }
  if (kind === 'filter') return [`filter:${filterCategory(id, cat)}`];
  if (kind === 'none') return ['filter:featured'];
  if (kind === 'transition') {
    const c = transitionCategory(id, cat);
    return [`trans:a:${c}`, `trans:b:${c}`];
  }
  if (kind === 'stack') return ['fx:stylize'];
  if (kind === 'color') return [`color:${cat || 'layer'}`];
  return [];
}

/** Layers that show an effect: over the category photo, or on the figure for body effects. */
const effectLayers = (id, t, cat) => (isBodyEffect(id)
  ? [mediaLayer('cat:fx:body', { effects: [{ id, params: previewParams(id) }], fxTime: t * 1e6, fxDur: 2e6 })]
  : [mediaLayer(`cat:fx:${effectCategory(id, cat)}`), effectLayer(id, t)]);

let shared = null;
const cache = new Map();
const stacks = new Map(); // key -> effect list, for 'stack' previews

function sampleScene(warm) {
  const c = document.createElement('canvas');
  c.width = W * 2;
  c.height = H * 2;
  const g = c.getContext('2d');
  if (!g) return c;
  const w = c.width;
  const hh = c.height;
  const sky = g.createLinearGradient(0, 0, 0, hh);
  sky.addColorStop(0, warm ? '#ff9a62' : '#4f8dd6');
  sky.addColorStop(0.6, warm ? '#ffd49a' : '#b6dcf5');
  g.fillStyle = sky;
  g.fillRect(0, 0, w, hh);
  g.fillStyle = warm ? '#fff3c4' : '#ffffff';
  g.beginPath();
  g.arc(w * 0.72, hh * 0.34, hh * 0.13, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = warm ? '#7a3b4a' : '#2f6f5b';
  g.beginPath();
  g.moveTo(0, hh * 0.72);
  g.quadraticCurveTo(w * 0.25, hh * 0.48, w * 0.5, hh * 0.68);
  g.quadraticCurveTo(w * 0.75, hh * 0.86, w, hh * 0.6);
  g.lineTo(w, hh);
  g.lineTo(0, hh);
  g.fill();
  g.fillStyle = warm ? '#3c1f33' : '#1d4038';
  g.beginPath();
  g.moveTo(0, hh * 0.86);
  g.quadraticCurveTo(w * 0.4, hh * 0.7, w, hh * 0.9);
  g.lineTo(w, hh);
  g.lineTo(0, hh);
  g.fill();
  g.fillStyle = warm ? '#2a1424' : '#14302a';
  g.beginPath();
  g.arc(w * 0.3, hh * 0.5, hh * 0.06, 0, Math.PI * 2);
  g.fill();
  g.fillRect(w * 0.285, hh * 0.56, w * 0.03, hh * 0.18);
  return c;
}

/** A standing figure, for body effect fallback tiles: drawn in color on a scene, or white alone as its matte. */
function drawFigure(g, w, hh, fill) {
  const x = w * 0.5;
  g.fillStyle = fill.skin || fill;
  g.beginPath();
  g.ellipse(x, hh * 0.3, hh * 0.085, hh * 0.1, 0, 0, Math.PI * 2);
  g.fill();
  g.fillRect(x - hh * 0.03, hh * 0.37, hh * 0.06, hh * 0.06);
  g.fillStyle = fill.shirt || fill;
  g.beginPath();
  g.moveTo(x - hh * 0.2, hh * 0.47);
  g.quadraticCurveTo(x, hh * 0.39, x + hh * 0.2, hh * 0.47);
  g.lineTo(x + hh * 0.24, hh);
  g.lineTo(x - hh * 0.24, hh);
  g.closePath();
  g.fill();
}

function personScene() {
  const c = sampleScene(false);
  const g = c.getContext('2d');
  if (g) drawFigure(g, c.width, c.height, { skin: '#d9a07a', shirt: '#e2513c' });
  return c;
}

function personMatte() {
  const c = document.createElement('canvas');
  c.width = W * 2;
  c.height = H * 2;
  const g = c.getContext('2d');
  if (g) drawFigure(g, c.width, c.height, '#ffffff');
  return c;
}

function engine() {
  // A renderer whose WebGL context was lost (and not given back) is replaced.
  if (shared && shared.comp.lost) shared = null;
  if (shared !== null) return shared;
  try {
    const canvas = document.createElement('canvas');
    const scenes = { a: sampleScene(true), b: sampleScene(false), p: personScene() };
    const comp = new Compositor(canvas, {
      resolve: (layer) => {
        const id = layer.clip.id;
        if (id && id.startsWith('cat:')) {
          const assetKey = id.slice(4);
          const img = loadedImages.get(assetKey);
          if (img && (img.width > 0 || img.naturalWidth > 0)) {
            const w = img.width || img.naturalWidth;
            const h = img.height || img.naturalHeight;
            return { key: `preview:${assetKey}`, source: img, width: w, height: h, version: 1 };
          }
          if (assetKey.startsWith('trans:b:')) return { key: 'sample:b', source: scenes.b, width: scenes.b.width, height: scenes.b.height, version: 1 };
          if (assetKey === 'fx:body') return { key: 'sample:p', source: scenes.p, width: scenes.p.width, height: scenes.p.height, version: 1 };
          return { key: 'sample:a', source: scenes.a, width: scenes.a.width, height: scenes.a.height, version: 1 };
        }
        const src = scenes[id];
        return src ? { key: `sample:${id}`, source: src, width: src.width, height: src.height, version: 1 } : null;
      },
    });
    const fallbackMatte = { canvas: personMatte(), version: 1 };
    comp.personMatte = (layer) => {
      if (layer.clip?.id === 'cat:fx:body') {
        const bodyReady = loadedImages.has('fx:body');
        const matteImg = bodyReady ? loadedImages.get('fx:body-matte') : null;
        if (matteImg) return { canvas: matteImg, version: 1 };
        return bodyReady ? null : fallbackMatte;
      }
      return layer.clip?.id === 'p' ? fallbackMatte : null;
    };
    comp.resize(W, H, W, H);
    shared = { comp, canvas };
  } catch {
    shared = false;
  }
  return shared;
}

function mediaLayer(id, extra = {}) {
  return { kind: 'media', clip: { id }, x: 0, y: 0, scale: 1, rotation: 0, opacity: 1, blur: 0, reveal: 1, blend: 'normal', width: W * 2, height: H * 2, crop: { l: 0, t: 0, r: 0, b: 0 }, adjust: DEFAULT_ADJUST, filter: null, ...extra };
}

/**
 * Render layers with the shared renderer; a lost context gets one new
 * renderer to try with. Returns the renderer that drew them, or null.
 */
function renderShared(layers, time) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const e = engine();
    if (!e) return null;
    if (e.comp.render(layers, { settings: { background: { type: 'color', color: '#000000' } }, time }) !== false) return e;
    shared = null;
  }
  return null;
}

function buildLookLayers(kind, id, progress, time, cat) {
  if (kind === 'transition') {
    const c = transitionCategory(id, cat);
    return [{ kind: 'transition', id, progress, from: mediaLayer(`cat:trans:a:${c}`), to: mediaLayer(`cat:trans:b:${c}`) }];
  }
  if (kind === 'filter') {
    const c = filterCategory(id, cat);
    return [mediaLayer(`cat:filter:${c}`, { filter: id && id !== 'none' ? { id, intensity: 100 } : null })];
  }
  if (kind === 'effect') return effectLayers(id, time, cat);
  if (kind === 'stack') return [mediaLayer('cat:fx:stylize', { effects: stacks.get(id) || [], fxTime: time * 1e6, fxDur: 2e6 })];
  return [mediaLayer('cat:filter:featured')];
}

/** Render a look into ctx2d now (and cache it). */
function drawLook(ctx2d, kind, id, progress, time, cat) {
  const key = `${kind}:${id}:${cat || ''}:${progress}:${time}`;
  const hit = cache.get(key);
  if (hit) {
    ctx2d.drawImage(hit, 0, 0);
    return;
  }
  const layers = buildLookLayers(kind, id, progress, time, cat);
  const e = renderShared(layers, time);
  if (!e) {
    // No picture (no WebGL, or its context lost): a placeholder that is not kept.
    ctx2d.fillStyle = '#333';
    ctx2d.fillRect(0, 0, W, H);
    return;
  }
  ctx2d.drawImage(e.canvas, 0, 0);
  // Keep a copy so re-rendering the grid is cheap.
  const keep = document.createElement('canvas');
  keep.width = W;
  keep.height = H;
  keep.getContext('2d').drawImage(e.canvas, 0, 0);
  cache.set(key, keep);

  // If any category photo is still loading, invalidate and redraw once it arrives.
  const pending = getRequiredAssetKeys(kind, id, cat).filter((k) => !loadedImages.has(k) && !failedImages.has(k));
  for (const assetKey of pending) {
    onAssetReady(assetKey, (img) => {
      if (!img) return;
      cache.delete(key);
      drawLook(ctx2d, kind, id, progress, time, cat);
    });
  }
}

/* Lazy rendering: tiles draw when visible, within a small time budget per frame. */
const jobs = new Map(); // canvas -> draw()
let observer = null;
let pumping = false;

function pump() {
  pumping = false;
  const start = performance.now();
  for (const [canvas, draw] of jobs) {
    if (!canvas.isConnected) {
      jobs.delete(canvas);
      continue;
    }
    if (!canvas.dataset.visible) continue;
    jobs.delete(canvas);
    observer?.unobserve(canvas);
    draw();
    if (performance.now() - start > 10) break;
  }
  if ([...jobs.keys()].some((c) => c.dataset.visible)) schedulePump();
}

function schedulePump() {
  if (pumping) return;
  pumping = true;
  requestAnimationFrame(pump);
}

function deferDraw(canvas, draw) {
  if (typeof IntersectionObserver !== 'function' || typeof requestAnimationFrame !== 'function') {
    draw();
    return;
  }
  observer ||= new IntersectionObserver((entries) => {
    for (const en of entries) {
      if (en.isIntersecting) en.target.dataset.visible = '1';
      else delete en.target.dataset.visible;
    }
    schedulePump();
  }, { rootMargin: '200px' });
  jobs.set(canvas, draw);
  observer.observe(canvas);
}

/** Draw a preview into a new canvas. kind: 'effect' | 'filter' | 'transition' | 'none'. */
export function lookPreview(kind, id, { progress = 0.5, time = 0.6, lazy = true, category = null } = {}) {
  const out = document.createElement('canvas');
  out.width = W;
  out.height = H;
  out.className = 'tile-canvas';
  out.setAttribute('aria-hidden', 'true');
  const ctx2d = out.getContext('2d');
  if (!ctx2d) return out;
  const key = `${kind}:${id}:${category || ''}:${progress}:${time}`;
  if (!lazy || cache.has(key)) drawLook(ctx2d, kind, id, progress, time, category);
  else deferDraw(out, () => drawLook(ctx2d, kind, id, progress, time, category));
  return out;
}

/**
 * Preview of an effect list on the stylize scene, as a clip's own stack
 * (style looks). key names the list for the cache.
 */
export function stackPreview(effects, key, opts) {
  stacks.set(key, effects);
  return lookPreview('stack', key, opts);
}

/**
 * Animate a preview while hovered: transitions sweep, effects run over time,
 * filters wipe back and forth between the original and the look.
 */
export function animatePreview(canvas, kind, id, category = null) {
  let raf = 0;
  let start = 0;
  if (!engine()) return () => {};
  const ctx2d = canvas.getContext('2d');
  const frame = (now) => {
    // A tile replaced while hovered never gets pointerleave.
    if (!canvas.isConnected) {
      raf = 0;
      return;
    }
    if (!start) start = now;
    const t = (now - start) / 1000;
    let layers;
    if (kind === 'transition') {
      const c = transitionCategory(id, category);
      layers = [{ kind: 'transition', id, progress: (t % 1.6) / 1.6, from: mediaLayer(`cat:trans:a:${c}`), to: mediaLayer(`cat:trans:b:${c}`) }];
    } else if (kind === 'filter') {
      const c = filterCategory(id, category);
      const base = `cat:filter:${c}`;
      layers = [{ kind: 'transition', id: 'wipe-right', progress: 0.5 - 0.42 * Math.cos(t * 2.2), from: mediaLayer(base), to: mediaLayer(base, { filter: { id, intensity: 100 } }) }];
    } else {
      layers = effectLayers(id, t, category);
    }
    const e = renderShared(layers, t);
    if (e) ctx2d.drawImage(e.canvas, 0, 0);
    raf = requestAnimationFrame(frame);
  };
  raf = requestAnimationFrame(frame);
  const stop = () => {
    cancelAnimationFrame(raf);
    raf = 0;
  };
  stop.running = () => raf !== 0;
  return stop;
}

/** Wire hover/focus animation on a tile whose preview canvas is inside. */
export function hoverAnimate(tileEl, kind, id, category = null) {
  if (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  let stop = null;
  const on = () => {
    if (stop?.running?.()) return;
    const c = tileEl.querySelector('canvas');
    if (c) stop = animatePreview(c, kind, id, category);
  };
  const off = () => {
    stop?.();
    stop = null;
    const c = tileEl.querySelector('canvas');
    const g = c?.getContext('2d');
    if (g) drawLook(g, kind, id, 0.5, 0.6, category);
  };
  tileEl.addEventListener('pointerenter', on);
  tileEl.addEventListener('pointerleave', off);
  tileEl.addEventListener('focus', on);
  tileEl.addEventListener('blur', off);
}

/**
 * Preview of a color setup (adjust values and grade) on the category photo,
 * drawn into canvas (a new one when omitted; canvas.drawn tells whether it
 * shows the look). Not cached here: LUT previews are redrawn once their table
 * or category photo has loaded.
 */
export function gradePreview({ adjust = DEFAULT_ADJUST, grade = null, category = 'layer' } = {}, canvas = null, onReady = null) {
  const out = canvas || document.createElement('canvas');
  out.width = W;
  out.height = H;
  out.className = 'tile-canvas';
  out.setAttribute('aria-hidden', 'true');
  const ctx2d = out.getContext('2d');
  const assetKey = `color:${category}`;
  const e = ctx2d ? renderShared([mediaLayer(`cat:${assetKey}`, { adjust: { ...DEFAULT_ADJUST, ...adjust }, grade })], 0.6) : null;
  // drawn: false when there was no picture to show (callers do not keep it).
  out.drawn = Boolean(e);
  out.assetReady = loadedImages.has(assetKey) || failedImages.has(assetKey);
  if (!e) {
    ctx2d?.fillRect(0, 0, W, H);
    return out;
  }
  ctx2d.drawImage(e.canvas, 0, 0);
  if (!out.assetReady) {
    onAssetReady(assetKey, (img) => {
      if (!img) return;
      gradePreview({ adjust, grade, category }, out, onReady);
      onReady?.(out);
    });
  }
  return out;
}
