import { describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createProject, makeTrack, makeClip, DEFAULT_ADJUST, DEFAULT_TRANSFORM } from '../src/model/project.js';
import { MatteCache } from '../src/engine/cutout.js';
import { EditorStore } from '../src/model/store.js';
import { sliceProject } from '../src/model/slice.js';
import * as T from '../src/model/timeline.js';
import { US } from '../src/lib/time.js';
import { ALPHA_OUTPUTS, isProresCodec, supportsAlpha } from '../src/engine/export-spec.js';
import {
  SUPPORTED_CLIP_TYPES,
  applyRenderedClip,
  buildIsolatedClipSlice,
  clipNeedsAlpha,
  commitRenderInPlace,
  defaultRenderPreset,
} from '../src/ui/render-in-place-dialog.js';

const require = createRequire(import.meta.url);
const { buildFfmpegArgs, selectVideoEncoder } = require('../electron/ffmpeg-export.cjs');
const { resolveRenderCachePath, createRenderCachePath, safeSegment } = require('../electron/render-cache.cjs');

// Capture menu items passed to showMenu for context menu assertions.
const capturedMenus = [];
vi.mock('../src/ui/menu.js', () => ({
  showMenu: (_anchor, items, opts) => {
    capturedMenus.push({ items, opts });
  },
}));

const { openClipMenu } = await import('../src/ui/timeline/timeline-menus.js');

function makeTestProject() {
  const p = createProject({ name: 'RIP Test' });
  p.assets.a1 = {
    id: 'a1',
    kind: 'video',
    name: 'clip.mp4',
    hash: 'h1',
    duration: 10 * US,
    width: 1920,
    height: 1080,
    fps: 30,
    hasAudio: true,
    hasVideo: true,
  };
  const vTrack = makeTrack('video', { main: true });
  const fxTrack = makeTrack('effect');
  const filterTrack = makeTrack('filter');
  const adjTrack = makeTrack('adjust');
  const clip = makeClip('video', {
    id: 'c1',
    assetId: 'a1',
    start: 2 * US,
    duration: 4 * US,
    in: 1 * US,
    speed: 1.5,
    speedCurve: [{ t: 0, v: 1 }, { t: 1, v: 2 }],
    transform: { x: 0.25, y: -0.1, scale: 0.8, rotation: 12, flipH: true, flipV: false },
    opacity: 0.75,
    blend: 'screen',
    animIn: { id: 'fade', duration: 0.5 * US },
    animOut: { id: 'slide', duration: 0.5 * US },
    animLoop: { id: 'pulse', period: US },
    adjust: { ...DEFAULT_ADJUST, exposure: 0.4, contrast: 0.2 },
    grade: { lift: [0, 0, 0], gamma: [0, 0, 0], gain: [0.1, 0, -0.1] },
    filter: { id: 'warm', intensity: 0.6 },
    cutout: { enabled: true, mode: 'portrait' },
    chroma: { enabled: true, color: '#00ff00', similarity: 0.3 },
    effects: [{ id: 'glow', params: { amount: 0.5 } }],
    masks: [{ id: 'm1', shape: 'circle', x: 0, y: 0, w: 0.5, h: 0.5 }],
    crop: { l: 0.1, t: 0.05, r: 0.1, b: 0.05 },
    removal: { strokes: [] },
    retouch: { smooth: 0.3 },
    faceShape: { jaw: 0.1 },
    hairColor: { hue: 20 },
    bodyShape: { waist: 0.1 },
    makeup: { lip: 0.2 },
    stylize: { id: 'toon' },
    motionBlur: { amount: 0.5 },
    denoise: { amount: 0.4 },
    relight: { amount: 0.3 },
    enhance: { amount: 0.2 },
    reversed: true,
    freeze: false,
    volume: 0.7,
    fadeIn: 0.2 * US,
    fadeOut: 0.3 * US,
    keyframes: {
      'transform.x': [{ t: 0, v: 0 }, { t: 4 * US, v: 0.25 }],
      opacity: [{ t: 0, v: 0.5 }, { t: 4 * US, v: 1 }],
      'adjust.exposure': [{ t: 0, v: 0 }, { t: 4 * US, v: 0.5 }],
    },
  });
  const fxClip = makeClip('effect', { id: 'fx1', start: 1 * US, duration: 6 * US, effect: 'blur' });
  const filterClip = makeClip('filter', { id: 'fl1', start: 2 * US, duration: 4 * US, filter: 'mono' });
  const adjClip = makeClip('adjust', { id: 'ad1', start: 0, duration: 8 * US });
  vTrack.clips.push(clip);
  fxTrack.clips.push(fxClip);
  filterTrack.clips.push(filterClip);
  adjTrack.clips.push(adjClip);
  p.tracks = [adjTrack, filterTrack, fxTrack, vTrack];
  return { project: p, clip, vTrack };
}

