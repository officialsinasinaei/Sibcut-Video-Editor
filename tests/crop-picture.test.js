import { it, expect, vi, afterEach } from 'vitest';
import { openCropDialog } from '../src/ui/crop-dialog.js';
import { EditorStore } from '../src/model/store.js';
import { createActions } from '../src/ui/actions.js';
import { evaluate } from '../src/engine/scene.js';
import { fixture, clip, onMain } from './helpers.js';

const button = text => [...document.querySelectorAll('button')].find(b => b.textContent.trim() === text);
afterEach(() => { button('Cancel')?.click(); document.body.replaceChildren(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it.each(['clip', 'asset', 'ordinary'])('crops a picture to the chosen ratio using %s framing', async source => {
  vi.stubGlobal('Image', class { naturalWidth = 72; naturalHeight = 42; async decode() {} });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage() {} });
  const p = fixture(), size = { width: 72, height: 40.5 };
  p.assets.img.width = 72; p.assets.img.height = 42;
  const [c] = onMain(p, clip('image', 0, 4));
  if (source === 'clip') { c.pictureSize = size; p.assets.img.pictureSize = { width: 72, height: 30 }; }
  else if (source === 'asset') p.assets.img.pictureSize = size;
  const store = new EditorStore(p), ctx = { store, library: { mediaURL: async () => 'blob:picture' } };
  ctx.actions = createActions(ctx); store.select(c.id);
  await openCropDialog(ctx);
  const canvas = document.querySelector('.crop-stage canvas');
  expect([canvas.dataset.srcW, canvas.dataset.srcH]).toEqual(['72', source === 'ordinary' ? '42' : '40.5']);
  button('1:1').click(); button('Apply').click();
  const layer = evaluate(store.project, 0)[0], crop = layer.crop;
  expect(layer.width * (1 - crop.l - crop.r) / (layer.height * (1 - crop.t - crop.b))).toBeCloseTo(1, 3);
  store.undo(); expect(evaluate(store.project, 0)[0].crop).toEqual({ l: 0, r: 0, t: 0, b: 0 });
  store.redo(); expect(evaluate(store.project, 0)[0].crop).toEqual(crop);
});

it('clamps ratio-locked drag smoothly at frame edges and resizes on Shift+Arrow', async () => {
  vi.stubGlobal('Image', class { naturalWidth = 100; naturalHeight = 100; async decode() {} });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage() {} });
  const p = fixture();
  p.assets.img.width = 100; p.assets.img.height = 100;
  const [c] = onMain(p, clip('image', 0, 4));
  const store = new EditorStore(p), ctx = { store, library: { mediaURL: async () => 'blob:picture' } };
  ctx.actions = createActions(ctx); store.select(c.id);
  await openCropDialog(ctx);
  const canvas = document.querySelector('.crop-stage canvas');
  Object.defineProperty(canvas, 'clientWidth', { configurable: true, value: 200 });
  Object.defineProperty(canvas, 'clientHeight', { configurable: true, value: 200 });
  button('1:1').click();
  const box = document.querySelector('.crop-box');
  // Shrink via Shift+ArrowLeft in ratio-locked mode (1:1 stays locked).
  box.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', shiftKey: true, bubbles: true, cancelable: true }));
  expect(parseFloat(box.style.width)).toBeCloseTo(198, 0);
  expect(parseFloat(box.style.height)).toBeCloseTo(198, 0);
  // Drag SE handle far past the edge: should clamp cleanly at 200x200 instead of freezing at 198x198.
  const se = box.querySelector('[data-h="se"]');
  se.setPointerCapture = () => {};
  box.setPointerCapture = () => {};
  se.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 198, clientY: 198, button: 0 }));
  box.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 400, clientY: 400 }));
  box.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
  button('Apply').click();
  const crop = evaluate(store.project, 0)[0].crop;
  expect(crop).toEqual({ l: 0, t: 0, r: 0, b: 0 });
});
