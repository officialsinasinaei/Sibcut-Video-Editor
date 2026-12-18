import { getDesktopBridge, getDesktopLaunch } from './bridge.js';
import { openSibcutProjectFromPath, fileBaseName } from '../storage/desktop-project.js';

function normalizeLaunchItems(request) {
  if (!request || typeof request !== 'object') return [];
  if (Array.isArray(request.items)) {
    return request.items.filter((item) => item && typeof item.filePath === 'string' && item.filePath);
  }
  const items = [];
  if (typeof request.projectPath === 'string' && request.projectPath) {
    items.push({ kind: 'project', filePath: request.projectPath });
  }
  if (Array.isArray(request.mediaPaths)) {
    for (const filePath of request.mediaPaths) {
      if (typeof filePath === 'string' && filePath) {
        items.push({ kind: 'media', filePath });
      }
    }
  }
  return items;
}

/**
 * Route a single Explorer launch/second-instance request over `sibcutDesktop`:
 * - `.sibcut` -> open that Project directly
 * - supported media -> create a new Project with those Media Assets imported
 */
export async function handleDesktopLaunchRequest(request, deps = {}) {
  const {
    library,
    bridge = getDesktopBridge(),
    openProject,
    createProject,
    toast = () => {},
    settled = () => Promise.resolve(),
  } = deps;

  const items = normalizeLaunchItems(request);
  if (!items.length) return null;

  await settled();

  const projectItem = items.find((item) => item.kind === 'project');
  if (projectItem) {
    try {
      const opened = await openSibcutProjectFromPath(library, projectItem.filePath, bridge);
      await openProject(opened.project.id);
      return { kind: 'project', projectId: opened.project.id, filePath: opened.filePath };
    } catch (err) {
      toast(err?.message || `Couldn't open ${fileBaseName(projectItem.filePath) || 'the project'}.`, { kind: 'error' });
      return null;
    }
  }

  const launch = bridge?.launch || getDesktopLaunch();
  if (!launch?.readMediaFile) {
    toast('Desktop media file access is unavailable.', { kind: 'error' });
    return null;
  }

  const mediaItems = items.filter((item) => item.kind === 'media');
  const files = [];
  const mediaPaths = [];
  for (const item of mediaItems) {
    try {
      const loaded = await launch.readMediaFile(item.filePath);
      if (!loaded || (!loaded.bytes && !loaded.filePath)) {
        toast(`Couldn't find ${fileBaseName(item.filePath) || item.filePath}.`, { kind: 'error' });
        continue;
      }
      if (loaded.bytes) {
        const name = loaded.name || fileBaseName(item.filePath) || 'media';
        const bytes = loaded.bytes instanceof Uint8Array ? loaded.bytes : new Uint8Array(loaded.bytes);
        files.push(new File([bytes], name, { type: loaded.mimeType || '' }));
      } else {
        mediaPaths.push(loaded.filePath);
      }
    } catch (err) {
      toast(err?.message || `Couldn't open ${fileBaseName(item.filePath) || 'the media file'}.`, { kind: 'error' });
    }
  }

  const total = files.length + mediaPaths.length;
  if (!total) return null;

  await createProject({ ratio: 'original' }, [...mediaPaths, ...files]);
  return { kind: 'media', fileCount: total };
}

/**
 * Subscribe to `sibcutDesktop.launch` for cold-launch and `second-instance`
 * Explorer open requests, processing them in order.
 */
export function installDesktopLaunch(deps = {}) {
  const bridge = deps.bridge || getDesktopBridge();
  const launch = bridge?.launch || getDesktopLaunch();
  if (!launch) return () => {};

  let chain = Promise.resolve();
  const enqueue = (request) => {
    if (!request) return chain;
    chain = chain
      .then(() => handleDesktopLaunchRequest(request, { ...deps, bridge }))
      .catch((err) => {
        console.error(err);
        deps.toast?.(err?.message || "Couldn't open the requested file.", { kind: 'error' });
      });
    return chain;
  };

  const unsubscribe = typeof launch.onOpenRequest === 'function'
    ? launch.onOpenRequest((request) => { enqueue(request); })
    : () => {};

  if (typeof launch.consumePending === 'function') {
    Promise.resolve(launch.consumePending())
      .then((pending) => {
        if (pending) enqueue(pending);
      })
      .catch((err) => {
        console.error(err);
      });
  }

  return unsubscribe;
}
