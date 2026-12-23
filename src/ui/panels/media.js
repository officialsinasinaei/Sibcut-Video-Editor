/**
 * Media tab: the project's media bin. Import local files, record the
 * camera or screen, organize media in folders, browse as a grid or a list
 * (sorted and filtered, both remembered per device), select several items
 * and add them to the timeline in order. Also offers backdrops generated
 * on the fly.
 */
import { h, announce } from '../../lib/dom.js';
import { icon } from '../../lib/icons.js';
import { allClipsDeep, removeAssetClips } from '../../model/compound.js';
import {
  binsOf, childBins, findBin, assetsInBin, sortAssets, filterAssets, MEDIA_SORTS, MEDIA_TYPES,
} from '../../model/bins.js';
import { MEDIA_ACCEPT } from '../../media/media-types.js';
import { tabLayout, tileGrid, emptyState, keepItemFocus } from './common.js';
import { renderTimelines, timelinesSignature } from './timelines.js';
import { showMenu, menuButton } from '../menu.js';
import { confirmDialog, toast } from '../dialog.js';
import { prefs, setPref } from '../prefs.js';
import { openRecordDialog } from '../record-dialog.js';
import { proxyMode } from '../../model/proxy.js';
import { getDesktopMedia } from '../../desktop/bridge.js';
import { proxyBadgeState, repaintProxies, proxyMenu } from './media-proxy.js';
import { renderBackdrops } from './media-backdrops.js';
import {
  createMediaFolder, renameMediaFolder, deleteMediaFolder, buildMoveMenu, createFolderItem, renderBreadcrumb,
} from './media-folders.js';
import { KIND_LABEL, KIND_ICON, assetFacts, createPosterCache, createAssetTile, createAssetRow } from './media-items.js';
import '../../styles/proxy.css';

export { assetFacts, proxyBadgeState };

const TYPE_CATS = new Set(['video', 'image', 'audio']);

const viewPref = () => (prefs().mediaView === 'list' ? 'list' : 'grid');
function sortPref() {
  const s = prefs().mediaSort || {};
  return { key: MEDIA_SORTS.some((x) => x.id === s.key) ? s.key : 'added', dir: s.dir === 'asc' ? 'asc' : 'desc' };
}
const typesPref = () => (Array.isArray(prefs().mediaTypes) ? prefs().mediaTypes.filter((t) => TYPE_CATS.has(t)) : []);

