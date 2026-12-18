import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { Library } from '../src/storage/library.js';
import { memoryBackend } from '../src/storage/backends.js';
import { exportProjectBundle, importProjectBundle } from '../src/storage/bundle.js';
import { readZip } from '../src/storage/zip.js';
import { createProject, makeClip } from '../src/model/project.js';
import { mainTrack } from '../src/model/timeline.js';
import { createMediaActions } from '../src/ui/media-actions.js';
import { getDesktopMedia } from '../src/desktop/bridge.js';
import { US } from '../src/lib/time.js';

const require = createRequire(import.meta.url);
const { createMediaHandlers, registerMediaIpc } = require('../electron/media-ipc.cjs');

/** Build a minimal valid 16-bit mono PCM WAV buffer (8 kHz, 0.1s). */
function makeWavBytes(sampleCount = 800, fill = 1000) {
  const dataSize = sampleCount * 2;
  const buf = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buf);
  const writeStr = (off, s) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, 8000, true);
  view.setUint32(28, 16000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);
  for (let i = 0; i < sampleCount; i++) view.setInt16(44 + i * 2, fill, true);
  return new Uint8Array(buf);
}

/** Create a sibcutDesktop mock backed by a virtual filesystem map (path -> Uint8Array). */
function createMockDesktopSeam(virtualFiles, { onPick } = {}) {
  const pathMap = new WeakMap();
  return {
    isDesktop: true,
    platform: 'win32',
    arch: 'x64',
    media: {
      pickFiles: vi.fn(async (opts) => {
        if (onPick) return onPick(opts);
        return { canceled: true, files: [] };
      }),
      statPaths: vi.fn(async (filePaths) => {
        const list = Array.isArray(filePaths) ? filePaths : [filePaths];
        return list.map((p) => {
          const bytes = virtualFiles.get(p);
          if (!bytes) return { path: p, exists: false };
          return {
            path: p,
            exists: true,
            isFile: true,
            size: bytes.byteLength,
            lastModified: 1700000000000,
            name: p.split(/[\\/]/).pop(),
          };
        });
      }),
      readFile: vi.fn(async (filePath) => {
        const bytes = virtualFiles.get(filePath);
        return bytes ? new Uint8Array(bytes) : null;
      }),
      getPathForFile: vi.fn((file) => pathMap.get(file) || null),
    },
    _bindFilePath(file, winPath) {
      pathMap.set(file, winPath);
    },
  };
}

describe('electron/media-ipc handlers', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sibcut-media-ipc-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('registers IPC channels and handles pickFiles, statPaths, and readFile', async () => {
    const samplePath = path.join(tmpDir, 'clip.wav');
    const wav = makeWavBytes(400);
    fs.writeFileSync(samplePath, wav);

    const showOpenDialog = vi.fn(async () => ({
      canceled: false,
      filePaths: [samplePath],
    }));

    const registered = new Map();
    const ipcMain = {
      handle: (channel, fn) => registered.set(channel, fn),
    };

    const handlers = registerMediaIpc(ipcMain, {
      dialog: { showOpenDialog },
      getWindow: () => ({}),
    });

    expect(registered.has('sibcut:media-pick-files')).toBe(true);
    expect(registered.has('sibcut:media-stat')).toBe(true);
    expect(registered.has('sibcut:media-read')).toBe(true);

    const picked = await handlers.pickFiles(null, { multiple: true });
    expect(picked.canceled).toBe(false);
    expect(picked.files).toHaveLength(1);
    expect(picked.files[0]).toMatchObject({
      path: samplePath,
      name: 'clip.wav',
      exists: true,
      size: wav.byteLength,
    });

    const missingPath = path.join(tmpDir, 'moved.wav');
    handlers.allowPath(missingPath);
    const stats = await handlers.statPaths(null, [samplePath, missingPath, 'relative.wav']);
    expect(stats[0].exists).toBe(true);
    expect(stats[1].exists).toBe(false);
    expect(stats[2].exists).toBe(false);

    const full = await handlers.readFile(null, samplePath);
    expect(full).toBeInstanceOf(Uint8Array);
    expect(full.byteLength).toBe(wav.byteLength);

    const slice = await handlers.readFile(null, samplePath, { start: 0, end: 4 });
    expect(new TextDecoder().decode(slice)).toBe('RIFF');

    expect(await handlers.readFile(null, missingPath)).toBeNull();
    await expect(handlers.readFile(null, 'relative.wav')).rejects.toThrow(/absolute path/i);
    await handlers.closeAllHandles();
  });

  it('handles canceled pickFiles dialog', async () => {
    const handlers = createMediaHandlers({
      dialog: { showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })) },
      getWindow: () => ({}),
    });
    const res = await handlers.pickFiles(null, { multiple: false, kind: 'video' });
    expect(res).toEqual({ canceled: true, files: [] });
  });
});

