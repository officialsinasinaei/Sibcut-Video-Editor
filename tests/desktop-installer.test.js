import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { getDesktopUpdater } from '../src/desktop/bridge.js';

const require = createRequire(import.meta.url);
const ROOT_DIR = path.resolve(import.meta.dirname, '..');

function createFakeAutoUpdater() {
  const emitter = new EventEmitter();
  emitter.autoDownload = false;
  emitter.autoInstallOnAppQuit = false;
  emitter.checkForUpdates = vi.fn(async () => ({ updateInfo: { version: '1.1.0' } }));
  emitter.quitAndInstall = vi.fn();
  return emitter;
}

function createFakeWindow() {
  return {
    isDestroyed: vi.fn(() => false),
    webContents: {
      send: vi.fn(),
    },
  };
}

describe('NSIS installer configuration', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));

  it('configures electron-builder for Windows x64 NSIS Setup.exe without portable zip', () => {
    expect(pkg.build.appId).toBe('com.sibcut.desktop');
    expect(pkg.build.productName).toBe('Sibcut');
    expect(pkg.scripts['build:desktop:nsis']).toContain('electron-builder --win nsis --x64');
    expect(pkg.dependencies['electron-updater']).toBeTruthy();

    const targets = pkg.build.win.target.map((t) => (typeof t === 'string' ? t : t.target));
    expect(targets).toEqual(['nsis']);
    expect(targets).not.toContain('zip');
    expect(targets).not.toContain('portable');
    expect(pkg.build.win.target[0].arch).toEqual(['x64']);

    expect(pkg.build.nsis.createDesktopShortcut).toBe(true);
    expect(pkg.build.nsis.createStartMenuShortcut).toBe(true);
    expect(pkg.build.nsis.shortcutName).toBe('Sibcut');
    expect(pkg.build.nsis.oneClick).toBe(false);
    expect(pkg.build.nsis.allowToChangeInstallationDirectory).toBe(true);
    expect(pkg.build.nsis.artifactName).toContain('Setup');
  });

  it('bundles ffmpeg.exe via extraResources and registers .sibcut + video associations', () => {
    expect(pkg.build.extraResources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          from: 'build/ffmpeg',
          to: 'ffmpeg',
          filter: ['ffmpeg.exe'],
        }),
      ]),
    );

    const sibcutAssoc = pkg.build.fileAssociations.find((a) =>
      Array.isArray(a.ext) ? a.ext.includes('sibcut') : a.ext === 'sibcut',
    );
    expect(sibcutAssoc).toBeTruthy();
    expect(sibcutAssoc.icon).toBeTruthy();

    const videoAssoc = pkg.build.fileAssociations.find((a) =>
      Array.isArray(a.ext) && a.ext.includes('mp4'),
    );
    expect(videoAssoc).toBeTruthy();
    expect(pkg.build.publish).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          provider: 'github',
          owner: 'officialsinasinaei',
          repo: 'Sibcut-Video-Editor',
        }),
      ]),
    );
  });

  it('includes CI workflow with Windows code-signing secret hooks', () => {
    const workflowPath = path.join(ROOT_DIR, '.github', 'workflows', 'release-desktop.yml');
    expect(fs.existsSync(workflowPath)).toBe(true);
    const yml = fs.readFileSync(workflowPath, 'utf8');
    expect(yml).toContain('windows-latest');
    expect(yml).toContain('CSC_LINK');
    expect(yml).toContain('AZURE_TENANT_ID');
    expect(yml).toContain('build:desktop:nsis');
  });
});

