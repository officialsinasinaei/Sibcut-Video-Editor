/**
 * Offline frame renderer used by Video/GIF exports, still snapshots, and
 * thumbnail generation. Owns per-export WebGL2 compositing, decoded video
 * sample iteration (ClipFrames), image LRU caching (MediaFrames), font
 * preloading, and cooperative yielding.
 */
import { Input, ALL_FORMATS, VideoSampleSink } from 'mediabunny';
import { US, FRAME_SLACK } from '../lib/time.js';
import { abortable } from '../lib/abort.js';
import { mediaSourceFor } from '../storage/library.js';
import { projectDuration } from '../model/timeline.js';
import { Compositor } from './compositor.js';
import { ensureLuts } from './luts.js';
import { ensureCutout, prepareCutoutFrames } from './cutout.js';
import { TextCache, fontString } from './text.js';
import { expandProject } from './compound.js';
import { evaluate } from './scene.js';
import { framePosition, needsBetween, FRAME_SNAP } from '../model/slow-motion.js';
import { PEOPLE_TOOLS_FAILED, even, frameCount } from './export-spec.js';

export const abortError = () => new DOMException('Export canceled', 'AbortError');
export const checkAbort = (signal) => { if (signal?.aborted) throw abortError(); };

/** Let the page breathe between frames (macrotask, not clamped like setTimeout). */
const channel = typeof MessageChannel !== 'undefined' ? new MessageChannel() : null;
const waiting = [];
if (channel) channel.port1.onmessage = () => waiting.shift()?.();
export function yieldToEventLoop() {
  if (globalThis.scheduler?.yield) return globalThis.scheduler.yield();
  if (!channel) return new Promise((r) => setTimeout(r, 0));
  return new Promise((r) => {
    waiting.push(r);
    channel.port2.postMessage(0);
  });
}

