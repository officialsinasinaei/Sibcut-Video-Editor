/**
 * Home Trash view and actions: restore, delete forever, and empty Trash.
 */
import { ArchiveRestore } from 'lucide';
import { h, announce } from '../lib/dom.js';
import { icon } from '../lib/icons.js';
import { TRASH_DAYS } from '../storage/library.js';
import { showMenu } from './menu.js';
import { confirmDialog, toast } from './dialog.js';
import { lucide, relTime, daysLeft } from './home-common.js';

export function renderTrashView(home) {
  const empty = h('button.btn.small', { type: 'button', disabled: !home.trash.length }, icon('trash', 14), 'Empty Trash');
  empty.addEventListener('click', () => emptyTrash(home));
  const list = h('div.project-grid.trash-grid', { role: 'list', 'aria-label': 'Projects in the Trash' });
  if (!home.loaded) list.append(h('div.home-loading', { role: 'status' }, h('div.spinner'), 'Loading...'));
  else if (home.loadError) list.append(h('div.home-empty', { role: 'listitem' }, icon('cloudOff', 28), h('p', "Couldn't load the Trash."), h('button.btn', { type: 'button', onclick: () => home.load() }, 'Try again')));
  else if (!home.trash.length) list.append(h('div.home-empty', { role: 'listitem' }, icon('trash', 28), h('p', 'The Trash is empty.')));
  else list.append(...home.trash.map((p) => trashCard(home, p)));
  return h('section.home-section', { 'aria-labelledby': 'trash-h' },
    h('div.section-head',
      h('div', h('h1#trash-h.view-title', 'Trash'), h('p.view-sub', `Projects in the Trash are deleted for good after ${TRASH_DAYS} days. Media files stay in your storage.`)),
      h('div.section-tools', empty)),
    list);
}

function trashCard(home, p) {
  const left = daysLeft(p.deletedAt);
  const restoreBtn = h('button.btn.small', { type: 'button', 'aria-label': `Restore ${p.name}` }, lucide(ArchiveRestore, 14), 'Restore');
  restoreBtn.addEventListener('click', () => restoreProject(home, p));
  const del = h('button.btn.small.ghost.danger-text', { type: 'button', 'aria-label': `Delete ${p.name} forever` }, 'Delete forever');
  del.addEventListener('click', () => deleteForever(home, p));
  const items = () => [
    { label: 'Restore', icon: 'undo', onSelect: () => restoreProject(home, p) },
    { label: 'Export project file', icon: 'download', onSelect: () => home.exportBundle(p) },
    'separator',
    { label: 'Delete forever', icon: 'trash', danger: true, onSelect: () => deleteForever(home, p) },
  ];
  const li = h('div.project-card.trashed', { role: 'listitem' },
    h('div.project-open.static', home.covers.cover(p),
      h('span.project-meta', h('span.project-title', p.name), h('span.project-sub', `Deleted ${relTime(p.deletedAt)}  ·  ${left} day${left === 1 ? '' : 's'} left`))),
    h('div.trash-actions', restoreBtn, del));
  li.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    showMenu({ x: e.clientX, y: e.clientY }, items(), { label: p.name });
  });
  return li;
}

export async function restoreProject(home, p, { quiet = false } = {}) {
  let restored = true;
  try {
    await home.library.restoreProject(p.id);
  } catch {
    restored = false;
    toast("Couldn't restore the project.", { kind: 'error' });
  }
  if (!restored) return;
  await home.refreshLists().catch(() => {});
  if (quiet) announce(`${p.name} restored`);
  else toast(`${p.name} restored`, { kind: 'success', action: { label: 'Open', onClick: () => home.onOpen(p.id) } });
}

export async function deleteForever(home, p) {
  if (await home.openElsewhere(p, 'delete it')) return;
  const ok = await confirmDialog({ title: 'Delete forever?', message: `${p.name} will be deleted permanently. This can't be undone.`, confirm: 'Delete forever', danger: true });
  if (!ok) return;
  let deleted = true;
  try {
    await home.library.deleteProject(p.id);
  } catch {
    deleted = false;
    toast("Couldn't delete the project.", { kind: 'error' });
  }
  if (!deleted) return;
  await home.refreshLists().catch(() => {});
  announce(`${p.name} deleted`);
}

export async function emptyTrash(home) {
  const n = home.trash.length;
  if (!n) return;
  const ok = await confirmDialog({ title: 'Empty the Trash?', message: `${n} project${n === 1 ? '' : 's'} will be deleted permanently. This can't be undone.`, confirm: 'Empty Trash', danger: true });
  if (!ok) return;
  let emptied = true;
  try {
    await home.library.emptyTrash();
  } catch {
    emptied = false;
    toast("Couldn't empty the Trash.", { kind: 'error' });
  }
  await home.refreshLists().catch(() => {});
  if (emptied) announce('Trash emptied');
}
