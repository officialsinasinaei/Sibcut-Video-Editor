import { getDesktopBridge } from '../desktop/bridge.js';
import { normalizeProject } from '../model/project.js';

/**
 * Serialize a Project as a lightweight `.sibcut` JSON string.
 * Proxy Media and thumbnails live in `%LocalAppData%\Sibcut\Cache` and are never embedded.
 */
export function serializeSibcutProject(project) {
  return JSON.stringify(project, null, 2);
}

async function loadSibcutProjectContent(library, filePath, content) {
  let raw;
  try {
    raw = JSON.parse(content || '');
  } catch {
    throw new Error('This .sibcut project file is damaged or not valid JSON.');
  }
  const project = normalizeProject(raw);
  project.filePath = filePath;
  await library.saveProject(project, { syncFile: false });
  return { project, filePath };
}

/**
 * Open a `.sibcut` JSON project file from an explicit disk path,
 * normalize it, store it in `library` (without rewriting the `.sibcut` file on open),
 * and return `{ project, filePath }`.
 */
export async function openSibcutProjectFromPath(library, filePath, bridge = getDesktopBridge()) {
  if (!bridge?.projectFiles?.readFile) {
    throw new Error('Desktop project file access is unavailable.');
  }
  const content = await bridge.projectFiles.readFile(filePath);
  if (content == null) {
    throw new Error(`Project file not found: ${fileBaseName(filePath) || filePath}`);
  }
  return loadSibcutProjectContent(library, filePath, content);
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

  return loadSibcutProjectContent(library, result.filePath, result.content);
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

  const next = {
    ...project,
    filePath: result.filePath,
    modified: Date.now(),
  };
  await bridge.projectFiles.writeFile(next.filePath, serializeSibcutProject(next));
  await library.saveProject(next, { syncFile: false });
  project.filePath = next.filePath;
  project.modified = next.modified;
  return next.filePath;
}

export function fileBaseName(filePath) {
  if (!filePath) return '';
  const parts = String(filePath).split(/[\\/]/);
  return parts[parts.length - 1] || filePath;
}