export function mediaTab(ctx) {
  const { store, actions, media } = ctx;
  const proxies = ctx.proxies || null;
  const fileInput = h('input', { type: 'file', multiple: true, accept: MEDIA_ACCEPT, hidden: true, 'aria-hidden': 'true', tabindex: '-1' });
  fileInput.addEventListener('change', async () => {
    const files = [...fileInput.files];
    fileInput.value = '';
    if (files.length) await importWithProgress(files);
  });
  let importing = 0;
  let folder = null; // open bin folder id (null: top level)
  const selection = new Set(); // asset ids
  let anchor = null; // last clicked asset id, for Shift ranges
  let visible = []; // assets in display order
  let layout = null;
  let disposed = false;
  const posters = createPosterCache(media, () => disposed);

  const currentFolder = () => (folder && findBin(store.project, folder) ? folder : null);

  async function importWithProgress(files) {
    importing += files.length;
    layout.refresh();
    try {
      await actions.importFiles(files, { folder: currentFolder() });
    } finally {
      importing -= files.length;
      layout.refresh();
    }
  }

  async function importFromDesktopPicker() {
    const desktopMedia = getDesktopMedia();
    if (!desktopMedia?.pickFiles) return;
    let picked;
    try {
      picked = await desktopMedia.pickFiles({ multiple: true });
    } catch (err) {
      console.error(err);
      if (!disposed) toast(err?.message || "Couldn't open the file picker.", { kind: 'error' });
      return;
    }
    if (disposed || picked?.canceled || !picked?.files?.length) return;
    const paths = picked.files.map((f) => (typeof f === 'string' ? f : f?.path)).filter(Boolean);
    if (!paths.length) return;
    importing += paths.length;
    layout.refresh();
    try {
      await actions.importPaths(paths, { folder: currentFolder() });
    } finally {
      importing -= paths.length;
      if (!disposed) layout.refresh();
    }
  }

  function openImport() {
    if (getDesktopMedia()?.pickFiles) return importFromDesktopPicker();
    fileInput.click();
  }

  /* Toolbar ------------------------------------------------------------------ */
  const importBtn = h('button.btn.primary.import-btn', { type: 'button' }, icon('import', 16), 'Import');
  importBtn.addEventListener('click', () => openImport());
  const recordBtn = h('button.btn.record-btn', { type: 'button' }, icon('record', 16), 'Record');
  menuButton(recordBtn, () => [
    { label: 'Camera', icon: 'camera', onSelect: () => openRecord('camera') },
    { label: 'Screen', icon: 'screen', onSelect: () => openRecord('screen') },
  ], { label: 'Record' });
  const folderBtn = h('button.icon-btn', { type: 'button', 'aria-label': 'New folder', 'data-tip': 'New folder' }, icon('folderPlus', 18));
  folderBtn.addEventListener('click', () => createMediaFolder(store, currentFolder()));

  const viewBtn = h('button.icon-btn.media-view-btn', { type: 'button' });
  const syncViewBtn = () => {
    const list = viewPref() === 'list';
    viewBtn.replaceChildren(icon(list ? 'grid' : 'list', 16));
    viewBtn.setAttribute('aria-label', list ? 'Show as grid' : 'Show as list');
    viewBtn.dataset.tip = list ? 'Grid view' : 'List view';
  };
  syncViewBtn();
  viewBtn.addEventListener('click', () => {
    setPref('mediaView', viewPref() === 'list' ? 'grid' : 'list');
    syncViewBtn();
    layout.refresh();
  });

  function sortMenu() {
    const s = sortPref();
    const types = typesPref();
    const setSort = (patch) => {
      setPref('mediaSort', { ...s, ...patch });
      layout.refresh();
    };
    const toggleType = (t) => {
      const cur = new Set(types.length ? types : MEDIA_TYPES.map((x) => x.id));
      if (cur.has(t)) cur.delete(t);
      else cur.add(t);
      const next = MEDIA_TYPES.map((x) => x.id).filter((x) => cur.has(x));
      // Nothing or everything checked both mean "all types".
      setPref('mediaTypes', next.length === MEDIA_TYPES.length || !next.length ? [] : next);
      layout.refresh();
    };
    return [
      { heading: 'Sort by' },
      ...MEDIA_SORTS.map((o) => ({ label: o.label, checked: s.key === o.id, radio: true, onSelect: () => setSort({ key: o.id }) })),
      'separator',
      { label: s.key === 'name' || s.key === 'type' ? 'A to Z' : 'Smallest first', checked: s.dir === 'asc', radio: true, onSelect: () => setSort({ dir: 'asc' }) },
      { label: s.key === 'name' || s.key === 'type' ? 'Z to A' : s.key === 'added' ? 'Newest first' : 'Largest first', checked: s.dir === 'desc', radio: true, onSelect: () => setSort({ dir: 'desc' }) },
      'separator',
      { heading: 'Show' },
      ...MEDIA_TYPES.map((t) => ({ label: t.label, checked: !types.length || types.includes(t.id), onSelect: () => toggleType(t.id) })),
      'separator',
      { label: 'Remove unused media...', icon: 'trash', onSelect: () => actions.removeUnusedMedia() },
      { label: 'Find missing media...', icon: 'search', onSelect: () => actions.findMissingMedia() },
    ];
  }

  function openFolder(binId) {
    folder = binId;
    selection.clear();
    anchor = null;
    if (layout.category !== 'project') layout.select('project');
    else layout.refresh();
    const name = binId ? findBin(store.project, binId)?.name : 'All media';
    announce(`Opened ${name}`);
  }

  /* Selection ------------------------------------------------------------------ */
  function clickAsset(a, e) {
    const ids = visible.map((x) => x.id);
    if (e.shiftKey && anchor && ids.includes(anchor)) {
      const [i, j] = [ids.indexOf(anchor), ids.indexOf(a.id)].sort((x, y) => x - y);
      if (!(e.metaKey || e.ctrlKey)) selection.clear();
      ids.slice(i, j + 1).forEach((id) => selection.add(id));
    } else if (e.metaKey || e.ctrlKey) {
      if (selection.has(a.id)) selection.delete(a.id);
      else selection.add(a.id);
      anchor = a.id;
    } else {
      const only = selection.size === 1 && selection.has(a.id);
      selection.clear();
      if (!only) selection.add(a.id);
      anchor = a.id;
    }
    syncSelection();
  }

  const selectedInOrder = () => visible.filter((a) => selection.has(a.id));

  function addSelection() {
    const list = selectedInOrder();
    if (!list.length) return;
    if (list.length === 1) actions.addAsset(list[0]);
    else actions.addAssets(list);
  }

  async function removeAssets(list) {
    const outside = actions.usedOutsideCompound?.(list.map((a) => a.id)) || [];
    if (outside.length) {
      const what = outside.length === 1 ? `${store.project.assets[outside[0]]?.name || 'This item'} is` : `${outside.length} of these are`;
      toast(`${what} also used outside this compound clip. Close the compound clip to delete ${outside.length === 1 ? 'it' : 'them'}.`, { kind: 'info' });
      return;
    }
    const used = new Set(allClipsDeep(store.project).map((c) => c.assetId));
    const inUse = list.filter((a) => used.has(a.id));
    const title = list.length === 1 ? 'Delete media?' : `Delete ${list.length} items?`;
    if (inUse.length && !(await confirmDialog({ title, message: inUse.length === 1 && list.length === 1 ? `${list[0].name} is used on the timeline. Its clips will be removed too.` : `${inUse.length} of these are used on the timeline. Their clips will be removed too.`, confirm: 'Delete', danger: true }))) return;
    if (list.length === 1) {
      actions.removeAsset(list[0].id);
      return;
    }
    const ids = new Set(list.map((a) => a.id));
    store.update(`Delete ${list.length} items`, (p) => {
      removeAssetClips(p, ids);
      for (const id of ids) delete p.assets[id];
    });
    announce(`Deleted ${list.length} items`);
  }

  const selBar = h('div.media-selbar', { role: 'toolbar', 'aria-label': 'Selected media', hidden: true });
  function syncSelection() {
    // The selection is what is on show: the bar counts and acts on exactly those items, so a
    // category, folder or search that hides an item also drops it from the selection.
    const shown = new Set(visible.map((a) => a.id));
    for (const id of [...selection]) if (!shown.has(id) || !store.project.assets[id]) selection.delete(id);
    for (const el of layout.el.querySelectorAll('[data-asset]')) {
      const on = selection.has(el.dataset.asset);
      el.classList.toggle('selected', on);
      el.setAttribute('aria-pressed', String(on));
    }
    const n = selection.size;
    selBar.hidden = n === 0;
    if (!n) {
      selBar.replaceChildren();
      return;
    }
    const add = h('button.btn.small.primary', { type: 'button' }, icon('plus', 14), n === 1 ? 'Add to timeline' : `Add ${n} to timeline`);
    add.addEventListener('click', addSelection);
    const mv = h('button.btn.small', { type: 'button' }, icon('folderInput', 14), 'Move');
    menuButton(mv, () => buildMoveMenu(store, [...selection], currentFolder), { label: 'Move to folder' });
    const del = h('button.icon-btn.small', { type: 'button', 'aria-label': `Delete ${n === 1 ? 'selected item' : `${n} selected items`}`, 'data-tip': 'Delete' }, icon('trash', 14));
    del.addEventListener('click', () => removeAssets(selectedInOrder()));
    const clear = h('button.icon-btn.small', { type: 'button', 'aria-label': 'Clear selection', 'data-tip': 'Clear selection' }, icon('close', 14));
    clear.addEventListener('click', () => {
      selection.clear();
      syncSelection();
    });
    selBar.replaceChildren(h('span.media-selcount', { role: 'status' }, `${n} selected`), add, mv, del, clear);
  }

  function assetMenu(a, e) {
    if (!selection.has(a.id)) {
      selection.clear();
      selection.add(a.id);
      anchor = a.id;
      syncSelection();
    }
    const list = selectedInOrder();
    const many = list.length > 1;
    showMenu({ x: e.clientX, y: e.clientY }, [
      { label: many ? `Add ${list.length} to timeline` : 'Add to timeline', icon: 'plus', onSelect: addSelection },
      !many && a.kind === 'video' && a.hasAudio ? { label: 'Add audio only', icon: 'music', onSelect: () => actions.addAsset({ ...a, kind: 'audio' }) } : null,
      { label: 'Move to folder', icon: 'folderInput', submenu: () => buildMoveMenu(store, list.map((x) => x.id), currentFolder) },
      !many ? { label: 'Show on timeline', icon: 'search', onSelect: () => actions.revealAsset(a.id) } : null,
      !many ? { label: 'Replace file...', icon: 'replace', onSelect: () => actions.replaceAssetFile(a.id) } : null,
      ...proxyMenu(list, store, actions, proxies),
      'separator',
      { label: many ? `Delete ${list.length} items` : 'Delete', icon: 'trash', danger: true, onSelect: () => removeAssets(list) },
    ].filter(Boolean), { label: many ? `${list.length} items` : a.name });
  }

  function dragData(a) {
    const ids = selection.has(a.id) ? selectedInOrder().map((x) => x.id) : [a.id];
    return { kind: 'asset', assetId: a.id, assetIds: ids };
  }

  /** The file of this media is not in storage (see actions.checkMissingMedia). */
  const isMissing = (a) => Boolean(a.hash && media?.missing?.has(a.hash));
  const itemEnv = { store, actions, proxies, selection, posters, isMissing, clickAsset, dragData, assetMenu };
  const folderEnv = {
    store,
    open: openFolder,
    rename: (b) => renameMediaFolder(store, b),
    removeFolder: (b) => deleteMediaFolder(store, b, { getFolder: () => folder, setFolder: (v) => { folder = v; } }),
    newFolder: (parent) => createMediaFolder(store, parent),
  };

  /* Bin ------------------------------------------------------------------------ */
  function renderBin(cat, q) {
    const s = sortPref();
    const types = typesPref();
    const asList = viewPref() === 'list';
    const used = new Set(allClipsDeep(store.project).map((c) => c.assetId));
    const inFolders = cat === 'project' && !q;
    if (folder && !findBin(store.project, folder)) folder = null;
    const pool = inFolders ? assetsInBin(store.project, folder) : Object.values(store.project.assets);
    const typeFilter = TYPE_CATS.has(cat) ? [cat] : types;
    visible = sortAssets(filterAssets(pool, { types: typeFilter, query: q }), s);
    const folders = inFolders ? childBins(store.project, folder) : [];
    const status = importing ? h('div.import-progress', { role: 'status' }, h('div.spinner'), `Importing ${importing} file${importing === 1 ? '' : 's'}...`) : null;
    const crumbs = cat === 'project' && (binsOf(store.project).length || folder) && !q ? renderBreadcrumb(store, currentFolder, openFolder) : null;
    const total = Object.keys(store.project.assets).length;

    if (!visible.length && !folders.length) {
      let empty;
      if (q) empty = emptyState('search', 'No matches', 'Try another name.');
      else if (!total) {
        const cta = h('button.btn.primary', { type: 'button' }, icon('import', 16), 'Import media');
        cta.addEventListener('click', () => openImport());
        empty = h('div.drop-zone', emptyState('import', 'Import your media', 'Drag videos, photos and audio here, or choose files. You can also record your camera or screen.', cta));
      } else if (folder) empty = emptyState('folderOpen', 'This folder is empty', 'Drag media here, or import while the folder is open.');
      else if (TYPE_CATS.has(cat)) empty = emptyState(KIND_ICON[cat], `No ${KIND_LABEL[cat].toLowerCase()} media`, 'Import some to see it here.');
      else empty = emptyState('filter', 'Nothing to show', 'Some media types are hidden. Change what is shown in the sort and filter menu.');
      return h('div.media-bin', status, crumbs, empty);
    }

    const showFolder = !inFolders && binsOf(store.project).length > 0;
    const label = folder ? `Folder ${findBin(store.project, folder)?.name}` : 'Project media';
    let body;
    if (asList) {
      body = h('div.media-list', { role: 'list', 'aria-label': label },
        folders.map((b) => createFolderItem(b, true, folderEnv)),
        visible.map((a) => createAssetRow(a, used.has(a.id), showFolder, itemEnv)));
    } else {
      body = tileGrid([
        ...folders.map((b) => createFolderItem(b, false, folderEnv)),
        ...visible.map((a) => createAssetTile(a, used.has(a.id), showFolder, itemEnv)),
      ], { label, className: 'media-grid' });
    }
    body.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        e.stopPropagation();
        visible.forEach((a) => selection.add(a.id));
        syncSelection();
      } else if (e.key === 'Escape' && selection.size) {
        e.stopPropagation();
        selection.clear();
        syncSelection();
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && selection.size && e.target.closest('[data-asset]')) {
        e.preventDefault();
        e.stopPropagation();
        removeAssets(selectedInOrder());
      }
    });
    // List rows move with the arrow keys too.
    if (asList) {
      body.setAttribute('data-own-arrows', '');
      body.addEventListener('keydown', (e) => {
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
        const rows = [...body.querySelectorAll('.media-row')];
        const i = rows.indexOf(document.activeElement);
        const j = i + (e.key === 'ArrowDown' ? 1 : -1);
        if (i >= 0 && j >= 0 && j < rows.length) {
          e.preventDefault();
          rows[j].focus();
        }
      });
    }
    return h('div.media-bin', status, crumbs, body);
  }

  layout = tabLayout({
    title: 'Media',
    categories: [
      {
        id: 'bin',
        label: 'Project',
        children: [
          { id: 'project', label: 'All media' },
          { id: 'video', label: 'Videos' },
          { id: 'image', label: 'Photos' },
          { id: 'audio', label: 'Audio' },
        ],
      },
      { id: 'timelines', label: 'Timelines', icon: 'timelines' },
      { id: 'backdrops', label: 'Backdrops' },
    ],
    topbar: [importBtn, recordBtn, folderBtn, fileInput],
    toolbar: viewBtn,
    menu: sortMenu,
    menuLabel: 'Sort and filter',
    menuActive: () => typesPref().length > 0 || sortPref().key !== 'added' || sortPref().dir !== 'desc',
    render(cat, q) {
      posters.clear();
      const binView = cat === 'project' || TYPE_CATS.has(cat);
      viewBtn.hidden = !binView;
      layout?.el.querySelector('.asset-menu-btn')?.toggleAttribute('hidden', !binView);
      folderBtn.disabled = !binView;
      if (!binView) {
        // Backdrops, timelines and generated results are not project media: nothing stays selected behind them.
        visible = [];
        if (selection.size) queueMicrotask(syncSelection);
      }
      if (cat === 'backdrops') return renderBackdrops(q, store, actions, currentFolder);
      if (cat === 'timelines') return renderTimelines(ctx, q);
      const out = renderBin(cat, q);
      queueMicrotask(syncSelection);
      return out;
    },
  });
  layout.el.querySelector('.asset-main')?.append(selBar);
  layout.el.querySelector('.asset-menu-btn')?.toggleAttribute('hidden', !['project', 'video', 'image', 'audio'].includes(layout.category));
  layout.el.classList.add('media-tab');

  function openRecord(mode) {
    openRecordDialog(ctx, { mode, folder: currentFolder() });
  }

  // Drop files anywhere on the tab.
  layout.el.addEventListener('dragover', (e) => {
    if ([...(e.dataTransfer?.types || [])].includes('Files')) {
      e.preventDefault();
      layout.el.classList.add('drop-target');
    }
  });
  layout.el.addEventListener('dragleave', (e) => {
    if (!layout.el.contains(e.relatedTarget)) layout.el.classList.remove('drop-target');
  });
  layout.el.addEventListener('drop', (e) => {
    layout.el.classList.remove('drop-target');
    const files = [...(e.dataTransfer?.files || [])];
    if (!files.length) return;
    e.preventDefault();
    importWithProgress(files);
  });

  let pendingRefresh = 0;
  const refreshSoon = () => {
    cancelAnimationFrame(pendingRefresh);
    pendingRefresh = requestAnimationFrame(() => {
      keepItemFocus(layout.el, () => layout.refresh());
    });
  };
  // Re-render only when the media list, folders or which media is in use change.
  const signature = () => {
    const used = new Set(allClipsDeep(store.project).map((c) => c.assetId));
    const assets = Object.values(store.project.assets).map((a) => `${a.id}:${used.has(a.id) ? 1 : 0}:${a.folder || ''}:${a.name}`).join('|');
    const timelines = layout?.category === 'timelines' ? timelinesSignature(store.project) : '';
    return `${assets}#${binsOf(store.project).map((b) => `${b.id}:${b.name}:${b.parent || ''}`).join('|')}#${timelines}#${proxyMode(store.project)}`;
  };
  let sig = signature();
  const off = store.on('change', () => {
    const next = signature();
    if (next === sig) return;
    sig = next;
    refreshSoon();
  });

  const offProxies = proxies?.on('change', ({ hash } = {}) => repaintProxies(layout.el, store, proxies, hash));
  const offMissing = media?.on?.('missing', refreshSoon);
  const offPosters = media?.on?.('poster', posters.repaint);

  return {
    el: layout.el,
    openImport,
    openRecord,
    dispose() {
      disposed = true;
      cancelAnimationFrame(pendingRefresh);
      posters.clear();
      off();
      offProxies?.();
      offMissing?.();
      offPosters?.();
      layout.dispose();
    },
  };
}
