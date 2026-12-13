/**
 * Per-clip effect stacks. Video, image, text, graphic and avatar clips may carry
 * clip.effects = [{ id, params, off? }] (at most MAX_CLIP_EFFECTS), applied in
 * order to that clip alone before it is placed on the canvas. Effects on an
 * effect track still work as before, on everything below them.
 *
 * The field is optional: clips without effects have no effects key, so
 * projects saved before it existed load unchanged.
 */
import { EFFECT_PARAMS, effectDefaults, normalizeEffectParams, clampEffectParam, effectIsOff, evalEffectParams, effectParamDefs } from './effect-params.js';

export const MAX_CLIP_EFFECTS = 5;

const FX_TYPES = new Set(['video', 'image', 'text', 'sticker', 'avatar']);
const ID = /^[a-z0-9][a-z0-9-]{0,47}$/;

/** Clip types that can carry their own effects. */
export const canHaveEffects = (clip) => Boolean(clip) && FX_TYPES.has(clip.type);

export const isKnownEffect = (id) => typeof id === 'string' && Object.hasOwn(EFFECT_PARAMS, id);

/** Validate untrusted JSON into an effect stack, or null when there is none. */
export function normalizeClipEffects(raw) {
  if (!Array.isArray(raw)) return null;
  const out = [];
  for (const e of raw) {
    if (!e || typeof e !== 'object' || typeof e.id !== 'string' || !ID.test(e.id)) continue;
    const item = { id: e.id, params: normalizeEffectParams(e.id, e.params) };
    if (e.off) item.off = true;
    out.push(item);
    if (out.length >= MAX_CLIP_EFFECTS) break;
  }
  return out.length ? out : null;
}

/** Append an effect to a clip's stack. Returns its index, or -1 if it cannot be added. */
export function addClipEffect(clip, id, params = null) {
  if (!canHaveEffects(clip) || !isKnownEffect(id)) return -1;
  const list = clip.effects || [];
  if (list.length >= MAX_CLIP_EFFECTS) return -1;
  list.push({ id, params: params ? normalizeEffectParams(id, params) : effectDefaults(id) });
  clip.effects = list;
  return list.length - 1;
}

/** Drop the effects key once the stack is empty, so the clip saves as before. */
function tidy(clip) {
  if (clip.effects && !clip.effects.length) delete clip.effects;
}

/** Remap fx<i>.* keyframe keys using indexMap(oldIndex) -> newIndex | -1 (drop). */
function remapEffectKeyframes(clip, indexMap) {
  const kf = clip?.keyframes;
  if (!kf) return;
  const moved = [];
  for (const prop of Object.keys(kf)) {
    const m = /^fx(\d+)\.(.+)$/.exec(prop);
    if (!m) continue;
    const next = indexMap(Number(m[1]));
    const keys = kf[prop];
    delete kf[prop];
    if (next >= 0) moved.push([`fx${next}.${m[2]}`, keys]);
  }
  for (const [prop, keys] of moved) kf[prop] = keys;
  if (!Object.keys(kf).length) delete clip.keyframes;
}

/** Keep matching numeric params.* keyframes when switching an effect clip's type; drop the rest. */
export function carryEffectClipKeyframes(clip, nextEffect) {
  const kf = clip?.keyframes;
  if (!kf) return;
  const defs = new Map(effectParamDefs(nextEffect).filter((d) => d.type !== 'color').map((d) => [d.key, d]));
  for (const prop of Object.keys(kf)) {
    if (!prop.startsWith('params.')) continue;
    const d = defs.get(prop.slice(7));
    if (!d) delete kf[prop];
    else for (const k of kf[prop]) k.v = clampEffectParam(nextEffect, d.key, k.v);
  }
  if (!Object.keys(kf).length) delete clip.keyframes;
}

/** Drop all params.* keyframes from an effect clip (used on Reset). */
export function resetEffectClipKeyframes(clip) {
  const kf = clip?.keyframes;
  if (!kf) return;
  for (const prop of Object.keys(kf)) if (prop.startsWith('params.')) delete kf[prop];
  if (!Object.keys(kf).length) delete clip.keyframes;
}

export function clearClipEffects(clip) {
  if (!clip?.effects?.length) return false;
  delete clip.effects;
  remapEffectKeyframes(clip, () => -1);
  return true;
}

export function removeClipEffect(clip, index) {
  const list = clip?.effects;
  if (!list || index < 0 || index >= list.length) return false;
  list.splice(index, 1);
  tidy(clip);
  remapEffectKeyframes(clip, (i) => (i === index ? -1 : i > index ? i - 1 : i));
  return true;
}

/** Move an effect from one position in the stack to another. */
export function moveClipEffect(clip, from, to) {
  const list = clip?.effects;
  if (!list || from < 0 || from >= list.length) return false;
  const dest = Math.max(0, Math.min(list.length - 1, to));
  if (dest === from) return false;
  const [item] = list.splice(from, 1);
  list.splice(dest, 0, item);
  remapEffectKeyframes(clip, (i) => {
    if (i === from) return dest;
    if (from < dest && i > from && i <= dest) return i - 1;
    if (from > dest && i >= dest && i < from) return i + 1;
    return i;
  });
  return true;
}

/** Turn one effect on or off without removing it. */
export function setClipEffectOn(clip, index, on) {
  const e = clip?.effects?.[index];
  if (!e) return false;
  if (on) delete e.off;
  else e.off = true;
  return true;
}

export function setClipEffectParam(clip, index, key, value) {
  const e = clip?.effects?.[index];
  if (!e) return false;
  const v = clampEffectParam(e.id, key, value);
  if (v === undefined) return false;
  e.params ||= {};
  e.params[key] = v;
  return true;
}

/** Effects that actually render: on, known and not dialed down to nothing. */
export function activeClipEffects(clip, local = null) {
  const list = clip?.effects;
  if (!list?.length) return [];
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    if (e.off || !isKnownEffect(e.id)) continue;
    const params = evalEffectParams(e.id, e.params, clip.keyframes, `fx${i}.`, local);
    if (effectIsOff(e.id, params)) continue;
    out.push(params === e.params ? e : { ...e, params });
  }
  return out;
}

/** Evaluate an effect-track clip's params at clip-local time. */
export function keyedEffectParams(clip, local) {
  return evalEffectParams(clip.effect, clip.params, clip.keyframes, 'params.', local);
}
