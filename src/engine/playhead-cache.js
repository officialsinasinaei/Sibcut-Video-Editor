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

/** Binary heap storing `{ idx, key }` pairs ordered by `idx` (min) or `-idx` (max). */
function heapPush(heap, item, isMax) {
  let i = heap.length;
  heap.push(item);
  while (i > 0) {
    const p = (i - 1) >> 1;
    const better = isMax ? item.idx > heap[p].idx : item.idx < heap[p].idx;
    if (!better) break;
    heap[i] = heap[p];
    i = p;
  }
  heap[i] = item;
}

function heapPop(heap, isMax) {
  const n = heap.length;
  if (n === 0) return null;
  const top = heap[0];
  const last = heap.pop();
  if (n > 1) {
    let i = 0;
    const half = (n - 1) >> 1;
    while (i < half) {
      let child = (i << 1) + 1;
      const right = child + 1;
      if (right < n - 1) {
        const rightBetter = isMax ? heap[right].idx > heap[child].idx : heap[right].idx < heap[child].idx;
        if (rightBetter) child = right;
      }
      const childBetter = isMax ? heap[child].idx > last.idx : heap[child].idx < last.idx;
      if (!childBetter) break;
      heap[i] = heap[child];
      i = child;
    }
    heap[i] = last;
  }
  return top;
}

function rebuildHeap(entries, isMax) {
  const heap = [];
  for (const [key, idx] of entries) heapPush(heap, { idx, key }, isMax);
  return heap;
}

function maybeCompactBucket(bucket) {
  if (bucket.minHeap.length > 64 && bucket.minHeap.length > bucket.entries.size * 4) {
    bucket.minHeap = rebuildHeap(bucket.entries, false);
  }
  if (bucket.maxHeap.length > 64 && bucket.maxHeap.length > bucket.entries.size * 4) {
    bucket.maxHeap = rebuildHeap(bucket.entries, true);
  }
}

function peekExtreme(bucket, isMax, keepKey) {
  let heap = isMax ? bucket.maxHeap : bucket.minHeap;
  if (heap.length > 64 && heap.length > bucket.entries.size * 4) {
    heap = rebuildHeap(bucket.entries, isMax);
    if (isMax) bucket.maxHeap = heap;
    else bucket.minHeap = heap;
  }
  let skipped = null;
  let found = null;
  while (heap.length > 0) {
    const top = heap[0];
    if (bucket.entries.get(top.key) !== top.idx) {
      heapPop(heap, isMax);
      continue;
    }
    if (top.key === keepKey) {
      skipped = heapPop(heap, isMax);
      continue;
    }
    found = top;
    break;
  }
  if (skipped) heapPush(heap, skipped, isMax);
  return found;
}

/**
 * Playhead-partitioned O(1) amortized eviction and O(1) per-source tail index.
 * Replaces per-eviction O(N) Map scans in FrameCache and MatteCache.
 */
export class PlayheadIndex {
  constructor() {
    this.buckets = new Map(); // sourceId -> { entries: Map<key, frameIdx>, minHeap, maxHeap, lastKey }
    this.size = 0;
  }

  _bucket(sourceId) {
    const sid = sourceId || 'default';
    let b = this.buckets.get(sid);
    if (!b) {
      b = { entries: new Map(), minHeap: [], maxHeap: [], lastKey: null };
      this.buckets.set(sid, b);
    }
    return b;
  }

  add(key, sourceId, frameIdx) {
    const b = this._bucket(sourceId);
    const had = b.entries.has(key);
    if (had) b.entries.delete(key);
    else this.size++;
    b.entries.set(key, frameIdx);
    b.lastKey = key;
    const item = { idx: frameIdx, key };
    heapPush(b.minHeap, item, false);
    heapPush(b.maxHeap, item, true);
    if (had) maybeCompactBucket(b);
  }

  touch(key, sourceId) {
    const b = this.buckets.get(sourceId || 'default');
    if (!b || !b.entries.has(key)) return;
    const idx = b.entries.get(key);
    b.entries.delete(key);
    b.entries.set(key, idx);
    b.lastKey = key;
  }

  delete(key, sourceId) {
    const sid = sourceId || 'default';
    const b = this.buckets.get(sid);
    if (!b || !b.entries.delete(key)) return;
    this.size = Math.max(0, this.size - 1);
    if (b.entries.size === 0) {
      this.buckets.delete(sid);
    } else {
      if (b.lastKey === key) b.lastKey = null;
      maybeCompactBucket(b);
    }
  }

  /** Most-recently-inserted/touched key for `sourceId` (O(1) steady state). */
  tailKey(sourceId) {
    const b = this.buckets.get(sourceId || 'default');
    if (!b || b.entries.size === 0) return null;
    if (b.lastKey && b.entries.has(b.lastKey)) return b.lastKey;
    let last = null;
    for (const k of b.entries.keys()) last = k;
    b.lastKey = last;
    return last;
  }

  /** Iterate keys in `sourceId` bucket only (avoids scanning unrelated sources). */
  keysForSource(sourceId) {
    const b = this.buckets.get(sourceId || 'default');
    return b ? b.entries.keys() : null;
  }

  pickEvictKey({ keepKey = null, playheadId = null, playheadFrameIdx = -1, protectedRadius = 48, otherSourcePenalty = 2000 } = {}) {
    if (this.size <= 1) return null;
    if (!playheadId || playheadFrameIdx < 0) {
      for (const [sid, b] of this.buckets) {
        if (b.entries.size === 0) {
          this.buckets.delete(sid);
          continue;
        }
        maybeCompactBucket(b);
        for (const k of b.entries.keys()) {
          if (k !== keepKey) return k;
        }
      }
      return null;
    }

    let otherKey = null;
    for (const [sid, b] of this.buckets) {
      if (sid === playheadId) continue;
      if (b.entries.size === 0) {
        this.buckets.delete(sid);
        continue;
      }
      maybeCompactBucket(b);
      for (const k of b.entries.keys()) {
        if (k !== keepKey) {
          otherKey = k;
          break;
        }
      }
      if (otherKey) break;
    }

    let sameKey = null;
    let sameScore = -Infinity;
    const sameBucket = this.buckets.get(playheadId);
    if (sameBucket) {
      const min = peekExtreme(sameBucket, false, keepKey);
      const max = peekExtreme(sameBucket, true, keepKey);
      let best = null;
      let bestDist = -1;
      if (min) {
        best = min;
        bestDist = Math.abs(min.idx - playheadFrameIdx);
      }
      if (max) {
        const d = Math.abs(max.idx - playheadFrameIdx);
        if (d > bestDist) {
          best = max;
          bestDist = d;
        }
      }
      if (best) {
        sameKey = best.key;
        sameScore = bestDist <= protectedRadius ? (bestDist - 1e6) : bestDist;
      }
    }

    if (otherKey && (!sameKey || otherSourcePenalty >= sameScore)) {
      return otherKey;
    }
    return sameKey;
  }

  clear() {
    this.buckets.clear();
    this.size = 0;
  }
}
