import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { getDesktopLaunch } from '../src/desktop/bridge.js';
import { handleDesktopLaunchRequest, installDesktopLaunch } from '../src/desktop/launch.js';
import { openSibcutProjectFromPath } from '../src/storage/desktop-project.js';

const require = createRequire(import.meta.url);
const {
  parseLaunchArgs,
  createLaunchCoordinator,
  classifyLaunchPath,
  getMimeTypeForPath,
} = require('../electron/launch-args.cjs');

function createMockSibcutDesktop({ pending = null, projectFiles = {}, mediaFiles = {} } = {}) {
  const listeners = new Set();
  const readFile = vi.fn(async (filePath) => {
    if (Object.prototype.hasOwnProperty.call(projectFiles, filePath)) {
      return projectFiles[filePath];
    }
    return null;
  });
  const readMediaFile = vi.fn(async (filePath) => {
    if (Object.prototype.hasOwnProperty.call(mediaFiles, filePath)) {
      return mediaFiles[filePath];
    }
    return null;
  });
  const consumePending = vi.fn(async () => pending);
  const onOpenRequest = vi.fn((cb) => {
    listeners.add(cb);
    return () => listeners.delete(cb);
  });

  return {
    isDesktop: true,
    platform: 'win32',
    arch: 'x64',
    projectFiles: {
      readFile,
    },
    launch: {
      consumePending,
      readMediaFile,
      onOpenRequest,
    },
    _emitOpenRequest(req) {
      for (const cb of listeners) cb(req);
    },
    _listenerCount() {
      return listeners.size;
    },
  };
}

describe('electron/launch-args.cjs', () => {
  it('parses cold-launch .sibcut project arguments and ignores flags', () => {
    const parsed = parseLaunchArgs(
      ['C:\\Program Files\\Sibcut\\Sibcut.exe', '--allow-file-access-from-files', '"C:\\Users\\Ada\\Videos\\Edit.sibcut"'],
      { defaultApp: false },
    );

    expect(parsed.projectPath).toBe('C:\\Users\\Ada\\Videos\\Edit.sibcut');
    expect(parsed.mediaPaths).toEqual([]);
    expect(parsed.items).toEqual([
      { kind: 'project', filePath: 'C:\\Users\\Ada\\Videos\\Edit.sibcut' },
    ]);
  });

  it('parses dev-mode defaultApp argv and supported video/audio/image extensions', () => {
    const parsed = parseLaunchArgs(
      [
        'electron.exe',
        '.',
        '--inspect=9229',
        'C:\\Clips\\intro.mp4',
        'C:\\Clips\\broll.MOV',
        'C:\\Clips\\clip.webm',
        'C:\\Clips\\raw.mkv',
        'C:\\Clips\\notes.txt',
        'C:\\Clips\\intro.mp4',
      ],
      { defaultApp: true },
    );

    expect(parsed.projectPath).toBeNull();
    expect(parsed.mediaPaths).toEqual([
      'C:\\Clips\\intro.mp4',
      'C:\\Clips\\broll.MOV',
      'C:\\Clips\\clip.webm',
      'C:\\Clips\\raw.mkv',
    ]);
    expect(parsed.items.map((i) => [i.kind, i.mediaKind])).toEqual([
      ['media', 'video'],
      ['media', 'video'],
      ['media', 'video'],
      ['media', 'video'],
    ]);
  });

  it('resolves relative paths against cwd and ignores main.cjs entry', () => {
    const parsed = parseLaunchArgs(
      ['electron.exe', 'electron/main.cjs', 'clip.mp4'],
      { defaultApp: false, cwd: 'C:\\Workspace' },
    );

    expect(parsed.mediaPaths.length).toBe(1);
    expect(parsed.mediaPaths[0]).toMatch(/Workspace[\\/]clip\.mp4$/);
  });

  it('classifies extensions and resolves MIME types', () => {
    expect(classifyLaunchPath('demo.SIBCUT')).toEqual({ kind: 'project', ext: '.sibcut' });
    expect(classifyLaunchPath('video.mkv')).toEqual({ kind: 'media', mediaKind: 'video', ext: '.mkv' });
    expect(classifyLaunchPath('song.flac')).toEqual({ kind: 'media', mediaKind: 'audio', ext: '.flac' });
    expect(classifyLaunchPath('cover.png')).toEqual({ kind: 'media', mediaKind: 'image', ext: '.png' });
    expect(classifyLaunchPath('readme.md')).toBeNull();
    expect(getMimeTypeForPath('clip.mp4')).toBe('video/mp4');
    expect(getMimeTypeForPath('clip.mov')).toBe('video/quicktime');
  });

  it('coordinates cold-launch queue and second-instance dispatch without dropping requests', () => {
    const coordinator = createLaunchCoordinator();
    const sent = [];

    expect(coordinator.isRendererReady()).toBe(false);
    coordinator.enqueue(parseLaunchArgs(['Sibcut.exe', 'C:\\Projects\\a.sibcut'], { defaultApp: false }));
    coordinator.dispatchOrQueue(
      parseLaunchArgs(['Sibcut.exe', 'C:\\Clips\\b.mp4'], { defaultApp: false }),
      (req) => sent.push(req),
    );
    expect(sent).toEqual([]);

    const drained = coordinator.consumePending();
    expect(coordinator.isRendererReady()).toBe(true);
    expect(drained.projectPath).toBe('C:\\Projects\\a.sibcut');
    expect(drained.mediaPaths).toEqual(['C:\\Clips\\b.mp4']);
    expect(coordinator.consumePending()).toBeNull();

    coordinator.dispatchOrQueue(
      parseLaunchArgs(['Sibcut.exe', 'C:\\Clips\\c.webm'], { defaultApp: false }),
      (req) => sent.push(req),
    );
    expect(sent).toEqual([
      {
        items: [{ kind: 'media', mediaKind: 'video', filePath: 'C:\\Clips\\c.webm' }],
        projectPath: null,
        mediaPaths: ['C:\\Clips\\c.webm'],
      },
    ]);

    coordinator.resetRenderer();
    expect(coordinator.isRendererReady()).toBe(false);
  });
});

