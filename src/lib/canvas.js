/**
 * Shared 2D canvas factory: prefers OffscreenCanvas when available, otherwise
 * creates a DOM HTMLCanvasElement. Pass `{ nullable: true }` for callers that
 * may run without `document` (e.g. Node unit tests).
 */
export function makeCanvas(w, h, { nullable = false } = {}) {
  if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(w, h);
  if (nullable && typeof document === 'undefined') return null;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}
