/**
 * Folder (bin) management, drag-and-drop targets, folder items, and
 * breadcrumbs for the Media panel.
 */
import { h, announce } from '../../lib/dom.js';
import { icon } from '../../lib/icons.js';
import {
  childBins, binPath, findBin, binItemCount, createBin, renameBin, deleteBin, moveAssets, moveBin,
} from '../../model/bins.js';
import { tileNote } from './common.js';
import { showMenu } from '../menu.js';
import { promptDialog, toast } from '../dialog.js';

export const DRAG_MIME = 'application/x-video-studio';
export const BIN_MIME = 'application/x-video-studio-bin';

export async function createMediaFolder(store, parent, moveIds = null) {
  const name = await promptDialog({ title: 'New folder', label: 'Folder name', value: 'New folder', confirm: 'Create', maxLength: 80 });
  if (!name) return null;
  let bin = null;
  store.update('New folder', (p) => {
    bin = createBin(p, name, parent);
    if (moveIds?.length) moveAssets(p, moveIds, bin.id);
  }, { structural: false });
  announce(`Folder ${bin.name} created`);
  return bin;
}

export async function renameMediaFolder(store, bin) {
  const name = await promptDialog({ title: 'Rename folder', label: 'Folder name', value: bin.name, confirm: 'Rename', maxLength: 80 });
  if (!name) return;
  store.update('Rename folder', (p) => renameBin(p, bin.id, name), { structural: false });
}

export function deleteMediaFolder(store, bin, { getFolder, setFolder }) {
  const count = binItemCount(store.project, bin.id);
  const to = bin.parent ? findBin(store.project, bin.parent)?.name : 'the top level';
  store.update('Delete folder', (p) => deleteBin(p, bin.id), { structural: false });
  if (getFolder() === bin.id) setFolder(bin.parent || null);
  toast(count ? `Deleted ${bin.name}. Its media moved to ${to}.` : `Deleted ${bin.name}.`);
}

export function moveMediaToFolder(store, ids, binId) {
  if (!ids.length) return;
  const n = store.update(binId ? 'Move to folder' : 'Move to top level', (p) => moveAssets(p, ids, binId) || false, { structural: false });
  if (n) {
    const where = binId ? findBin(store.project, binId)?.name : 'the top level';
    announce(`Moved ${ids.length === 1 ? store.project.assets[ids[0]]?.name || 'media' : `${ids.length} items`} to ${where}`);
  }
}

/** Menu items listing every folder, indented, to move ids into. */
export function buildMoveMenu(store, ids, currentFolder) {
  const items = [{ label: 'Top level', icon: 'folder', disabled: ids.every((id) => !store.project.assets[id]?.folder), onSelect: () => moveMediaToFolder(store, ids, null) }];
  const walk = (parent, depth) => {
    for (const b of childBins(store.project, parent)) {
      items.push({ label: `${'  '.repeat(depth)}${b.name}`, icon: 'folder', disabled: ids.every((id) => store.project.assets[id]?.folder === b.id), onSelect: () => moveMediaToFolder(store, ids, b.id) });
      walk(b.id, depth + 1);
    }
  };
  walk(null, 0);
  items.push('separator', { label: 'New folder...', icon: 'folderPlus', onSelect: () => createMediaFolder(store, currentFolder(), ids) });
  return items;
}

/** Make el accept media (and folders) dropped from this panel into binId. */
export function installBinDropTarget(el, store, binId) {
  el.addEventListener('dragover', (e) => {
    const types = [...(e.dataTransfer?.types || [])];
    if (!types.includes(DRAG_MIME) && !types.includes(BIN_MIME)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'move';
    el.classList.add('drop-into');
  });
  el.addEventListener('dragleave', () => el.classList.remove('drop-into'));
  el.addEventListener('drop', (e) => {
    el.classList.remove('drop-into');
    const binRaw = e.dataTransfer?.getData(BIN_MIME);
    const raw = e.dataTransfer?.getData(DRAG_MIME);
    if (!binRaw && !raw) return;
    e.preventDefault();
    e.stopPropagation();
    if (binRaw) {
      if (binRaw !== binId) store.update('Move folder', (p) => moveBin(p, binRaw, binId), { structural: false });
      return;
    }
    try {
      const d = JSON.parse(raw);
      if (d.kind === 'asset') moveMediaToFolder(store, d.assetIds || [d.assetId], binId);
    } catch {
      /* not ours */
    }
  });
}

export function createFolderItem(b, asRow, { store, open, rename, removeFolder, newFolder }) {
  const count = binItemCount(store.project, b.id);
  const sub = childBins(store.project, b.id).length;
  const facts = [count ? `${count} item${count === 1 ? '' : 's'}` : 'Empty', sub ? `${sub} folder${sub === 1 ? '' : 's'}` : null].filter(Boolean).join(' · ');
  const label = `Folder ${b.name}, ${facts}`;
  const el = asRow
    ? h('button.media-row.folder-row', { type: 'button', draggable: 'true', 'aria-label': label }, h('span.media-row-thumb.folder', icon('folder', 18)), h('span.media-row-text', h('span.media-row-name', b.name), h('span.media-row-facts', { 'aria-hidden': 'true' }, facts)))
    : h('button.tile.folder-tile', { type: 'button', draggable: 'true', 'aria-label': label },
      h('span.tile-preview.folder-preview', icon('folder', 34), tileNote('badge', count)),
      h('span.tile-label', b.name));
  el.addEventListener('click', () => open(b.id));
  el.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    showMenu({ x: e.clientX, y: e.clientY }, [
      { label: 'Open', icon: 'folderOpen', onSelect: () => open(b.id) },
      { label: 'Rename...', icon: 'pencil', onSelect: () => rename(b) },
      { label: 'New folder inside...', icon: 'folderPlus', onSelect: () => newFolder(b.id) },
      'separator',
      { label: 'Delete folder', icon: 'trash', danger: true, onSelect: () => removeFolder(b) },
    ], { label: b.name });
  });
  el.addEventListener('keydown', (e) => {
    if (e.key === 'F2') {
      e.preventDefault();
      rename(b);
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      removeFolder(b);
    }
  });
  el.addEventListener('dragstart', (e) => {
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData(BIN_MIME, b.id);
    e.dataTransfer.setData('text/plain', b.name);
  });
  installBinDropTarget(el, store, b.id);
  return asRow ? h('div.media-row-cell', { role: 'listitem' }, el) : el;
}

export function renderBreadcrumb(store, currentFolder, open) {
  const path = binPath(store.project, currentFolder());
  const crumbs = [{ id: null, name: 'All media' }, ...path];
  const nav = h('nav.media-crumbs', { 'aria-label': 'Folder path' });
  crumbs.forEach((c, i) => {
    const last = i === crumbs.length - 1;
    const b = h('button.media-crumb', { type: 'button', 'aria-current': last ? 'location' : null }, i === 0 ? icon('home', 13) : null, c.name);
    if (!last) b.addEventListener('click', () => open(c.id));
    installBinDropTarget(b, store, c.id);
    if (i) nav.append(h('span.media-crumb-sep', { 'aria-hidden': 'true' }, '/'));
    nav.append(b);
  });
  return nav;
}
