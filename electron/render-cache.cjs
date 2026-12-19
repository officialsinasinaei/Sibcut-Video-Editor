const fs = require('node:fs');
const path = require('node:path');

/**
 * Auto-managed Render in place cache: `<userData>/cache/renders/<projectId>/<file>`.
 * Ids and names come from the renderer, so both are reduced to one safe path
 * segment and the result is checked to stay inside the renders root.
 */

const MAX_SEGMENT = 120;
const RENDER_EXTENSIONS = new Set(['.webm', '.mov', '.mp4', '.mkv']);

function safeSegment(value, fallback) {
  const cleaned = String(value ?? '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, MAX_SEGMENT);
  if (!cleaned || cleaned === '.' || cleaned === '..') return fallback;
  return cleaned;
}

function isInside(root, target) {
  const rel = path.relative(root, target);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** Resolve (without touching disk) the absolute cache path for a rendered clip. */
function resolveRenderCachePath(rendersRoot, projectId, fileName) {
  if (!rendersRoot) throw new Error('Render cache root is required');
  const root = path.resolve(rendersRoot);
  const projectSeg = safeSegment(projectId, 'project');
  const rawName = path.basename(String(fileName ?? ''));
  const ext = path.extname(rawName).toLowerCase();
  if (!RENDER_EXTENSIONS.has(ext)) throw new Error(`Unsupported render file type: ${ext || '(none)'}`);
  const stem = safeSegment(rawName.slice(0, rawName.length - ext.length), 'render');
  const fileSeg = `${Date.now().toString(36)}-${stem}${ext}`;
  const target = path.resolve(root, projectSeg, fileSeg);
  if (!isInside(root, target) || path.dirname(path.dirname(target)) !== root) {
    throw new Error('Render cache path escapes the cache directory');
  }
  return target;
}

/** Create the project folder and return an allowed absolute output path. */
async function createRenderCachePath({ rendersRoot, projectId, fileName, allowPath }) {
  const target = resolveRenderCachePath(rendersRoot, projectId, fileName);
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  allowPath?.(target);
  return target;
}

function registerRenderCacheIpc({ ipcMain, app, getMediaHandlers }) {
  const rendersRoot = () => path.join(app.getPath('userData'), 'cache', 'renders');
  ipcMain.handle('sibcut:render-cache-path', (_event, payload = {}) => createRenderCachePath({
    rendersRoot: rendersRoot(),
    projectId: payload?.projectId,
    fileName: payload?.fileName,
    allowPath: (p) => getMediaHandlers()?.allowPath?.(p),
  }));
}

module.exports = {
  RENDER_EXTENSIONS,
  safeSegment,
  resolveRenderCachePath,
  createRenderCachePath,
  registerRenderCacheIpc,
};