describe('sliceProject includeLookTracks', () => {
  it('keeps overlapping look tracks by default and excludes them when includeLookTracks is false', () => {
    const { project, clip } = makeTestProject();

    const withLook = sliceProject(project, clip.start, T.clipEnd(clip), {
      keep: new Set([clip.id]),
    });
    const withLookIds = withLook.tracks.flatMap((t) => t.clips.map((c) => c.id));
    expect(withLookIds).toEqual(expect.arrayContaining(['c1', 'fx1', 'fl1', 'ad1']));

    const isolated = sliceProject(project, clip.start, T.clipEnd(clip), {
      keep: new Set([clip.id]),
      includeLookTracks: false,
    });
    const isolatedIds = isolated.tracks.flatMap((t) => t.clips.map((c) => c.id));
    expect(isolatedIds).toEqual(['c1']);
    expect(isolated.end).toBe(clip.duration);
    expect(isolated.tracks.flatMap((t) => t.clips)[0].start).toBe(0);
  });
});

describe('FFmpeg alpha export args', () => {
  it('forces software libvpx-vp9 with yuva420p and -auto-alt-ref 0 when vp9 alpha is true', () => {
    const picked = selectVideoEncoder('vp9', ['vp9_qsv', 'libvpx-vp9'], { alpha: true });
    expect(picked).toEqual({ encoder: 'libvpx-vp9', hardware: false });

    // Without alpha, existing hardware preference is preserved.
    const opaquePicked = selectVideoEncoder('vp9', ['vp9_qsv', 'libvpx-vp9']);
    expect(opaquePicked).toEqual({ encoder: 'vp9_qsv', hardware: true });

    const args = buildFfmpegArgs({
      outputPath: 'out.webm',
      width: 640,
      height: 360,
      fps: 30,
      codec: 'vp9',
      format: 'webm',
      alpha: true,
      qualityMode: 'crf',
      crf: 24,
      hasAudio: true,
      audioInput: 'a.wav',
      availableEncoders: ['vp9_qsv', 'libvpx-vp9'],
    });
    expect(args).toContain('libvpx-vp9');
    expect(args).not.toContain('vp9_qsv');
    expect(args).toContain('vflip,format=yuva420p');
    const pixIdx = args.indexOf('-pix_fmt');
    expect(args.lastIndexOf('-pix_fmt')).toBeGreaterThan(pixIdx);
    expect(args[args.lastIndexOf('-pix_fmt') + 1]).toBe('yuva420p');
    const altRefIdx = args.indexOf('-auto-alt-ref');
    expect(altRefIdx).toBeGreaterThan(-1);
    expect(args[altRefIdx + 1]).toBe('0');
    expect(args).toContain('libopus');
  });

  it('builds ProRes 4444 MOV args with yuva444p10le, -profile:v 4444, -alpha_bits 16, and pcm_s24le', () => {
    const args = buildFfmpegArgs({
      outputPath: 'out.mov',
      width: 640,
      height: 360,
      fps: 30,
      codec: 'prores_4444',
      format: 'mov',
      alpha: true,
      hasAudio: true,
      audioInput: 'a.wav',
      availableEncoders: ['prores_ks'],
    });
    expect(args).toContain('prores_ks');
    expect(args).toContain('vflip,format=yuva444p10le');
    expect(args.slice(args.indexOf('-profile:v'), args.indexOf('-profile:v') + 2)).toEqual(['-profile:v', '4444']);
    expect(args.slice(args.indexOf('-alpha_bits'), args.indexOf('-alpha_bits') + 2)).toEqual(['-alpha_bits', '16']);
    expect(args).toContain('pcm_s24le');
    expect(args).not.toContain('-g');
  });

  it('exposes alpha metadata in export-spec without altering existing presets', () => {
    expect(supportsAlpha('webm', 'vp9')).toBe(true);
    expect(supportsAlpha('mov', 'prores_4444')).toBe(true);
    expect(supportsAlpha('mp4', 'avc')).toBe(false);
    expect(isProresCodec('prores_4444')).toBe(true);
    expect(ALPHA_OUTPUTS.webm_vp9.previewable).toBe(true);
    expect(ALPHA_OUTPUTS.mov_prores_4444.previewable).toBe(false);
  });
});