function makeCanvas(w, h) {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

/** Load every font used by text clips so the first frames do not fall back. */
export async function preloadFonts(project) {
  if (typeof document === 'undefined' || !document.fonts) return;
  const specs = new Set();
  for (const t of expandProject(project).tracks) for (const c of t.clips) if (c.type === 'text' && c.style) specs.add(fontString(c.style, 32, c.text));
  await Promise.all([...specs].map((s) => document.fonts.load(s).catch(() => null)));
}

/**
 * Video frames for one clip. Source times only move forward while a clip is
 * on screen (also through transitions), so a sequential decode is enough:
 * keep the latest sample at or before the wanted time and the one after it
 * (smooth slow motion draws between the two), close the rest.
 */
export class ClipFrames {
  constructor(clip, track) {
    this.clip = clip;
    this.track = track;
    this.iter = null;
    this.cur = null;
    this.next = null;
    this.ended = false;
    this.shown = { of: null, frame: null, version: 0, rot: null };
    this.after = { of: null, frame: null, version: 0, rot: null };
  }

  async _pull() {
    if (this.ended) return null;
    const r = await this.iter.next();
    if (r.done) {
      this.ended = true;
      return null;
    }
    return r.value;
  }

  async at(sec, smooth = null) {
    if (!this.iter) {
      const first = await this.track.getFirstTimestamp().catch(() => 0);
      const sink = new VideoSampleSink(this.track);
      this.iter = sink.samples(Math.max(first, sec));
      this.cur = await this._pull();
      this.next = await this._pull();
    }
    while (this.next && this.next.timestamp <= sec + FRAME_SLACK) {
      this.cur?.close();
      this.cur = this.next;
      this.next = await this._pull();
    }
    const s = this.cur || this.next;
    if (!s) return null;
    const info = this._info(this.shown, s, `vid:${this.clip.id}`);
    if (smooth && this.cur && this.next) {
      const frac = framePosition(sec, this.cur.timestamp, this.next.timestamp);
      const next = () => this._info(this.after, this.next, `vid:${this.clip.id}:next`);
      if (frac >= 1 - FRAME_SNAP) return next();
      if (needsBetween(frac)) info.between = { mode: smooth, frac, next: next() };
    }
    return info;
  }

  _info(slot, s, key) {
    if (slot.of !== s) {
      this._release(slot);
      slot.of = s;
      slot.version++;
      if (s.rotation || s.flip) {
        const w = s.displayWidth;
        const h = s.displayHeight;
        if (!slot.rot || slot.rot.width !== w || slot.rot.height !== h) slot.rot = makeCanvas(w, h);
        s.draw(slot.rot.getContext('2d'), 0, 0, w, h);
        slot.frame = slot.rot;
      } else {
        slot.frame = s.toVideoFrame();
      }
    }
    return { key, source: slot.frame, width: s.displayWidth, height: s.displayHeight, version: slot.version };
  }

  _release(slot) {
    if (slot.frame && slot.frame !== slot.rot) slot.frame.close?.();
    slot.frame = null;
    slot.of = null;
  }

  async close() {
    this._release(this.shown);
    this._release(this.after);
    this.cur?.close();
    this.next?.close();
    this.cur = this.next = null;
    try {
      await this.iter?.return?.();
    } catch {
      /* decoder already gone */
    }
    this.iter = null;
  }
}

/** Decoded pictures an export keeps ready when they are not on screen. */
const IMAGES_KEPT = 6;

/** Decoded media shared by the frame loop: one Input per video file, clip streams, images. */
export class MediaFrames {
  constructor(project, library, { signal } = {}) {
    this.project = project;
    this.library = library;
    this.signal = signal;
    this.inputs = new Map();
    this.clips = new Map();
    this.images = new Map();
    this.imageSeen = new Map();
    this.frame = 0;
    this.used = new Set();
    this.resolved = new Map();
  }

  _input(asset) {
    let p = this.inputs.get(asset.id);
    if (!p) {
      p = (async () => {
        const source = await abortable(() => mediaSourceFor(this.library, asset), this.signal);
        const input = new Input({ source, formats: ALL_FORMATS });
        try {
          const track = await input.getPrimaryVideoTrack();
          if (!track) throw new Error(`${asset.name} has no video track`);
          if (!(await track.canDecode())) throw new Error(`${asset.name} cannot be decoded in this browser`);
          return { input, track };
        } catch (err) {
          input.dispose();
          throw err;
        }
      })();
      this.inputs.set(asset.id, p);
    }
    return p;
  }

  async _image(asset) {
    let bmp = this.images.get(asset.id);
    if (!bmp) {
      const blob = await abortable(() => this.library.mediaBlob(asset), this.signal);
      bmp = await createImageBitmap(blob, { imageOrientation: 'flipY' });
      this.images.set(asset.id, bmp);
    }
    return bmp;
  }

  async prepare(layers) {
    this.frame++;
    this.used.clear();
    this.resolved.clear();
    const want = async (layer) => {
      if (layer.kind === 'transition') {
        await want(layer.from);
        await want(layer.to);
        return;
      }
      if (layer.kind !== 'media' || !layer.asset) return;
      const { clip, asset } = layer;
      if (clip.type === 'image') {
        const bmp = await this._image(asset);
        this.imageSeen.set(asset.id, this.frame);
        this.resolved.set(clip.id, { key: `img:${asset.id}`, source: bmp, width: bmp.width, height: bmp.height, version: 1 });
        return;
      }
      let stream = this.clips.get(clip.id);
      if (!stream) {
        const { track } = await this._input(asset);
        stream = new ClipFrames(clip, track);
        this.clips.set(clip.id, stream);
      }
      this.used.add(clip.id);
      const info = await stream.at(layer.sourceTime / US, layer.smoothSlow || null);
      if (info) this.resolved.set(clip.id, info);
    };
    for (const l of layers) await want(l);
  }

  async sweep() {
    for (const [id, stream] of this.clips) {
      if (this.used.has(id)) continue;
      await stream.close();
      this.clips.delete(id);
    }
    if (this.images.size > IMAGES_KEPT) {
      const idle = [...this.images.keys()].filter((id) => this.imageSeen.get(id) !== this.frame).sort((a, b) => (this.imageSeen.get(a) || 0) - (this.imageSeen.get(b) || 0));
      for (const id of idle) {
        if (this.images.size <= IMAGES_KEPT) break;
        this.images.get(id).close?.();
        this.images.delete(id);
        this.imageSeen.delete(id);
      }
    }
  }

  async dispose() {
    for (const s of this.clips.values()) await s.close();
    this.clips.clear();
    for (const bmp of this.images.values()) bmp.close?.();
    this.images.clear();
    for (const p of this.inputs.values()) {
      const r = await p.catch(() => null);
      r?.input.dispose();
    }
    this.inputs.clear();
  }
}

/** Frame renderer around a private compositor (export and stills). */
export class FrameRenderer {
  constructor(project, library, width, height, { signal } = {}) {
    this.project = project;
    this.width = width;
    this.height = height;
    const { width: pw, height: ph } = project.settings;
    this.canvas = makeCanvas(width, height);
    this.media = new MediaFrames(project, library, { signal });
    this.text = new TextCache();
    this.scale = width / pw;
    this.compositor = new Compositor(this.canvas, { resolve: (l) => this._resolve(l), preserveDrawingBuffer: true });
    this.compositor.resize(width, height, pw, ph);
  }

  _resolve(layer) {
    if (layer.kind === 'text' || layer.kind === 'sticker' || layer.kind === 'avatar') return this.text.get(layer, this.scale);
    if (layer.kind === 'media') {
      const info = this.media.resolved.get(layer.clip.id);
      return info ? { ...info, fps: this.project.settings.fps } : null;
    }
    return null;
  }

  async render(t) {
    const layers = evaluate(this.project, t);
    await this.media.prepare(layers);
    await prepareCutoutFrames(this.compositor, layers, (l) => this._resolve(l));
    if (!this.compositor.render(layers, { settings: this.project.settings, time: t / US })) throw new Error('WebGL context lost while rendering');
    this.text.sweep();
    await this.media.sweep();
  }

  async dispose() {
    await this.media.dispose();
    this.compositor.dispose();
  }
}

/** A downscaled snapshot of the canvas for progress previews. */
export async function thumbnail(canvas, maxW = 360) {
  if (typeof createImageBitmap !== 'function') return null;
  const w = Math.min(maxW, canvas.width);
  const h = Math.max(2, Math.round((canvas.height * w) / canvas.width));
  return createImageBitmap(canvas, { resizeWidth: w, resizeHeight: h, resizeQuality: 'medium' }).catch(() => null);
}

/** Render one frame of the project at time t to an ImageBitmap (previews and thumbnails). */
export async function renderStill(project, library, t = 0, { maxWidth = 640, pixelSize, signal } = {}) {
  checkAbort(signal);
  const snap = structuredClone(project);
  const { width: pw, height: ph } = snap.settings;
  const k = Math.min(1, maxWidth / pw);
  const explicit = pixelSize && Number.isFinite(pixelSize.width) && Number.isFinite(pixelSize.height) && pixelSize.width > 0 && pixelSize.height > 0;
  const r = new FrameRenderer(snap, library, even(explicit ? pixelSize.width : pw * k), even(explicit ? pixelSize.height : ph * k), { signal });
  let bitmap = null;
  try {
    try {
      await abortable(() => preloadFonts(snap), signal);
      await abortable(() => ensureLuts(snap, library).catch(() => {}), signal);
      if (!(await abortable(() => ensureCutout(snap, { retry: true }), signal))) throw new Error(PEOPLE_TOOLS_FAILED);
      await r.render(Math.max(0, t));
      await abortable(async () => {
        const made = await createImageBitmap(r.canvas);
        if (signal?.aborted) made.close();
        else bitmap = made;
      }, signal);
    } finally {
      await r.dispose();
    }
    checkAbort(signal);
    return bitmap;
  } catch (err) {
    bitmap?.close();
    throw err;
  }
}

/**
 * Render frames of [start, end) at a size and frame rate, one at a time
 * (GIF and image exports). Yields { canvas, index, total }; the canvas is
 * reused, so read it before asking for the next frame.
 */
export async function* renderFrames(project, library, { width, height, fps, start = 0, end, signal } = {}) {
  checkAbort(signal);
  const snap = structuredClone(project);
  const stop = end ?? projectDuration(snap);
  const total = Math.max(1, frameCount(stop - start, fps));
  await abortable(() => ensureLuts(snap, library).catch(() => {}), signal);
  checkAbort(signal);
  const r = new FrameRenderer(snap, library, even(width), even(height), { signal });
  try {
    await abortable(() => preloadFonts(snap), signal);
    if (!(await abortable(() => ensureCutout(snap, { retry: true }), signal))) throw new Error(PEOPLE_TOOLS_FAILED);
    let lastYield = performance.now();
    for (let i = 0; i < total; i++) {
      checkAbort(signal);
      await r.render(Math.min(stop - 1, start + Math.round((i * US) / fps)));
      checkAbort(signal);
      yield { canvas: r.canvas, index: i, total };
      if (performance.now() - lastYield > 12) {
        await yieldToEventLoop();
        lastYield = performance.now();
      }
      checkAbort(signal);
    }
  } finally {
    await r.dispose();
  }
}
