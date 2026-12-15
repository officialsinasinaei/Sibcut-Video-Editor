/**
 * Fonts registered at run time (uploaded by the user) and installed device
 * fonts (discovered via Local Font Access API). Text rasters include the
 * registry version in their cache key, so text redraws once a face is ready;
 * listeners (the live player and open font pickers) are told to repaint.
 */
import { FONTS, WEIGHT_LABELS, fontCss } from '../model/catalog.js';

let version = 0;
const listeners = new Set();
const faces = new Map(); // family -> FontFace
const BUNDLED_MAP = new Map(FONTS.map((f) => [f.id.toLowerCase(), f]));
const BUNDLED_LOWER = new Set(BUNDLED_MAP.keys());

let deviceFontList = [];
let deviceFontLower = new Set();
let deviceFontWeights = new Map(); // lower family -> sorted numeric weights
let deviceFontsLoaded = false;
let pendingDeviceLoad = null;

export const fontsVersion = () => version;

export function onFontsChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function changed() {
  version++;
  for (const fn of listeners) fn();
}

export const isFontRegistered = (family) => faces.has(family);

/**
 * Register font data (ArrayBuffer) under a CSS family name. Throws when the
 * data is not a font the browser can read.
 */
export async function registerFont(family, data) {
  if (faces.has(family)) return faces.get(family);
  if (typeof FontFace === 'undefined' || typeof document === 'undefined' || !document.fonts) throw new Error('This browser cannot load fonts.');
  const face = new FontFace(family, data);
  await face.load();
  document.fonts.add(face);
  faces.set(family, face);
  changed();
  return face;
}

/** Installed device font families discovered on this system. */
export const deviceFonts = () => deviceFontList;

/** Whether device font discovery has completed at least once. */
export const areDeviceFontsLoaded = () => deviceFontsLoaded;

/** Whether a font family is bundled, uploaded to the project, or installed on this device. */
export function isFontInstalled(family, project = null) {
  if (!family) return true;
  const lower = String(family).toLowerCase();
  if (BUNDLED_LOWER.has(lower)) return true;
  if ((project?.fonts || []).some((f) => f.family?.toLowerCase() === lower)) return true;
  if (!deviceFontsLoaded) return true;
  return deviceFontLower.has(lower);
}

const STYLE_WEIGHT_PATTERNS = [
  [/extra\s*black|ultra\s*black/i, 950],
  [/black|heavy/i, 900],
  [/extra\s*bold|ultra\s*bold/i, 800],
  [/semi\s*bold|demi\s*bold|\bdemi\b/i, 600],
  [/\bbold\b/i, 700],
  [/medium/i, 500],
  [/extra\s*light|ultra\s*light/i, 200],
  [/thin|hairline/i, 100],
  [/light/i, 300],
  [/regular|normal|book|roman/i, 400],
];

function parseStyleWeight(style) {
  const s = String(style || '').replace(/\b(italic|oblique|slanted)\b/gi, '').trim();
  if (!s) return 400;
  for (const [re, w] of STYLE_WEIGHT_PATTERNS) {
    if (re.test(s)) return w;
  }
  const n = Number(s);
  if (Number.isFinite(n) && n >= 100 && n <= 1000) return Math.round(n);
  return 400;
}

function normalizeDeviceFonts(records) {
  const seen = new Set();
  const weightsByLower = new Map();
  const out = [];
  for (const rec of records || []) {
    const family = String(rec?.family || '').trim();
    if (!family || family.startsWith('@')) continue;
    const lower = family.toLowerCase();
    const w = parseStyleWeight(rec?.style);
    let wSet = weightsByLower.get(lower);
    if (!wSet) {
      wSet = new Set();
      weightsByLower.set(lower, wSet);
    }
    wSet.add(w);
    if (BUNDLED_LOWER.has(lower) || seen.has(lower)) continue;
    seen.add(lower);
    out.push({ id: family, label: family, css: fontCss(family), device: true });
  }
  const weightMap = new Map();
  for (const [lower, wSet] of weightsByLower) {
    weightMap.set(lower, [...wSet].sort((a, b) => a - b));
  }
  out.sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }));
  return { list: out, lowerSet: seen, weightMap };
}

/** Available weights `[{ value, label }]` for a bundled, device, or uploaded font. */
export function fontWeightsFor(family, { includeDefault = false } = {}) {
  const lower = String(family || '').toLowerCase();
  const bundled = BUNDLED_MAP.get(lower);
  const weights = bundled?.weights || deviceFontWeights.get(lower) || [400, 700];
  const opts = weights.map((w) => ({ value: w, label: WEIGHT_LABELS[w] || String(w) }));
  return includeDefault ? [{ value: '', label: 'Default (style)' }, ...opts] : opts;
}

/** Closest available numeric weight on `family` to `targetWeight`. */
export function closestFontWeight(targetWeight, family) {
  const target = Number(targetWeight) || 400;
  const weights = fontWeightsFor(family).map((w) => w.value);
  let best = weights[0] ?? 400;
  let bestDist = Math.abs(best - target);
  for (const w of weights) {
    const d = Math.abs(w - target);
    if (d < bestDist) {
      best = w;
      bestDist = d;
    }
  }
  return best;
}

/**
 * Query installed device fonts via the browser's Local Font Access API
 * (`queryLocalFonts`). Safe to call in environments without it.
 */
export async function loadDeviceFonts({ force = false } = {}) {
  if (deviceFontsLoaded && !force) return deviceFontList;
  if (pendingDeviceLoad && !force) return pendingDeviceLoad;
  const query = typeof globalThis.queryLocalFonts === 'function' ? globalThis.queryLocalFonts : null;
  if (!query) return deviceFontList;

  const job = (async () => {
    try {
      const records = await query();
      if (pendingDeviceLoad !== job) return deviceFontList;
      const { list, lowerSet, weightMap } = normalizeDeviceFonts(records);
      const prevSig = deviceFontList.map((f) => f.id).join('\0');
      const nextSig = list.map((f) => f.id).join('\0');
      const wasLoaded = deviceFontsLoaded;
      deviceFontList = list;
      deviceFontLower = lowerSet;
      deviceFontWeights = weightMap;
      deviceFontsLoaded = true;
      if (!wasLoaded || prevSig !== nextSig) changed();
      return deviceFontList;
    } catch {
      return deviceFontList;
    } finally {
      if (pendingDeviceLoad === job) pendingDeviceLoad = null;
    }
  })();

  pendingDeviceLoad = job;
  return job;
}

/** Test-only helper to reset cached device font state. */
export function _resetDeviceFontsForTest() {
  deviceFontList = [];
  deviceFontLower = new Set();
  deviceFontWeights = new Map();
  deviceFontsLoaded = false;
  pendingDeviceLoad = null;
}