describe('render-cache path safety', () => {
  it('sanitizes traversal attempts and rejects unsupported extensions', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sibcut-rip-'));
    try {
      expect(safeSegment('../evil/proj', 'project')).toBe('_evil_proj');
      const allowed = [];
      const out = await createRenderCachePath({
        rendersRoot: root,
        projectId: '../../escape',
        fileName: '..\\..\\my clip?.webm',
        allowPath: (p) => allowed.push(p),
      });
      const rel = path.relative(root, out);
      expect(rel.startsWith('..')).toBe(false);
      expect(path.isAbsolute(rel)).toBe(false);
      expect(out.endsWith('.webm')).toBe(true);
      expect(allowed).toEqual([out]);
      expect(() => resolveRenderCachePath(root, 'p1', 'bad.exe')).toThrow(/Unsupported render file type/);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('Render in place clip baking & single-step Undo/Redo', () => {
  it('defaults alpha clips to webm_vp9 and opaque clips to mp4_h264', () => {
    expect(clipNeedsAlpha(makeClip('video'))).toBe(false);
    expect(defaultRenderPreset(makeClip('video'))).toBe('mp4_h264');
    expect(defaultRenderPreset(makeClip('video', { cutout: { enabled: true } }))).toBe('webm_vp9');
    expect(defaultRenderPreset(makeClip('video', { chroma: { enabled: true } }))).toBe('webm_vp9');
    expect(defaultRenderPreset(makeClip('video', { masks: [{ shape: 'circle' }] }))).toBe('webm_vp9');
    expect(defaultRenderPreset(makeClip('text'))).toBe('webm_vp9');
    expect(defaultRenderPreset(makeClip('sticker'))).toBe('webm_vp9');
    expect(defaultRenderPreset(makeClip('avatar'))).toBe('webm_vp9');
  });

  it('strips live transform/opacity/blend/anims from video slice and keeps them baked for text/compound', () => {
    const { project, clip } = makeTestProject();
    const { slice, bakeTransform } = buildIsolatedClipSlice(project, clip);
    expect(bakeTransform).toBe(false);
    const slicedClip = T.findClip(slice, 'c1').clip;
    expect(slicedClip.transform).toEqual(DEFAULT_TRANSFORM);
    expect(slicedClip.opacity).toBe(1);
    expect(slicedClip.blend).toBe('normal');
    expect(slicedClip.animIn).toBeNull();
    expect(slicedClip.animOut).toBeNull();
    expect(slicedClip.animLoop).toBeNull();
    expect(slicedClip.keyframes).toEqual({ 'adjust.exposure': clip.keyframes['adjust.exposure'] });
    expect(slicedClip.cutout).toEqual(clip.cutout);

    const textClip = makeClip('text', { id: 't1', start: 0, duration: 2 * US, transform: { x: 0.3, y: 0.2, scale: 1.5, rotation: 5, flipH: false, flipV: false } });
    const p2 = createProject();
    const vt = makeTrack('text');
    vt.clips.push(textClip);
    p2.tracks = [vt];
    const tSlice = buildIsolatedClipSlice(p2, textClip);
    expect(tSlice.bakeTransform).toBe(true);
    expect(T.findClip(tSlice.slice, 't1').clip.transform).toEqual(textClip.transform);
  });

  it('commits new asset + replaced clip in one undoable step and restores exact original clip on Undo', () => {
    const { project } = makeTestProject();
    const originalSnapshot = structuredClone(T.findClip(project, 'c1').clip);
    const store = new EditorStore(project);
    const renderedAsset = {
      id: 'a_render_1',
      kind: 'video',
      name: 'clip.webm',
      hash: 'hr1',
      duration: 4 * US,
      width: 1920,
      height: 1080,
      fps: 30,
      hasAudio: true,
      hasVideo: true,
      sourcePath: 'C:\\cache\\renders\\p1\\clip.webm',
    };

    const ok = commitRenderInPlace(store, 'c1', renderedAsset, {
      projectId: store.project.id,
      bakeTransform: false,
      bakedAudio: true,
    });
    expect(ok).toBe(true);
    expect(store.history.undoStack.length).toBe(1);
    expect(store.project.assets.a_render_1.origin).toBe('render');

    const replaced = T.findClip(store.project, 'c1').clip;
    expect(replaced.type).toBe('video');
    expect(replaced.assetId).toBe('a_render_1');
    expect(replaced.in).toBe(0);
    expect(replaced.speed).toBe(1);
    expect(replaced.speedCurve).toBeUndefined();
    expect(replaced.adjust).toEqual(DEFAULT_ADJUST);
    expect(replaced.grade).toBeNull();
    expect(replaced.filter).toBeNull();
    expect(replaced.cutout).toBeNull();
    expect(replaced.chroma).toBeNull();
    expect(replaced.effects).toEqual([]);
    expect(replaced.masks).toEqual([]);
    expect(replaced.crop).toEqual({ l: 0, t: 0, r: 0, b: 0 });
    expect(replaced.reversed).toBe(false);
    expect(replaced.freeze).toBe(false);
    expect(replaced.volume).toBe(1);
    expect(replaced.fadeIn).toBe(0);
    expect(replaced.fadeOut).toBe(0);
    // Live transform & animation kept for video clips.
    expect(replaced.transform).toEqual(originalSnapshot.transform);
    expect(replaced.opacity).toBe(originalSnapshot.opacity);
    expect(replaced.blend).toBe(originalSnapshot.blend);
    expect(Object.keys(replaced.keyframes).sort()).toEqual(['opacity', 'transform.x']);

    // Single Undo restores the exact original clip and removes the rendered asset.
    expect(store.undo()).toBe('Render in place');
    expect(store.project.assets.a_render_1).toBeUndefined();
    expect(T.findClip(store.project, 'c1').clip).toEqual(originalSnapshot);

    // Single Redo restores the rendered clip cleanly.
    expect(store.redo()).toBe('Render in place');
    expect(store.project.assets.a_render_1.id).toBe('a_render_1');
    expect(T.findClip(store.project, 'c1').clip.assetId).toBe('a_render_1');
  });

  it('refuses to commit when track is locked or clip was deleted', () => {
    const { project } = makeTestProject();
    const store = new EditorStore(project);
    const asset = { id: 'a_render_2', kind: 'video', name: 'x.webm', hash: 'h2', duration: 4 * US, width: 1920, height: 1080, fps: 30, hasAudio: false, hasVideo: true };

    T.findClip(store.project, 'c1').track.locked = true;
    expect(commitRenderInPlace(store, 'c1', asset, { projectId: store.project.id })).toBe(false);
    expect(store.project.assets.a_render_2).toBeUndefined();

    T.findClip(store.project, 'c1').track.locked = false;
    expect(commitRenderInPlace(store, 'missing', asset, { projectId: store.project.id })).toBe(false);
  });

  it('resets transform/opacity/blend/keyframes when applyRenderedClip bakes transform', () => {
    const { clip } = makeTestProject();
    applyRenderedClip(clip, 'a_baked', { bakeTransform: true, bakedAudio: true });
    expect(clip.transform).toEqual(DEFAULT_TRANSFORM);
    expect(clip.opacity).toBe(1);
    expect(clip.blend).toBe('normal');
    expect(clip.animIn).toBeNull();
    expect(clip.keyframes).toEqual({});
  });
});

describe('timeline context menu Render in place entry', () => {
  function openMenuFor(clip, { locked = false } = {}) {
    capturedMenus.length = 0;
    const p = createProject();
    const t = makeTrack(clip.type === 'audio' ? 'audio' : clip.type === 'text' ? 'text' : 'video', { locked });
    t.clips.push(clip);
    p.tracks = [t];
    const store = new EditorStore(p);
    const actions = {
      renderInPlace: vi.fn(),
      hasClipboard: () => false,
      hasAttributes: () => false,
    };
    const commands = { keyFor: () => '' };
    openClipMenu({ store, actions, commands }, {}, clip.id);
    return { items: capturedMenus[0]?.items || [], actions };
  }

  it('places Render in place... between Replace clip and Create compound clip', () => {
    const clip = makeClip('video', { id: 'c1', assetId: 'a1' });
    const { items, actions } = openMenuFor(clip);
    const labels = items.map((i) => (typeof i === 'string' ? i : i.label));
    const replaceIdx = labels.indexOf('Replace clip');
    const ripIdx = labels.indexOf('Render in place...');
    const compoundIdx = labels.indexOf('Create compound clip');
    expect(replaceIdx).toBeGreaterThan(-1);
    expect(ripIdx).toBeGreaterThan(replaceIdx);
    expect(compoundIdx).toBeGreaterThan(ripIdx);
    expect(items[ripIdx].disabled).toBe(false);
    items[ripIdx].onSelect();
    expect(actions.renderInPlace).toHaveBeenCalledWith('c1');
  });

  it('disables Render in place... on locked tracks and omits it for audio clips', () => {
    const lockedRes = openMenuFor(makeClip('video', { id: 'c1' }), { locked: true });
    const ripItem = lockedRes.items.find((i) => i?.label === 'Render in place...');
    expect(ripItem?.disabled).toBe(true);

    const audioRes = openMenuFor(makeClip('audio', { id: 'au1' }));
    expect(audioRes.items.find((i) => i?.label === 'Render in place...')).toBeUndefined();
    expect(SUPPORTED_CLIP_TYPES.has('audio')).toBe(false);
  });
});

describe('cutout disk cache failure cleanup (#97 #1)', () => {
  it('removes frameIdx from knownFramesByKey when a disk write or read fails', async () => {
    const mc = new MatteCache({ maxBytes: 1024 * 1024 });
    const asset = { id: 'a_fail', fingerprint: 'fp-fail', fps: 30, duration: 2 * US, width: 64, height: 64 };
    const diskKey = mc._diskKeyFor(asset);
    mc._diskCache = () => ({
      write: async () => { throw new Error('ENOSPC'); },
      read: async () => { throw new Error('EIO'); },
    });

    // Write failure drops frame 3 from knownFramesByKey.
    mc._recordCachedFrame(diskKey, 3, 10, 30);
    expect(mc.hasDiskFrame(asset, 3)).toBe(true);
    mc._enqueueDiskWrite(diskKey, 3, new Uint8Array(16), 4, 4);
    await new Promise((r) => setTimeout(r, 20));
    expect(mc.hasDiskFrame(asset, 3)).toBe(false);

    // Read failure drops frame 5 from knownFramesByKey.
    mc._recordCachedFrame(diskKey, 5, 10, 30);
    expect(mc.hasDiskFrame(asset, 5)).toBe(true);
    const hit = await mc.loadFromDisk(asset, 5, { assetId: asset.id });
    expect(hit).toBeNull();
    expect(mc.hasDiskFrame(asset, 5)).toBe(false);
    mc.dispose();
  });
});
