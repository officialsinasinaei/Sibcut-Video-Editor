import { getDesktopBridge } from '../desktop/bridge.js';
import { normalizeProject } from '../model/project.js';

/**
 * Serialize a Project as a lightweight `.sibcut` JSON string.
 * Proxy Media and thumbnails live in `%LocalAppData%\Sibcut\Cache` and are never embedded.
 */
export function serializeSibcutProject(project) {
  return JSON.stringify(project, null, 2);
}

/**
 * Open a `.sibcut` JSON project file using the native Windows Open dialog,
 * normalize it, store it in `library` (without rewriting the `.sibcut` file on open),
 * and return `{ project, filePath }`, or `null` if canceled.
 */
export async function openSibcutProjectFile(library, bridge = getDesktopBridge()) {
  if (!bridge?.projectFiles?.openDialog) {
    throw new Error('Desktop project file dialogs are unavailable.');
  }
  const result = await bridge.projectFiles.openDialog();
  if (!result || result.canceled || !result.filePath) return null;

  let raw;
  try {
    raw = JSON.parse(result.content || '');
  } catch {
    throw new Error('This .sibcut project file is damaged or not valid JSON.');
  }
  const project = normalizeProject(raw);
  project.filePath = result.filePath;
  await library.saveProject(project, { syncFile: false });
  return { project, filePath: result.filePath };
}

/**
 * Save `project` to a `.sibcut` JSON file chosen via the native Windows Save dialog,
 * attach `project.filePath` for subsequent autosaves, and persist in `library`.
 * Returns `filePath` or `null` if canceled.
 */
export async function saveSibcutProjectFileAs(library, project, bridge = getDesktopBridge()) {
  if (!bridge?.projectFiles?.saveDialog || !bridge?.projectFiles?.writeFile) {
    throw new Error('Desktop project file dialogs are unavailable.');
  }
  const safeName = String(project?.name || 'Untitled').replace(/[<>:"/\\|?*]+/g, '_').trim() || 'Untitled';
  const suggestedName = `${safeName}.sibcut`;
  const result = await bridge.projectFiles.saveDialog({
    defaultPath: project?.filePath || suggestedName,
    suggestedName,
  });
  if (!result || result.canceled || !result.filePath) return null;

  project.filePath = result.filePath;
  project.modified = Date.now();
  await bridge.projectFiles.writeFile(result.filePath, serializeSibcutProject(project));
  await library.saveProject(project, { syncFile: false });
  return result.filePath;
}

export function fileBaseName(filePath) {
  if (!filePath) return '';
  const parts = String(filePath).split(/[\\/]/);
  return parts[parts.length - 1] || filePath;
}
