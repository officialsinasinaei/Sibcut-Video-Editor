import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { showItemInFolder, openPath, getDesktopShell } from '../src/desktop/bridge.js';
import { US } from '../src/lib/time.js';
import { createProject, makeClip, makeTrack } from '../src/model/project.js';

const mockEnsureDenoised = vi.hoisted(() => vi.fn());
vi.mock('../src/media/dpdfnet.js', () => ({
  ensureDenoised: (...args) => mockEnsureDenoised(...args),
  deinterleaveChannels: (pcm, channels) => {
    const frames = Math.floor(pcm.length / channels);
    return Array.from({ length: channels }, () => new Float32Array(frames));
  },
  blendDryWet: (dry) => dry,
}));

const { mixChunks } = await import('../src/engine/audio-mix.js');

describe('desktop shell bridge (showItemInFolder / openPath)', () => {
  afterEach(() => {
    delete window.sibcutDesktop;
  });

  it('returns clear error when desktop shell bridge is unavailable', async () => {
    delete window.sibcutDesktop;
    expect(getDesktopShell()).toBeNull();
    expect(await showItemInFolder('C:/exports/video.mp4')).toEqual({
      ok: false,
      error: expect.stringMatching(/unavailable/i),
    });
    expect(await openPath('C:/exports/video.mp4')).toEqual({
      ok: false,
      error: expect.stringMatching(/unavailable/i),
    });
  });

  it('forwards valid calls and surfaces failures from IPC or thrown errors', async () => {
    window.sibcutDesktop = {
      isDesktop: true,
      shell: {
        showItemInFolder: vi.fn(async () => ({ ok: true })),
        openPath: vi.fn(async () => ({ ok: false, error: 'File does not exist.' })),
      },
    };
    expect(await showItemInFolder('C:/exports/a.mp4')).toEqual({ ok: true });
    expect(window.sibcutDesktop.shell.showItemInFolder).toHaveBeenCalledWith('C:/exports/a.mp4');
    expect(await openPath('C:/exports/missing.mp4')).toEqual({ ok: false, error: 'File does not exist.' });

    window.sibcutDesktop.shell.showItemInFolder.mockRejectedValueOnce(new Error('IPC down'));
    expect(await showItemInFolder('C:/exports/a.mp4')).toEqual({ ok: false, error: 'IPC down' });
  });
});

describe('electron/main.cjs & preload.cjs shell action IPC contracts', () => {
  const mainSrc = fs.readFileSync(path.resolve('electron/main.cjs'), 'utf8');
  const preloadSrc = fs.readFileSync(path.resolve('electron/preload.cjs'), 'utf8');

  it('registers validated showItemInFolder and openPath handlers with extension allowlist', () => {
    expect(mainSrc).toContain("ipcMain.handle('sibcut:shell-show-item-in-folder'");
    expect(mainSrc).toContain("ipcMain.handle('sibcut:shell-open-path'");
    expect(mainSrc).toContain('validateExistingAbsoluteFile');
    expect(mainSrc).toContain('path.isAbsolute(filePath)');
    expect(mainSrc).toContain('st.isFile()');
    expect(mainSrc).toContain('ALLOWED_SHELL_OPEN_EXTS');
    expect(mainSrc).toContain('shell.showItemInFolder(check.resolved)');
    expect(mainSrc).toContain('shell.openPath(check.resolved)');
  });

  it('exposes shell.showItemInFolder and shell.openPath in preload.cjs', () => {
    expect(preloadSrc).toContain("showItemInFolder: (filePath) => ipcRenderer.invoke('sibcut:shell-show-item-in-folder', filePath)");
    expect(preloadSrc).toContain("openPath: (filePath) => ipcRenderer.invoke('sibcut:shell-open-path', filePath)");
  });
});

describe('audio-mix denoisedAssets cleanup', () => {
  it('clears denoisedAssets map in mixChunks finally block after processing denoised audio', async () => {
    const sr = 8000;
    const frames = 2000;
    mockEnsureDenoised.mockResolvedValueOnce({
      pcm: new Float32Array(frames),
      sampleRate: sr,
      channels: 1,
    });
    const p = createProject();
    p.assets.a = { id: 'a', kind: 'audio', name: 'a', hasAudio: true, duration: US };
    const track = makeTrack('audio');
    const clip = makeClip('audio', { assetId: 'a', start: 0, duration: US / 4 });
    clip.audioFx = { denoise: { on: true, amount: 80 } };
    track.clips.push(clip);
    p.tracks.push(track);

    const openSource = async () => ({
      sampleRate: sr,
      async *read() {
        yield { timestamp: 0, sampleRate: sr, channels: [new Float32Array(frames).fill(0.2)] };
      },
      close() {},
    });

    const clearedSizes = [];
    const origClear = Map.prototype.clear;
    const spy = vi.spyOn(Map.prototype, 'clear').mockImplementation(function () {
      clearedSizes.push(this.size);
      return origClear.call(this);
    });
    try {
      const chunks = [];
      for await (const c of mixChunks(p, null, { sampleRate: sr, channels: 1, openSource })) {
        chunks.push(c);
      }
      expect(chunks.length).toBeGreaterThan(0);
      expect(mockEnsureDenoised).toHaveBeenCalledTimes(1);
      // active (1), denoisedAssets (1), sources (1) are all cleared in finally.
      expect(clearedSizes.filter((n) => n === 1).length).toBeGreaterThanOrEqual(2);
    } finally {
      spy.mockRestore();
    }
  });
});
