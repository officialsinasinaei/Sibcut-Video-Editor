import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import { desktopBackend, desktopStorageAvailable } from '../src/storage/backends.js';
import { Library } from '../src/storage/library.js';
import { AutoSaver } from '../src/storage/auto-saver.js';
import { openSibcutProjectFile, saveSibcutProjectFileAs, serializeSibcutProject } from '../src/storage/desktop-project.js';
import { createProject } from '../src/model/project.js';
import { EditorStore } from '../src/model/store.js';
import { ProxyManager } from '../src/media/proxy-manager.js';
import { Home } from '../src/ui/home.js';

const require = createRequire(import.meta.url);

function createMockDesktopBridge(handlers) {
  return {
    isDesktop: true,
    platform: 'win32',
    arch: 'x64',
    storage: {
      readText: (scope, relPath) => handlers.readText(null, scope, relPath),
      writeText: (scope, relPath, text) => handlers.writeText(null, scope, relPath, text),
      readBytes: (scope, relPath) => handlers.readBytes(null, scope, relPath),
      writeBytes: (scope, relPath, bytes) => handlers.writeBytes(null, scope, relPath, bytes),
      remove: (scope, relPath) => handlers.remove(null, scope, relPath),
      list: (scope, relDir) => handlers.list(null, scope, relDir),
      getPaths: () => handlers.getPaths(),
    },
    projectFiles: {
      openDialog: () => handlers.openProjectDialog(null),
      saveDialog: (opts) => handlers.saveProjectDialog(null, opts),
      writeFile: (filePath, content) => handlers.writeProjectFile(null, filePath, content),
      readFile: (filePath) => handlers.readProjectFile(null, filePath),
    },
  };
}

