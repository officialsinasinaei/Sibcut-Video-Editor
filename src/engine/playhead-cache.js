/**
 * Shared playhead-aware cache utilities (budget sizing, canvas disposal, and
 * playhead-distance-weighted LRU eviction) for decoded video frames and
 * neural alpha mattes. Pure JS with no bundler-specific asset imports.
 */

export function resolveHostMemoryMB({ totalMemMB = 0, freeMemMB = 0 } = {}, getHostMem = null) {
  const mem = getHostMem?.() || { totalMemMB: 0, freeMemMB: 0 };
  const devMemMB = typeof navigator !== 'undefined' && navigator.deviceMemory ? navigator.deviceMemory * 1024 : 0;
  const total = totalMemMB || mem.totalMemMB || devMemMB || 16384;
  const free = freeMemMB || mem.freeMemMB || Math.round(total * 0.45);
  return { total, free };
}

/** Release Canvas / OffscreenCanvas GPU/RAM backing store immediately. */
export function releaseCanvasSurface(canvas) {
  if (!canvas) return;
  if (typeof canvas.close === 'function') {
    try { canvas.close(); } catch {}
  }
  try {
    canvas.width = 0;
    canvas.height = 0;
  } catch {}
}

/**
 * Pick an eviction candidate from an insertion-ordered LRU Map, preferring entries
 * outside `protectedRadius` around `playheadFrameIdx` for `playheadId`.
 */
export function pickPlayheadEvictKey(
  map,
  { keepKey = null, playheadId = null, playheadFrameIdx = -1, protectedRadius = 48, otherSourcePenalty = 2000 } = {},
) {
  if (!map || map.size <= 1) return null;
  if (!playheadId || playheadFrameIdx < 0) {
    for (const k of map.keys()) {
      if (k !== keepKey) return k;
    }
    return null;
  }
  let bestKey = null;
  let bestScore = -Infinity;
  const total = map.size;
  let i = 0;
  for (const [k, entry] of map) {
    const ageBonus = (total - i) / Math.max(1, total);
    i++;
    if (k === keepKey) continue;
    const entryId = entry.sourceId ?? entry.assetId;
    const sameSource = entryId === playheadId;
    const dist = sameSource ? Math.abs(entry.frameIdx - playheadFrameIdx) : otherSourcePenalty;
    const score = (sameSource && dist <= protectedRadius)
      ? (dist - 1e6 + ageBonus)
      : (dist + ageBonus * 10);
    if (score > bestScore) {
      bestScore = score;
      bestKey = k;
    }
  }
  return bestKey;
}
