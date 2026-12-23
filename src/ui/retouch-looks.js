/**
 * The user's own retouch looks (model/retouch-looks.js): saved from a clip
 * under a name in Video > Retouch > Looks and applied to any clip later.
 * Kept in preferences, so they follow the user on this device.
 */
import { uid } from '../lib/ids.js';
import { prefs, setPref } from './prefs.js';
import { normalizeLook, lookFromClip, lookPartBadges } from '../model/retouch-looks.js';

export const MAX_LOOKS = 60;

const listeners = new Set();

export function userLooks() {
  const list = prefs().retouchLooks;
  return Array.isArray(list) ? list.map(normalizeLook).filter(Boolean) : [];
}

export function onLooksChanged(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function write(list) {
  const capped = list.slice(0, MAX_LOOKS);
  const evicted = Math.max(0, list.length - MAX_LOOKS);
  setPref('retouchLooks', capped);
  listeners.forEach((fn) => fn());
  return { evicted, count: capped.length, remaining: Math.max(0, MAX_LOOKS - capped.length) };
}

/** Save the retouch of a clip and return `{ saved, evicted, remaining, count }`. */
export function saveLookWithStatus(name, clip) {
  const look = normalizeLook({
    id: uid('lk'),
    name: String(name || '').trim() || 'My look',
    created: Date.now(),
    values: lookFromClip(clip),
  });
  if (!look) return { saved: null, evicted: 0, remaining: Math.max(0, MAX_LOOKS - userLooks().length), count: userLooks().length };
  const meta = write([look, ...userLooks()]);
  return { saved: look, ...meta };
}

/** Save the retouch of a clip as a look. Returns it, or null when the clip has none. */
export function saveLook(name, clip) {
  return saveLookWithStatus(name, clip).saved;
}

/** Rename a saved look. Blank/whitespace names are trimmed and rejected (returns false). */
export function renameLook(id, name) {
  const trimmed = String(name ?? '').trim().slice(0, 80);
  if (!trimmed) return false;
  const current = userLooks();
  if (!current.some((l) => l.id === id)) return false;
  write(current.map((l) => (l.id === id ? { ...l, name: trimmed } : l)));
  return true;
}

/** Toggle favorite status on a saved look. Returns the new boolean state, or null if not found. */
export function toggleFavoriteLook(id) {
  const current = userLooks();
  const target = current.find((l) => l.id === id);
  if (!target) return null;
  const next = !target.favorite;
  write(current.map((l) => (l.id === id ? { ...l, favorite: next } : l)));
  return next;
}

/** Overwrite a saved look's retouch values in place from a clip. Returns the updated look or null. */
export function updateLook(id, clip) {
  const values = lookFromClip(clip);
  if (!Object.keys(values).length) return null;
  const current = userLooks();
  let updated = null;
  const next = current.map((l) => {
    if (l.id !== id) return l;
    updated = normalizeLook({ ...l, values });
    return updated || l;
  });
  if (!updated) return null;
  write(next);
  return updated;
}

export function removeLook(id) {
  write(userLooks().filter((l) => l.id !== id));
}

export function lookBadges(look) {
  return lookPartBadges(look?.values);
}