describe('Local-First Windows StorageBackend & .sibcut flows', () => {
  let tmpRoot;
  let libraryDir;
  let cacheDir;
  let projectsDir;
  let mockDialog;
  let handlers;
  let bridge;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sibcut-local-test-'));
    libraryDir = path.join(tmpRoot, 'Sibcut', 'Library');
    cacheDir = path.join(tmpRoot, 'Sibcut', 'Cache');
    projectsDir = path.join(tmpRoot, 'Documents', 'Projects');
    fs.mkdirSync(projectsDir, { recursive: true });

    mockDialog = {
      showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })),
      showSaveDialog: vi.fn(async () => ({ canceled: true, filePath: '' })),
    };

    // Load storage-ipc.cjs with mocked electron module
    const Module = require('node:module');
    const originalLoad = Module._load;
    Module._load = function (request, parent, isMain) {
      if (request === 'electron') {
        return {
          app: { getPath: () => tmpRoot },
          dialog: mockDialog,
          BrowserWindow: { fromWebContents: () => null },
        };
      }
      return originalLoad.call(this, request, parent, isMain);
    };
    try {
      delete require.cache[require.resolve('../electron/storage-ipc.cjs')];
      const { createStorageHandlers, resolveSibcutPaths, resolveScopedPath } = require('../electron/storage-ipc.cjs');
      handlers = createStorageHandlers({
        dialog: mockDialog,
        getWindow: () => null,
        paths: { libraryDir, cacheDir },
      });
      handlers._helpers = { resolveSibcutPaths, resolveScopedPath };
    } finally {
      Module._load = originalLoad;
    }

    bridge = createMockDesktopBridge(handlers);
    window.sibcutDesktop = bridge;
  });

  afterEach(() => {
    delete window.sibcutDesktop;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('resolves Cache path under %LocalAppData%\\Sibcut\\Cache and blocks path traversal', () => {
    const prevLocal = process.env.LOCALAPPDATA;
    process.env.LOCALAPPDATA = 'C:\\Users\\Test\\AppData\\Local';
    try {
      const resolved = handlers._helpers.resolveSibcutPaths();
      expect(resolved.cacheDir).toBe(path.join('C:\\Users\\Test\\AppData\\Local', 'Sibcut', 'Cache'));
      expect(resolved.libraryDir).toBe(path.join('C:\\Users\\Test\\AppData\\Local', 'Sibcut', 'Library'));
    } finally {
      if (prevLocal === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = prevLocal;
    }
    expect(() => handlers._helpers.resolveScopedPath(libraryDir, '../outside.txt')).toThrow(/Invalid storage path/);
  });

  it('implements the StorageBackend contract over sibcutDesktop IPC', async () => {
    expect(desktopStorageAvailable()).toBe(true);
    const backend = desktopBackend(bridge, 'library');
    expect(backend.kind).toBe('local');

    // Missing reads return null / empty list
    expect(await backend.readJSON('missing.json')).toBeNull();
    expect(await backend.readBlob('missing.bin')).toBeNull();
    expect(await backend.list('missing-dir')).toEqual([]);

    // writeJSON / readJSON round-trip
    await backend.writeJSON('projects/p1.json', { id: 'p1', name: 'Demo' });
    expect(await backend.readJSON('projects/p1.json')).toEqual({ id: 'p1', name: 'Demo' });

    // writeBlob / readBlob round-trip
    const progress = vi.fn();
    await backend.writeBlob('media/clip.bin', new Blob([new Uint8Array([1, 2, 3, 4])]), { onProgress: progress });
    expect(progress).toHaveBeenCalledWith(1);
    const readBack = await backend.readBlob('media/clip.bin');
    expect(readBack).toBeInstanceOf(Blob);
    expect(new Uint8Array(await readBack.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));

    // list directory
    const items = await backend.list('projects');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ name: 'p1.json', isDir: false });
    expect(items[0].size).toBeGreaterThan(0);

    // remove (including missing path)
    await backend.remove('projects/p1.json');
    expect(await backend.readJSON('projects/p1.json')).toBeNull();
    await expect(backend.remove('projects/does-not-exist.json')).resolves.toBeUndefined();
  });

  it('saves and reopens lightweight .sibcut JSON files via native dialogs and autosaves', async () => {
    const library = new Library(desktopBackend(bridge, 'library'), {
      coverCache: desktopBackend(bridge, 'cache'),
    });
    const project = createProject({ name: 'My Windows Edit' });
    await library.saveProject(project);

    // Save As via mocked native Save dialog
    const targetPath = path.join(projectsDir, 'My Windows Edit.sibcut');
    mockDialog.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: targetPath });

    const savedPath = await saveSibcutProjectFileAs(library, project);
    expect(savedPath).toBe(targetPath);
    expect(fs.existsSync(targetPath)).toBe(true);

    const diskJson = JSON.parse(fs.readFileSync(targetPath, 'utf8'));
    expect(diskJson.name).toBe('My Windows Edit');
    expect(diskJson.format).toBe('video-studio-project');

    // Autosave updates the .sibcut file on disk
    const store = new EditorStore(project);
    const saver = new AutoSaver(library, store, { delay: 10 });
    store.project.name = 'My Windows Edit v2';
    store.revision++;
    await saver.save();
    saver.dispose();

    const updatedJson = JSON.parse(fs.readFileSync(targetPath, 'utf8'));
    expect(updatedJson.name).toBe('My Windows Edit v2');

    // Reopen via mocked native Open dialog into a fresh Library
    const library2 = new Library(desktopBackend(bridge, 'library'), {
      coverCache: desktopBackend(bridge, 'cache'),
    });
    mockDialog.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [targetPath] });
    const reopened = await openSibcutProjectFile(library2);
    expect(reopened).not.toBeNull();
    expect(reopened.filePath).toBe(targetPath);
    expect(reopened.project.name).toBe('My Windows Edit v2');
  });

  it('caches thumbnails and Proxy Media in %LocalAppData%\\Sibcut\\Cache, never embedded in .sibcut', async () => {
    const library = new Library(desktopBackend(bridge, 'library'), {
      coverCache: desktopBackend(bridge, 'cache'),
    });
    const project = createProject({ name: 'Cache Test' });
    await library.saveProject(project);
    await library.saveCover(project.id, new Blob(['fake-jpg-bytes'], { type: 'image/jpeg' }));

    // Thumbnail is stored under cacheDir/covers/<id>.jpg
    const coverPath = path.join(cacheDir, 'covers', `${project.id}.jpg`);
    expect(fs.existsSync(coverPath)).toBe(true);

    // ProxyManager defaults to desktop cache scope
    const proxies = new ProxyManager({ library });
    expect(proxies.cache.scope).toBe('cache');
    await proxies.cache.writeBlob('proxies/test-hash-v1.mp4', new Blob(['proxy-bytes']));
    expect(fs.existsSync(path.join(cacheDir, 'proxies', 'test-hash-v1.mp4'))).toBe(true);

    // Serialized .sibcut JSON contains no embedded thumbnail or proxy bytes
    const sibcutText = serializeSibcutProject(project);
    expect(sibcutText).not.toContain('fake-jpg-bytes');
    expect(sibcutText).not.toContain('proxy-bytes');
  });

  it('boots offline on Home with zero Puter sign-in required', async () => {
    const library = new Library(desktopBackend(bridge, 'library'), {
      coverCache: desktopBackend(bridge, 'cache'),
    });
    const root = document.createElement('div');
    document.body.appendChild(root);
    const home = new Home(root, {
      library,
      account: { user: null, env: 'desktop', picture: null, onSignIn: null },
      onOpen: vi.fn(),
      onCreate: vi.fn(),
      onImportFiles: vi.fn(),
    });

    expect(root.textContent).toContain('Saved locally on this PC');
    expect(root.textContent).not.toContain('Sign in to save to Puter');
    home.dispose();
    root.remove();
  });

  it('does not mutate project.filePath or project.modified when Save As writeFile or saveProject fails', async () => {
    const library = new Library(desktopBackend(bridge, 'library'), {
      coverCache: desktopBackend(bridge, 'cache'),
    });
    const project = createProject({ name: 'Rollback Test' });
    project.filePath = path.join(projectsDir, 'Original.sibcut');
    project.modified = 12345;
    handlers.allowProjectPath(project.filePath);
    await library.saveProject(project);

    const newPath = path.join(projectsDir, 'NewTarget.sibcut');
    const failingWriteBridge = {
      projectFiles: {
        saveDialog: vi.fn(async () => ({ canceled: false, filePath: newPath })),
        writeFile: vi.fn(async () => { throw new Error('EACCES'); }),
      },
    };
    await expect(saveSibcutProjectFileAs(library, project, failingWriteBridge)).rejects.toThrow('EACCES');
    expect(project.filePath).toBe(path.join(projectsDir, 'Original.sibcut'));
    expect(project.modified).toBe(12345);

    const okWriteBridge = {
      projectFiles: {
        saveDialog: vi.fn(async () => ({ canceled: false, filePath: newPath })),
        writeFile: vi.fn(async () => ({ filePath: newPath })),
      },
    };
    vi.spyOn(library, 'saveProject').mockRejectedValueOnce(new Error('INDEX_FAIL'));
    await expect(saveSibcutProjectFileAs(library, project, okWriteBridge)).rejects.toThrow('INDEX_FAIL');
    expect(project.filePath).toBe(path.join(projectsDir, 'Original.sibcut'));
    expect(project.modified).toBe(12345);
  });
});