describe('auto-updater controller & IPC', () => {
  const { createUpdaterController, registerUpdaterIpc } = require('../electron/updater.cjs');

  afterEach(() => {
    delete process.env.SIBCUT_SMOKE_CHECK;
    delete process.env.SIBCUT_DISABLE_AUTO_UPDATER;
  });

  it('disables network update checks in unpackaged dev builds', async () => {
    const fakeUpdater = createFakeAutoUpdater();
    const controller = createUpdaterController({
      app: { isPackaged: false },
      autoUpdater: fakeUpdater,
    });

    expect(controller.isEnabled).toBe(false);
    expect(controller.getStatus().status).toBe('disabled');

    const res = await controller.checkForUpdates();
    expect(res.ok).toBe(false);
    expect(fakeUpdater.checkForUpdates).not.toHaveBeenCalled();
    expect(controller.installUpdate()).toBe(false);
  });

  it('disables update checks during smoke checks even when packaged', () => {
    process.env.SIBCUT_SMOKE_CHECK = '1';
    const fakeUpdater = createFakeAutoUpdater();
    const controller = createUpdaterController({
      app: { isPackaged: true },
      autoUpdater: fakeUpdater,
    });
    expect(controller.isEnabled).toBe(false);
    expect(controller.getStatus().status).toBe('disabled');
  });

  it('broadcasts update lifecycle events and installs on prompt confirmation', async () => {
    const fakeUpdater = createFakeAutoUpdater();
    const win = createFakeWindow();
    const dialog = {
      showMessageBox: vi.fn(async () => ({ response: 0 })),
    };

    const controller = createUpdaterController({
      app: { isPackaged: true },
      dialog,
      getMainWindow: () => win,
      autoUpdater: fakeUpdater,
    });

    expect(controller.isEnabled).toBe(true);
    expect(fakeUpdater.autoDownload).toBe(true);
    expect(fakeUpdater.autoInstallOnAppQuit).toBe(true);

    await controller.checkForUpdates();
    expect(fakeUpdater.checkForUpdates).toHaveBeenCalledTimes(1);

    fakeUpdater.emit('checking-for-update');
    fakeUpdater.emit('update-available', { version: '1.2.0', releaseName: 'v1.2.0' });
    fakeUpdater.emit('download-progress', { percent: 42.6 });
    fakeUpdater.emit('update-downloaded', { version: '1.2.0', releaseName: 'v1.2.0' });

    await new Promise((r) => setTimeout(r, 0));

    expect(controller.getStatus()).toMatchObject({
      enabled: true,
      status: 'downloaded',
      version: '1.2.0',
      percent: 100,
    });
    expect(win.webContents.send).toHaveBeenCalledWith(
      'sibcut:updater-status',
      expect.objectContaining({ status: 'downloading', percent: 43 }),
    );
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1);
    expect(fakeUpdater.quitAndInstall).toHaveBeenCalledWith(false, true);
  });

  it('registers updater IPC handlers', async () => {
    const handlers = new Map();
    const ipcMain = {
      handle: vi.fn((channel, fn) => handlers.set(channel, fn)),
    };
    const fakeUpdater = createFakeAutoUpdater();

    registerUpdaterIpc({
      ipcMain,
      app: { isPackaged: false },
      getMainWindow: () => null,
      autoUpdater: fakeUpdater,
      checkDelayMs: -1,
    });

    expect(handlers.has('sibcut:updater-status')).toBe(true);
    expect(handlers.has('sibcut:updater-check')).toBe(true);
    expect(handlers.has('sibcut:updater-install')).toBe(true);

    const status = await handlers.get('sibcut:updater-status')();
    expect(status.status).toBe('disabled');
  });
});

describe('renderer desktop updater bridge', () => {
  afterEach(() => {
    delete window.sibcutDesktop;
  });

  it('exposes updater bridge when sibcutDesktop.updater is present', () => {
    expect(getDesktopUpdater()).toBeNull();
    const updater = {
      getStatus: vi.fn(),
      checkForUpdates: vi.fn(),
      installUpdate: vi.fn(),
      onStatusChange: vi.fn(),
    };
    window.sibcutDesktop = { isDesktop: true, updater };
    expect(getDesktopUpdater()).toBe(updater);
  });
});
