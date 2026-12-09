/**
 * Fonts registered at run time (uploaded by the user) and installed device
 * fonts (discovered via Local Font Access API). Text rasters include the
 * registry version in their cache key, so text redraws once a face is ready;
 * listeners (the live player and open font pickers) are told to repaint.
 */
import { FONTS, fontCss } from '../model/catalog.js';

let version = 0;
const listeners = new Set();
const faces = new Map(); // family -> FontFace
const BUNDLED_LOWER = new Set(FONTS.map((f) => f.id.toLowerCase()));

let deviceFontList = [];
let deviceFontLower = new Set();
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

function normalizeDeviceFonts(records) {
  const seen = new Set();
  const out = [];
  for (const rec of records || []) {
    const family = String(rec?.family || '').trim();
    if (!family || family.startsWith('@')) continue;
    const lower = family.toLowerCase();
    if (BUNDLED_LOWER.has(lower) || seen.has(lower)) continue;
    seen.add(lower);
    out.push({ id: family, label: family, css: fontCss(family), device: true });
  }
  out.sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }));
  return { list: out, lowerSet: seen };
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
      const { list, lowerSet } = normalizeDeviceFonts(records);
      const prevSig = deviceFontList.map((f) => f.id).join('\0');
      const nextSig = list.map((f) => f.id).join('\0');
      const wasLoaded = deviceFontsLoaded;
      deviceFontList = list;
      deviceFontLower = lowerSet;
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
  deviceFontsLoaded = false;
  pendingDeviceLoad = null;
}
