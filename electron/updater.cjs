function loadDefaultAutoUpdater() {
  return require('electron-updater').autoUpdater;
}

/**
 * Create an auto-updater controller for GitHub Releases (`electron-updater`).
 * In unpackaged/dev builds or smoke checks, network update checks are disabled
 * so local development and automated tests stay offline and deterministic.
 */
function createUpdaterController({
  app,
  dialog,
  getMainWindow,
  autoUpdater,
  promptOnDownloaded = true,
} = {}) {
  const isEnabled = Boolean(
    app?.isPackaged
    && process.env.SIBCUT_SMOKE_CHECK !== '1'
    && process.env.SIBCUT_DISABLE_AUTO_UPDATER !== '1',
  );
  const updater = autoUpdater || (isEnabled ? loadDefaultAutoUpdater() : null);

  let state = {
    enabled: isEnabled,
    status: isEnabled ? 'idle' : 'disabled',
    version: null,
    releaseName: null,
    percent: 0,
    error: null,
  };

  function getStatus() {
    return { ...state };
  }

  function emitStatus(patch) {
    state = { ...state, ...patch };
    const win = typeof getMainWindow === 'function' ? getMainWindow() : null;
    if (win && !win.isDestroyed()) {
      win.webContents.send('sibcut:updater-status', getStatus());
    }
    return getStatus();
  }

  if (isEnabled && updater) {
    updater.autoDownload = true;
    updater.autoInstallOnAppQuit = true;

    updater.on('checking-for-update', () => {
      emitStatus({ status: 'checking', error: null });
    });

    updater.on('update-available', (info) => {
      emitStatus({
        status: 'available',
        version: info?.version || null,
        releaseName: info?.releaseName || null,
        percent: 0,
        error: null,
      });
    });

    updater.on('update-not-available', (info) => {
      emitStatus({
        status: 'not-available',
        version: info?.version || null,
        percent: 0,
        error: null,
      });
    });

    updater.on('download-progress', (progress) => {
      const percent = typeof progress?.percent === 'number'
        ? Math.max(0, Math.min(100, Math.round(progress.percent)))
        : 0;
      emitStatus({ status: 'downloading', percent });
    });

    updater.on('update-downloaded', (info) => {
      const next = emitStatus({
        status: 'downloaded',
        version: info?.version || state.version,
        releaseName: info?.releaseName || state.releaseName,
        percent: 100,
        error: null,
      });

      if (promptOnDownloaded && dialog && typeof dialog.showMessageBox === 'function') {
        const win = typeof getMainWindow === 'function' ? getMainWindow() : null;
        const versionLabel = next.version ? ` (${next.version})` : '';
        const options = {
          type: 'info',
          buttons: ['Restart & Install', 'Later'],
          defaultId: 0,
          cancelId: 1,
          title: 'Sibcut Update Ready',
          message: `Sibcut${versionLabel} has been downloaded.`,
          detail: 'Restart Sibcut now to install the update, or choose Later to install when you quit.',
        };
        const boxPromise = win && !win.isDestroyed()
          ? dialog.showMessageBox(win, options)
          : dialog.showMessageBox(options);
        boxPromise
          .then((result) => {
            if (result?.response === 0) {
              updater.quitAndInstall(false, true);
            }
          })
          .catch(() => {});
      }
    });

    updater.on('error', (err) => {
      emitStatus({
        status: 'error',
        error: err?.message || String(err || 'Update check failed'),
      });
    });
  }

  async function checkForUpdates() {
    if (!isEnabled || !updater) {
      return { ok: false, state: getStatus() };
    }
    try {
      await updater.checkForUpdates();
      return { ok: true, state: getStatus() };
    } catch (err) {
      return {
        ok: false,
        state: emitStatus({
          status: 'error',
          error: err?.message || String(err || 'Update check failed'),
        }),
      };
    }
  }

  function installUpdate() {
    if (!isEnabled || !updater || state.status !== 'downloaded') {
      return false;
    }
    updater.quitAndInstall(false, true);
    return true;
  }

  return {
    isEnabled,
    getStatus,
    checkForUpdates,
    installUpdate,
  };
}

function registerUpdaterIpc({ ipcMain, app, dialog, getMainWindow, autoUpdater, checkDelayMs = 5000 }) {
  const controller = createUpdaterController({ app, dialog, getMainWindow, autoUpdater });

  ipcMain.handle('sibcut:updater-status', () => controller.getStatus());
  ipcMain.handle('sibcut:updater-check', () => controller.checkForUpdates());
  ipcMain.handle('sibcut:updater-install', () => controller.installUpdate());

  if (controller.isEnabled && checkDelayMs >= 0) {
    const timer = setTimeout(() => {
      controller.checkForUpdates().catch(() => {});
    }, checkDelayMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  return controller;
}

module.exports = {
  createUpdaterController,
  registerUpdaterIpc,
};
