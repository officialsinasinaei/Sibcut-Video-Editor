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

export function getFfmpegExportBridge() {
  return getDesktopBridge()?.ffmpegExport ?? null;
}
