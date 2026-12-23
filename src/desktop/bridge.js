/**
 * Renderer-side accessor for the Electron preload bridge (`window.sibcutDesktop`).
 * Returns null when running in a standard web browser.
 */
export function getDesktopBridge() {
  if (typeof window === 'undefined') return null;
  const bridge = window.sibcutDesktop;
  return bridge && bridge.isDesktop ? bridge : null;
}

export function isDesktop() {
  return getDesktopBridge() !== null;
}

export function appTitle() {
  return isDesktop() ? 'Sibcut' : 'Video Studio';
}

export function getDesktopStorage() {
  const bridge = getDesktopBridge();
  return bridge?.storage || null;
}

export function getDesktopProjectFiles() {
  const bridge = getDesktopBridge();
  return bridge?.projectFiles || null;
}

export function getDesktopMedia() {
  return getDesktopBridge()?.media ?? null;
}

export function getFfmpegExportBridge() {
  return getDesktopBridge()?.ffmpegExport ?? null;
}

export function getExportStreamBridge() {
  return getDesktopBridge()?.exportStream ?? null;
}

export function getDesktopLaunch() {
  return getDesktopBridge()?.launch ?? null;
}

export function getDesktopUpdater() {
  return getDesktopBridge()?.updater ?? null;
}

export function getDesktopClipboard() {
  return getDesktopBridge()?.clipboard ?? null;
}

export function getDesktopShell() {
  return getDesktopBridge()?.shell ?? null;
}

export async function showItemInFolder(filePath) {
  const sh = getDesktopShell();
  if (typeof sh?.showItemInFolder !== 'function' || !filePath) {
    return { ok: false, error: 'Showing files in Explorer is unavailable.' };
  }
  try {
    const res = await sh.showItemInFolder(filePath);
    if (res && typeof res === 'object') {
      return { ok: Boolean(res.ok), ...(res.error ? { error: String(res.error) } : {}) };
    }
    return { ok: Boolean(res) };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

export async function openPath(filePath) {
  const sh = getDesktopShell();
  if (typeof sh?.openPath !== 'function' || !filePath) {
    return { ok: false, error: 'Opening files is unavailable.' };
  }
  try {
    const res = await sh.openPath(filePath);
    if (res && typeof res === 'object') {
      return { ok: Boolean(res.ok), ...(res.error ? { error: String(res.error) } : {}) };
    }
    return { ok: Boolean(res) };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

export function getDesktopModels() {
  return getDesktopBridge()?.models ?? null;
}

export function getDesktopMatteCache() {
  return getDesktopBridge()?.matteCache ?? null;
}

export function getDesktopDenoise() {
  return getDesktopBridge()?.denoise ?? null;
}

export async function getDesktopDiskFree(dirPath) {
  const bridge = getDesktopBridge();
  if (typeof bridge?.diskFree !== 'function') return null;
  try {
    const res = await bridge.diskFree(dirPath);
    if (!res || !Number.isFinite(res.freeBytes) || !Number.isFinite(res.totalBytes)) return null;
    return { freeBytes: res.freeBytes, totalBytes: res.totalBytes };
  } catch {
    return null;
  }
}

export async function getDesktopThumbnail({ sourcePath, timeSec = 0, width = 320, height = 180 } = {}) {
  const bridge = getDesktopBridge();
  if (typeof bridge?.ffmpegThumb !== 'function' || !sourcePath) return null;
  try {
    const res = await bridge.ffmpegThumb({ sourcePath, timeSec, width, height });
    if (!res) return null;
    if (res instanceof Uint8Array) return res;
    if (ArrayBuffer.isView(res)) return new Uint8Array(res.buffer, res.byteOffset, res.byteLength);
    if (res instanceof ArrayBuffer || Object.prototype.toString.call(res) === '[object ArrayBuffer]') {
      return new Uint8Array(res);
    }
    return null;
  } catch {
    return null;
  }
}

export async function requestCutoutWarmUp() {
  const bridge = getDesktopBridge();
  if (typeof bridge?.cutoutWarmUp !== 'function') return;
  try {
    await bridge.cutoutWarmUp();
  } catch {
    // Non-fatal: cutout initializes lazily on first inference.
  }
}
