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

/** Auto-managed, playback-allowed output path for Render in place (desktop only). */
export async function renderCachePath(projectId, fileName) {
  const fn = getFfmpegExportBridge()?.renderCachePath;
  if (typeof fn !== 'function') throw new Error('Render in place is only available in the desktop app.');
  return fn(String(projectId || 'project'), String(fileName || 'render.webm'));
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

export function getDesktopModels() {
  return getDesktopBridge()?.models ?? null;
}

export function getDesktopMatteCache() {
  return getDesktopBridge()?.matteCache ?? null;
}