describe('Explorer integration over sibcutDesktop bridge', () => {
  afterEach(() => {
    delete window.sibcutDesktop;
  });

  it('exposes sibcutDesktop.launch via getDesktopLaunch()', () => {
    expect(getDesktopLaunch()).toBeNull();
    const bridge = createMockSibcutDesktop();
    window.sibcutDesktop = bridge;
    expect(getDesktopLaunch()).toBe(bridge.launch);
  });

  it('opens a .sibcut Project directly from an Explorer path without rewriting it', async () => {
    const bridge = createMockSibcutDesktop({
      projectFiles: {
        'C:\\Projects\\trip.sibcut': JSON.stringify({
          id: 'proj-trip',
          name: 'Trip Edit',
          ratio: '16:9',
        }),
      },
    });
    const library = {
      saveProject: vi.fn(async () => {}),
    };

    const opened = await openSibcutProjectFromPath(library, 'C:\\Projects\\trip.sibcut', bridge);
    expect(opened.project.id).toBe('proj-trip');
    expect(opened.project.filePath).toBe('C:\\Projects\\trip.sibcut');
    expect(library.saveProject).toHaveBeenCalledWith(opened.project, { syncFile: false });
  });

  it('routes cold-launch .sibcut requests to openProject and second-instance video requests to createProject', async () => {
    const bridge = createMockSibcutDesktop({
      pending: {
        items: [{ kind: 'project', filePath: 'C:\\Projects\\cold.sibcut' }],
        projectPath: 'C:\\Projects\\cold.sibcut',
        mediaPaths: [],
      },
      projectFiles: {
        'C:\\Projects\\cold.sibcut': JSON.stringify({
          id: 'proj-cold',
          name: 'Cold Launch Project',
        }),
      },
      mediaFiles: {
        'C:\\Videos\\sample.mkv': {
          name: 'sample.mkv',
          bytes: new Uint8Array([1, 2, 3, 4]),
          mimeType: 'video/x-matroska',
        },
      },
    });
    window.sibcutDesktop = bridge;

    const library = { saveProject: vi.fn(async () => {}) };
    const openProject = vi.fn(async () => {});
    const createProject = vi.fn(async () => {});
    const toast = vi.fn();

    const dispose = installDesktopLaunch({
      library,
      bridge,
      openProject,
      createProject,
      toast,
    });

    await vi.waitFor(() => {
      expect(openProject).toHaveBeenCalledWith('proj-cold');
    });

    bridge._emitOpenRequest({
      items: [{ kind: 'media', mediaKind: 'video', filePath: 'C:\\Videos\\sample.mkv' }],
      projectPath: null,
      mediaPaths: ['C:\\Videos\\sample.mkv'],
    });

    await vi.waitFor(() => {
      expect(createProject).toHaveBeenCalledTimes(1);
    });

    const [opts, files] = createProject.mock.calls[0];
    expect(opts).toEqual({ ratio: 'original' });
    expect(files).toHaveLength(1);
    expect(files[0].name).toBe('sample.mkv');
    expect(files[0].type).toBe('video/x-matroska');
    expect(toast).not.toHaveBeenCalled();

    expect(bridge._listenerCount()).toBe(1);
    dispose();
    expect(bridge._listenerCount()).toBe(0);
  });

  it('reports missing .sibcut or media files via toast without throwing', async () => {
    const bridge = createMockSibcutDesktop();
    const toast = vi.fn();
    const openProject = vi.fn();
    const createProject = vi.fn();

    const res1 = await handleDesktopLaunchRequest(
      { items: [{ kind: 'project', filePath: 'C:\\Missing\\gone.sibcut' }] },
      { library: { saveProject: vi.fn() }, bridge, openProject, createProject, toast },
    );
    expect(res1).toBeNull();
    expect(openProject).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith(expect.stringContaining('gone.sibcut'), { kind: 'error' });

    toast.mockClear();

    const res2 = await handleDesktopLaunchRequest(
      { items: [{ kind: 'media', mediaKind: 'video', filePath: 'C:\\Missing\\gone.mp4' }] },
      { library: { saveProject: vi.fn() }, bridge, openProject, createProject, toast },
    );
    expect(res2).toBeNull();
    expect(createProject).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith(expect.stringContaining('gone.mp4'), { kind: 'error' });
  });
});