describe('desktop media linking via sibcutDesktop seam', () => {
  let virtualFiles;
  let bridge;
  let backend;
  let library;

  beforeEach(() => {
    virtualFiles = new Map();
    bridge = createMockDesktopSeam(virtualFiles);
    window.sibcutDesktop = bridge;
    backend = memoryBackend();
    library = new Library(backend, { cache: null });
  });

  afterEach(() => {
    delete window.sibcutDesktop;
  });

  it('imports media by Windows path via native picker and Explorer drop with zero duplicate copying', async () => {
    const pickerPath = 'C:\\Users\\Editor\\Videos\\voiceover.wav';
    const dropPath = 'D:\\Footage\\music.wav';
    const wav1 = makeWavBytes(800, 500);
    const wav2 = makeWavBytes(1000, 900);
    virtualFiles.set(pickerPath, wav1);
    virtualFiles.set(dropPath, wav2);

    expect(getDesktopMedia()).toBe(bridge.media);

    // 1. Native picker path import
    const pickedAsset = await library.importPath(pickerPath);
    expect(pickedAsset.kind).toBe('audio');
    expect(pickedAsset.sourcePath).toBe(pickerPath);
    expect(pickedAsset.name).toBe('voiceover.wav');

    // 2. File Explorer drag-and-drop import (File resolved via webUtils.getPathForFile seam)
    const droppedFile = new File([wav2], 'music.wav', { type: 'audio/wav' });
    bridge._bindFilePath(droppedFile, dropPath);
    const droppedAsset = await library.importFile(droppedFile);
    expect(droppedAsset.kind).toBe('audio');
    expect(droppedAsset.sourcePath).toBe(dropPath);

    // Zero duplicate copying into backend storage
    expect(backend.writes).toBe(0);
    expect(await backend.list('media')).toEqual([]);

    // Project persistence preserves sourcePath, and mediaBlob reads from sourcePath after releaseMedia()
    const project = createProject({ name: 'Desktop Linking' });
    project.assets[pickedAsset.id] = pickedAsset;
    project.assets[droppedAsset.id] = droppedAsset;
    await library.saveProject(project);
    library.releaseMedia();

    const reopened = await library.openProject(project.id);
    expect(reopened.assets[pickedAsset.id].sourcePath).toBe(pickerPath);
    expect(reopened.assets[droppedAsset.id].sourcePath).toBe(dropPath);

    const blob = await library.mediaBlob(reopened.assets[droppedAsset.id], { keep: false });
    expect(blob.size).toBe(wav2.byteLength);
    expect(bridge.media.readFile).toHaveBeenCalledWith(dropPath);
  });

  it('detects moved/renamed source files as missing and relinks via native file picker', async () => {
    const oldPath = 'C:\\Media\\raw-take.wav';
    const newPath = 'C:\\Media\\Archive\\raw-take-renamed.wav';
    const wav = makeWavBytes(800, 1234);
    virtualFiles.set(oldPath, wav);

    const asset = await library.importPath(oldPath);
    const project = createProject({ name: 'Relink Test' });
    project.assets[asset.id] = asset;
    const clip = makeClip('audio', { assetId: asset.id, start: 0, duration: US });
    mainTrack(project).clips.push(clip);

    // Initially present
    expect(await library.missingMedia(Object.values(project.assets))).toEqual([]);

    // Move / rename file on disk
    virtualFiles.delete(oldPath);
    virtualFiles.set(newPath, wav);

    const missing = await library.missingMedia(Object.values(project.assets));
    expect(missing).toHaveLength(1);
    expect(missing[0].id).toBe(asset.id);

    // Mock store & media service for createMediaActions
    const listeners = new Set();
    const store = {
      project,
      nest: [],
      update: (_label, fn) => fn(project),
      projectForSave: () => project,
    };
    const media = {
      missing: new Set(),
      emit: vi.fn((ev) => {
        for (const fn of listeners) fn(ev);
      }),
      forget: vi.fn(),
    };
    const actions = createMediaActions({ library, store, media });

    const count = await actions.checkMissingMedia({ notify: false });
    expect(count).toBe(1);
    expect(media.missing.has(asset.hash)).toBe(true);

    // Relink via native file picker
    bridge.media.pickFiles.mockResolvedValueOnce({
      canceled: false,
      files: [{ path: newPath, name: 'raw-take-renamed.wav' }],
    });

    const relinked = await actions.replaceAssetFile(asset.id);
    expect(relinked).not.toBeNull();
    expect(relinked.sourcePath).toBe(newPath);
    expect(backend.writes).toBe(0);

    // Clip now points to relinked asset and missing state is cleared
    expect(mainTrack(project).clips[0].assetId).toBe(relinked.id);
    expect(media.missing.has(relinked.hash)).toBe(false);
    expect(await library.missingMedia(Object.values(project.assets))).toEqual([]);
  });

  it('collects and copies all path-referenced Media Assets into Portable Bundle (.zip)', async () => {
    const pathA = 'E:\\Shoots\\take-a.wav';
    const pathMissing = 'E:\\Shoots\\missing.wav';
    const wavA = makeWavBytes(800, 321);
    virtualFiles.set(pathA, wavA);

    const assetA = await library.importPath(pathA);
    const missingAsset = {
      ...assetA,
      id: 'a_missing',
      name: 'missing.wav',
      hash: 'deadbeef1234',
      sourcePath: pathMissing,
    };

    const project = createProject({ name: 'Bundle Export' });
    project.assets[assetA.id] = assetA;
    project.assets[missingAsset.id] = missingAsset;
    await library.saveProject(project);
    library.releaseMedia();

    const { blob, missing } = await exportProjectBundle(library, project.id);
    expect(missing).toEqual(['missing.wav']);

    const entries = await readZip(blob);
    const names = entries.map((e) => e.name);
    expect(names).toContain(`media/${assetA.hash}.${assetA.ext}`);
    expect(names).toContain('project.json');

    const packedProject = JSON.parse(await (await entries.find((e) => e.name === 'project.json').blob()).text());
    expect(packedProject.assets[assetA.id].sourcePath).toBeUndefined();

    // Importing the Portable Bundle on another library stores the collected media
    const targetBackend = memoryBackend();
    const targetLibrary = new Library(targetBackend, { cache: null });
    const imported = await importProjectBundle(targetLibrary, blob);
    expect(imported.missing).toEqual(['missing.wav']);
    const restoredAsset = Object.values(imported.project.assets).find((a) => a.hash === assetA.hash);
    expect(restoredAsset).toBeDefined();
    expect(restoredAsset.sourcePath).toBeUndefined();
    const restoredBlob = await targetLibrary.mediaBlob(restoredAsset);
    expect(restoredBlob.size).toBe(wavA.byteLength);
  });
});
