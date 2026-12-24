/**
 * Stacked Reveal subtitle layout preset. Pure project mutation (called inside
 * a single store.update transaction for one-step undo) with no DOM or Canvas
 * dependency.
 *
 * Ground-truth defaults match the user's finished Project 18 copy (1080x1920):
 * Doran 900 (Black), 109 px, lineHeight 1.2, center-aligned, rise-in (500 ms),
 * slide-right-out (500 ms), sequential clips stacked across separate text
 * tracks from bottom to top, all ending together.
 *
 * Y-axis convention (see engine/scene.js and ui/inspector/multi.js):
 *   Position Y = -transform.y * height
 * Negative transform.y is higher (toward top); positive is lower (toward bottom).
 */
import { DEFAULT_TEXT_STYLE, DEFAULT_TRANSFORM, makeTrack } from './project.js';
import { sortTrack, trackFree } from './timeline.js';
import { resetContentTiming } from './inherited-motion.js';

export const STACKED_REVEAL_PRESET = Object.freeze({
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

const MIN_Y = -0.45;
const MAX_Y = 0.45;
// Minimum breathing step as a multiple of font size (~158 px at 109 px) to keep tall Persian ascenders/dots clear.
const MIN_STEP_RATIO = 1.45;
// Approximate safe horizontal span when a clip has no explicit boxWidth (matches caption-styles.js).
const SAFE_WIDTH_RATIO = 0.9;

const ARABIC_CHAR = /[\u0600-\u06FF\u0750-\u077F\u0870-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
const WIDE_CHAR = /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE10-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]|\p{Extended_Pictographic}/u;
const NARROW_CHAR = /[ilIjtf1!.,:;'"`|()\[\]{}]/;

function estimateCharWidth(ch, size) {
  if (ch === ' ') return size * 0.32;
  if (ch === '\u0640') return size * 0.45; // tatweel
  if (WIDE_CHAR.test(ch)) return size * 1.0;
  if (NARROW_CHAR.test(ch)) return size * 0.32;
  if (ARABIC_CHAR.test(ch)) return size * 0.56;
  if (/[A-ZMW]/.test(ch)) return size * 0.72;
  return size * 0.58;
}

function estimateWordWidth(str, size) {
  let w = 0;
  for (const ch of str) w += estimateCharWidth(ch, size);
  return w;
}

/**
 * Estimate how many visual lines a text clip occupies when wrapped at maxWidthPx.
 * Counts explicit newlines and greedily wraps long paragraphs so stacked clips
 * do not overlap vertically.
 */
export function estimateLineCount(text, size, maxWidthPx) {
  const paragraphs = String(text ?? '').split('\n');
  if (!(maxWidthPx > 0) || !(size > 0)) return Math.max(1, paragraphs.length);
  let total = 0;
  for (const para of paragraphs) {
    if (!para.trim()) {
      total += 1;
      continue;
    }
    const tokens = para.split(/(\s+)/);
    let lineW = 0;
    let lines = 1;
    for (const token of tokens) {
      if (!token) continue;
      if (/^\s+$/.test(token)) {
        if (lineW > 0) lineW += estimateWordWidth(token, size);
        continue;
      }
      const wordW = estimateWordWidth(token, size);
      if (lineW > 0 && lineW + wordW > maxWidthPx) {
        lines += 1;
        lineW = 0;
      }
      if (wordW > maxWidthPx) {
        // Long unspaced word breaks across lines.
        lines += Math.ceil(wordW / maxWidthPx) - 1;
        lineW = wordW % maxWidthPx || maxWidthPx;
      } else {
        lineW += wordW;
      }
    }
    total += lines;
  }
  return Math.max(1, total);
}

/**
 * Find the bottom-most track index where a brand-new text track belongs when
 * no existing unlocked text track can hold the first clip in the stack.
 */
function defaultTextInsertIndex(tracks) {
  let lastText = -1;
  for (let i = 0; i < tracks.length; i++) {
    if (tracks[i].kind === 'text') lastText = i;
  }
  if (lastText >= 0) return lastText + 1;
  const firstVideo = tracks.findIndex((t) => t.kind === 'video');
  return firstVideo >= 0 ? firstVideo : 0;
}

/**
 * Apply the Stacked Reveal preset to the selected text clips in place.
 *
 * @param {object} project - Sibcut project document (mutated in place).
 * @param {Iterable<string>} selectionIds - Selected clip ids (Set or Array).
 * @param {object} [opts] - Optional overrides (centerY, font, weight, size,
 *   lineHeight, align, animInId, animInDuration, animOutId, animOutDuration).
 * @returns {{ applied: number, tracksCreated: number, groupEnd: number, skippedLocked: number }}
 */
export function applyStackedReveal(project, selectionIds, opts = {}) {
  const sel = selectionIds instanceof Set ? selectionIds : new Set(selectionIds || []);
  const entries = [];
  let skippedLocked = 0;

  for (let trackIndex = 0; trackIndex < project.tracks.length; trackIndex++) {
    const track = project.tracks[trackIndex];
    for (const clip of track.clips) {
      if (!sel.has(clip.id) || clip.type !== 'text') continue;
      if (track.locked) {
        skippedLocked += 1;
        continue;
      }
      entries.push({ clip, track, trackIndex });
    }
  }

  if (entries.length < 2) {
    return { applied: 0, tracksCreated: 0, groupEnd: 0, skippedLocked };
  }

  // Chronological order; tie-break by track index descending (bottom-most first), then id.
  entries.sort((a, b) => (
    a.clip.start - b.clip.start
    || b.trackIndex - a.trackIndex
    || String(a.clip.id).localeCompare(String(b.clip.id))
  ));

  const font = opts.font ?? STACKED_REVEAL_PRESET.font;
  const weight = opts.weight ?? STACKED_REVEAL_PRESET.weight;
  const size = opts.size ?? STACKED_REVEAL_PRESET.size;
  const lineHeight = opts.lineHeight ?? STACKED_REVEAL_PRESET.lineHeight;
  const align = opts.align ?? STACKED_REVEAL_PRESET.align;
  const animInId = opts.animInId ?? STACKED_REVEAL_PRESET.animInId;
  const animInDuration = opts.animInDuration ?? STACKED_REVEAL_PRESET.animInDuration;
  const animOutId = opts.animOutId ?? STACKED_REVEAL_PRESET.animOutId;
  const animOutDuration = opts.animOutDuration ?? STACKED_REVEAL_PRESET.animOutDuration;
  const centerY = Number.isFinite(opts.centerY) ? opts.centerY : 0;

  const groupEnd = Math.max(...entries.map((e) => e.clip.start + e.clip.duration));

  // Detach selected clips so collision checks only test unselected clips.
  const selectedIds = new Set(entries.map((e) => e.clip.id));
  for (const track of new Set(entries.map((e) => e.track))) {
    track.clips = track.clips.filter((c) => !selectedIds.has(c.id));
  }

  // Place each clip on its own unlocked text track, stacking upward toward index 0
  // so index(entries[0]) > index(entries[1]) > ... > index(entries[n - 1]).
  let tracksCreated = 0;
  let upperBound = project.tracks.length; // only reuse tracks at index < upperBound
  const touchedTracks = new Set();

  for (const { clip } of entries) {
    clip.duration = Math.max(1, groupEnd - clip.start);
    const end = clip.start + clip.duration;

    let targetIdx = -1;
    for (let i = upperBound - 1; i >= 0; i--) {
      const t = project.tracks[i];
      if (t.kind !== 'text' || t.locked) continue;
      if (trackFree(t, clip.start, end)) {
        targetIdx = i;
        break;
      }
    }

    let dest;
    if (targetIdx >= 0) {
      dest = project.tracks[targetIdx];
    } else {
      const insertAt = upperBound === project.tracks.length ? defaultTextInsertIndex(project.tracks) : upperBound;
      dest = makeTrack('text');
      project.tracks.splice(insertAt, 0, dest);
      targetIdx = insertAt;
      tracksCreated += 1;
    }

    dest.clips.push(clip);
    touchedTracks.add(dest);
    upperBound = targetIdx;
  }

  for (const t of touchedTracks) sortTrack(t);

  // Layout vertical stack centered around centerY using per-clip visual line counts.
  const frameW = project.settings?.width > 0 ? project.settings.width : 1080;
  const frameH = project.settings?.height > 0 ? project.settings.height : 1920;
  const lineStepPx = size * Math.max(lineHeight, MIN_STEP_RATIO);
  const heightsPx = entries.map(({ clip }) => {
    const boxW = clip.style?.boxWidth > 0 ? clip.style.boxWidth : frameW * SAFE_WIDTH_RATIO;
    return estimateLineCount(clip.text, size, boxW) * lineStepPx;
  });
  const totalHeightPx = heightsPx.reduce((sum, h) => sum + h, 0);

  let cursorY = centerY * frameH - totalHeightPx / 2;
  const rawYs = heightsPx.map((h) => {
    const y = (cursorY + h / 2) / frameH;
    cursorY += h;
    return y;
  });

  // Keep stack inside [-0.45, 0.45]: shift first to preserve spacing; scale only if taller than frame.
  const minRaw = rawYs[0];
  const maxRaw = rawYs[rawYs.length - 1];
  const span = maxRaw - minRaw;
  let finalYs;
  if (span > MAX_Y - MIN_Y) {
    finalYs = rawYs.map((y) => MIN_Y + ((y - minRaw) / span) * (MAX_Y - MIN_Y));
  } else if (minRaw < MIN_Y) {
    const shift = MIN_Y - minRaw;
    finalYs = rawYs.map((y) => y + shift);
  } else if (maxRaw > MAX_Y) {
    const shift = MAX_Y - maxRaw;
    finalYs = rawYs.map((y) => y + shift);
  } else {
    finalYs = rawYs;
  }

  // Apply style, transform, animations, and clear stale keyframes.
  for (let i = 0; i < entries.length; i++) {
    const { clip } = entries[i];
    const style = (clip.style ||= { ...DEFAULT_TEXT_STYLE });
    style.font = font;
    style.weight = weight;
    style.bold = weight >= 600;
    style.size = size;
    style.lineHeight = lineHeight;
    style.align = align;
    if (!style.color) style.color = '#ffffff';

    clip.transform = { ...DEFAULT_TRANSFORM, ...(clip.transform || {}) };
    clip.transform.x = 0;
    const roundedY = Math.round(finalYs[i] * 10000) / 10000;
    clip.transform.y = Object.is(roundedY, -0) ? 0 : roundedY;

    if (clip.keyframes) {
      delete clip.keyframes.x;
      delete clip.keyframes.y;
      delete clip.keyframes.size;
      if (!Object.keys(clip.keyframes).length) delete clip.keyframes;
    }

    const half = Math.floor(clip.duration / 2);
    const inDur = Math.max(0, Math.min(animInDuration, half));
    const outDur = Math.max(0, Math.min(animOutDuration, clip.duration - inDur));
    clip.animIn = { id: animInId, duration: inDur };
    clip.animOut = { id: animOutId, duration: outDur };
    clip.animLoop = null;
    resetContentTiming(clip, 'animIn');
    resetContentTiming(clip, 'animOut');
    resetContentTiming(clip, 'animLoop');
  }

  return { applied: entries.length, tracksCreated, groupEnd, skippedLocked };
}
