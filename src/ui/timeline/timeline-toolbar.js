/**
 * Timeline toolbar: tool selector, quick-add menu, edit/toggle buttons,
 * compound nest breadcrumb, zoom slider, and arrow-key toolbar navigation.
 */
import { h, announce } from '../../lib/dom.js';
import { icon } from '../../lib/icons.js';
import { timecode } from '../../lib/time.js';
import * as T from '../../model/timeline.js';
import { showMenu } from '../menu.js';
import { toast } from '../dialog.js';

const TOOL_LABEL = { select: 'Select tool', split: 'Split tool', forwardTrack: 'Select forward on track', forwardAll: 'Select forward on all tracks' };
const TOOL_ICON = { select: 'select', split: 'split', forwardTrack: 'arrowRight', forwardAll: 'rows' };

export function createTimelineToolbar(ctx, { minPps, maxPps, getPps, setPps, onToolChange, previewLine }) {
  const { store, player, actions } = ctx;
  let tool = 'select';

  const tb = (iconName, label, cmd, extra = {}) => {
    const b = h('button.icon-btn', { type: 'button', 'aria-label': label, 'data-tip': label, 'data-tip-cmd': cmd || null, 'data-cmd': cmd || null, 'data-icon': iconName, ...extra }, icon(iconName, 18));
    if (cmd) b.addEventListener('click', () => ctx.commands.run(cmd));
    return b;
  };
  const toolBtn = h('button.icon-btn.tool-btn', { type: 'button', 'aria-label': 'Select tool', 'data-tip': 'Tool' }, icon('select', 18), icon('chevronDown', 12));
  toolBtn.addEventListener('click', () => showMenu(toolBtn, [
    { label: 'Select', icon: 'select', shortcut: ctx.commands.keyFor('selectTool'), checked: tool === 'select', radio: true, onSelect: () => setTool('select') },
    { label: 'Split', icon: 'split', shortcut: ctx.commands.keyFor('splitTool'), checked: tool === 'split', radio: true, onSelect: () => setTool('split') },
    { label: 'Select forward on track', icon: 'arrowRight', checked: tool === 'forwardTrack', radio: true, onSelect: () => setTool('forwardTrack') },
    { label: 'Select forward on all tracks', icon: 'rows', checked: tool === 'forwardAll', radio: true, onSelect: () => setTool('forwardAll') },
  ], { label: 'Tools' }));

  // Add menu: quick ways to put something new on the timeline.
  const addBtn = h('button.icon-btn.add-btn', { type: 'button', 'aria-label': 'Add', 'data-tip': 'Add', 'aria-haspopup': 'menu' }, icon('plus', 18));
  addBtn.addEventListener('click', () => {
    const at = timecode(store.time, store.fps);
    const track = (kind) => () => store.update('Add track', (p) => Boolean(T.addTrack(p, kind)), { keepEmptyTracks: true });
    showMenu(addBtn, [
      { label: 'Import media...', icon: 'import', shortcut: ctx.commands.keyFor('import'), onSelect: () => ctx.commands.run('import') },
      { label: `Text at ${at}`, icon: 'text', shortcut: ctx.commands.keyFor('addText'), onSelect: () => ctx.commands.run('addText') },
      { label: 'Record voiceover...', icon: 'mic', onSelect: () => ctx.openVoiceover?.() },
      { label: `Marker at ${at}`, icon: 'bookmark', shortcut: ctx.commands.keyFor('marker'), onSelect: () => ctx.commands.run('marker') },
      'separator',
      { label: 'Video track', icon: 'film', onSelect: track('video') },
      { label: 'Audio track', icon: 'music', onSelect: track('audio') },
      { label: 'Text track', icon: 'text', onSelect: track('text') },
    ], { label: 'Add' });
  });

  const undoBtn = tb('undo', 'Undo', 'undo');
  const redoBtn = tb('redo', 'Redo', 'redo');
  const splitBtn = tb('split', 'Split', 'split');
  const delLeftBtn = tb('deleteLeft', 'Delete left', 'deleteLeft');
  const delRightBtn = tb('deleteRight', 'Delete right', 'deleteRight');
  const deleteBtn = tb('trash', 'Delete', 'delete');
  const freezeBtn = tb('freeze', 'Freeze frame', 'freeze');
  const cropBtn = tb('crop', 'Crop', 'crop');
  const mirrorBtn = tb('flipH', 'Mirror', 'mirror');
  const rotateBtn = tb('rotate', 'Rotate', 'rotate');
  const kfBtn = tb('keyframeAdd', 'Add keyframe', 'keyframe');
  const markerBtn = tb('bookmark', 'Add marker', 'marker');
  const kfPanelBtn = tb('easing', 'Keyframe panel', 'toggleKeyframePanel', { 'aria-pressed': 'false' });
  kfPanelBtn.classList.add('toggle');
  const micBtn = tb('mic', 'Record voiceover', null);
  micBtn.addEventListener('click', () => ctx.openVoiceover ? ctx.openVoiceover() : toast('Voiceover recording is not available yet.'));

  const toggle = (name, iconName, label, cmd) => {
    const b = tb(iconName, label, cmd, { 'aria-pressed': String(Boolean(store.toggles[name])) });
    b.classList.add('toggle');
    return b;
  };
  const rippleBtn = toggle('ripple', 'ripple', 'Ripple base track', 'toggleRipple');
  const snapBtn = toggle('snap', 'snapping', 'Snapping', 'toggleSnap');
  const linkBtn = toggle('linkOverlays', 'link', 'Overlays follow base clips', 'toggleLinkOverlays');
  const hoverBtn = toggle('hoverPreview', 'hoverPreview', 'Hover preview', 'toggleHoverPreview');
  const zoomOutBtn = tb('zoomOut', 'Zoom out', 'zoomOut');
  const zoomInBtn = tb('zoomIn', 'Zoom in', 'zoomIn');
  const fitBtn = tb('zoomFit', 'Zoom to fit', 'zoomFit');

  const zoomSlider = h('input.zoom-slider', { type: 'range', min: 0, max: 1000, step: 1, 'aria-label': 'Timeline zoom' });
  zoomSlider.addEventListener('input', () => {
    const v = Number(zoomSlider.value) / 1000;
    setPps(minPps * (maxPps / minPps) ** v, 'center');
  });

  const nestBack = h('button.btn.small.nest-back', { type: 'button', hidden: true }, icon('back', 14), h('span.nest-label'));
  nestBack.addEventListener('click', () => actions.closeCompound());

  const el = h('div.tl-toolbar', { role: 'toolbar', 'aria-label': 'Timeline tools' },
    h('div.tl-tools', nestBack, addBtn, h('span.tb-sep'), toolBtn, h('span.tb-sep'), undoBtn, redoBtn, h('span.tb-sep'), splitBtn, delLeftBtn, delRightBtn, deleteBtn, h('span.tb-sep.hide-sm'), h('span.hide-sm.tb-group', cropBtn, freezeBtn, mirrorBtn, rotateBtn, kfBtn, kfPanelBtn, markerBtn)),
    h('div.tl-tools.right', micBtn, h('span.tb-sep'), rippleBtn, snapBtn, linkBtn, hoverBtn, h('span.tb-sep'), zoomOutBtn, h('span.zoom-wrap', zoomSlider), zoomInBtn, fitBtn),
  );
  el.addEventListener('keydown', (e) => {
    // Toolbar pattern: arrow keys move between buttons.
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    if (e.target.matches('input[type=range]')) return;
    const btns = [...el.querySelectorAll('button:not(:disabled)')].filter((b) => b.offsetParent !== null);
    const i = btns.indexOf(document.activeElement);
    if (i < 0) return;
    e.preventDefault();
    e.stopPropagation();
    btns[(i + (e.key === 'ArrowRight' ? 1 : -1) + btns.length) % btns.length].focus();
  });

  function setTool(t) {
    tool = TOOL_LABEL[t] ? t : 'select';
    toolBtn.replaceChildren(icon(TOOL_ICON[tool], 18), icon('chevronDown', 12));
    toolBtn.setAttribute('aria-label', TOOL_LABEL[tool]);
    onToolChange(tool);
    announce(tool === 'split' ? 'Split tool. Click a clip to split it.' : tool === 'select' ? 'Select tool' : `${TOOL_LABEL[tool]}. Click a clip to select it and everything after it.`);
  }

  function syncZoomSlider() {
    zoomSlider.value = String(Math.round((Math.log(getPps() / minPps) / Math.log(maxPps / minPps)) * 1000));
    zoomSlider.style.setProperty('--pct', `${Number(zoomSlider.value) / 10}%`);
  }

  function syncToggles() {
    rippleBtn.setAttribute('aria-pressed', String(store.toggles.ripple));
    snapBtn.setAttribute('aria-pressed', String(store.toggles.snap));
    linkBtn.setAttribute('aria-pressed', String(store.toggles.linkOverlays));
    hoverBtn.setAttribute('aria-pressed', String(store.toggles.hoverPreview));
    if (!store.toggles.hoverPreview) {
      previewLine.hidden = true;
      player.setPreview(null);
    }
  }

  function syncButtons() {
    undoBtn.disabled = !store.history.canUndo();
    redoBtn.disabled = !store.history.canRedo();
    undoBtn.setAttribute('data-tip', store.history.canUndo() ? `Undo ${store.history.undoLabel}` : 'Undo');
    redoBtn.setAttribute('data-tip', store.history.canRedo() ? `Redo ${store.history.redoLabel}` : 'Redo');
    const sel = store.selected;
    const hasSel = store.selection.size > 0;
    deleteBtn.disabled = !hasSel;
    freezeBtn.disabled = !(sel && sel.clip.type === 'video');
    cropBtn.disabled = !(sel && (sel.clip.type === 'video' || sel.clip.type === 'image'));
    mirrorBtn.disabled = !(sel && 'transform' in sel.clip);
    rotateBtn.disabled = !(sel && 'transform' in sel.clip);
    kfBtn.disabled = !sel;
  }

  function syncNest(timelineEl) {
    const depth = store.nest.length;
    nestBack.hidden = !depth;
    timelineEl.classList.toggle('in-compound', depth > 0);
    nestBack.querySelector('.nest-label').textContent = depth ? `Back  ·  editing ${store.compoundName}` : '';
    nestBack.setAttribute('aria-label', depth ? `Back to the outer timeline. Editing ${store.compoundName}` : 'Back');
  }

  return {
    el,
    kfPanelBtn,
    getTool: () => tool,
    setTool,
    syncZoomSlider,
    syncToggles,
    syncButtons,
    syncNest,
  };
}
