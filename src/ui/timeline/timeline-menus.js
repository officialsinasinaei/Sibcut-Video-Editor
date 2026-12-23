/**
 * Context menus for timeline tracks, keyframes, and clips.
 */
import { US } from '../../lib/time.js';
import * as T from '../../model/timeline.js';
import { CLIP_LABELS } from '../../model/project.js';
import { showMenu } from '../menu.js';
import { saveClipPreset, presetMenu } from '../clip-presets.js';
import { LABEL_COLORS, LABEL_NAMES, EASE_LABELS } from '../organize-actions.js';

export function openTrackMenu({ store, actions }, anchor, track, trackNames) {
  const av = track.kind === 'audio' || track.kind === 'video';
  const tracks = store.project.tracks;
  const i = tracks.indexOf(track);
  const canUp = !track.main && tracks[i - 1]?.kind === track.kind && !tracks[i - 1]?.main;
  const canDown = !track.main && tracks[i + 1]?.kind === track.kind && !tracks[i + 1]?.main;
  showMenu(anchor, [
    { label: 'Rename track...', icon: 'pencil', onSelect: () => actions.renameTrack(track.id) },
    { label: 'Select all clips on track', icon: 'select', disabled: !track.clips.length, onSelect: () => actions.selectTrackClips(track.id) },
    av ? { label: track.solo ? 'Unsolo track' : 'Solo track', icon: 'solo', checked: Boolean(track.solo), onSelect: () => actions.toggleSolo(track.id) } : null,
    track.kind === 'video' ? {
      label: 'Show audio waveform',
      icon: 'waveform',
      checked: track.showWaveform !== false,
      onSelect: () => store.update('Toggle audio waveform', (proj) => {
        const t = T.findTrack(proj, track.id);
        if (!t) return false;
        t.showWaveform = !(t.showWaveform !== false);
      }, { structural: false }),
    } : null,
    { label: 'Track height', icon: 'rows', submenu: () => ['small', 'medium', 'large'].map((sz) => ({ label: sz[0].toUpperCase() + sz.slice(1), radio: true, checked: (track.size || 'medium') === sz, onSelect: () => actions.setTrackSize(track.id, sz) })) },
    'separator',
    { label: 'Move up', icon: 'arrowUp', disabled: !canUp, onSelect: () => actions.moveTrack(track.id, -1) },
    { label: 'Move down', icon: 'arrowDown', disabled: !canDown, onSelect: () => actions.moveTrack(track.id, 1) },
    { label: `Add ${trackNames[track.kind].toLowerCase()} track above`, icon: 'insertAbove', onSelect: () => actions.addTrackNear(track.id, track.kind, false) },
    track.kind !== 'video' || !track.main ? { label: `Add ${trackNames[track.kind].toLowerCase()} track below`, icon: 'insertBelow', onSelect: () => actions.addTrackNear(track.id, track.kind, true) } : null,
    'separator',
    { label: track.main ? 'Clear base track' : 'Delete track', icon: 'trash', danger: true, disabled: track.main && !track.clips.length, onSelect: () => actions.deleteTrack(track.id) },
  ].filter(Boolean), { label: track._label || 'Track' });
}

export function openKeyMenu({ store, actions }, anchor, id, local) {
  const clip = T.findClip(store.project, id)?.clip;
  if (!clip) return;
  const cur = T.keyEaseAt(clip, local, Math.round(US / store.fps / 2));
  showMenu(anchor, [
    ...Object.entries(EASE_LABELS).map(([k, label]) => ({ label, icon: 'easing', radio: true, checked: cur === k, onSelect: () => actions.setKeyEase(k, id, local) })),
    'separator',
    { label: 'Go to keyframe', icon: 'keyframe', onSelect: () => store.seek(clip.start + local) },
    { label: 'Delete keyframe', icon: 'trash', danger: true, onSelect: () => actions.removeKeyframesAt(id, local) },
  ], { label: 'Keyframe' });
}

export function openClipMenu(ctx, anchor, id) {
  const { store, actions, commands } = ctx;
  const f = T.findClip(store.project, id);
  if (!f) return;
  const c = f.clip;
  const k = (cmd) => commands.keyFor(cmd);
  const media = c.type === 'video' || c.type === 'image' || c.type === 'audio';
  const visual = 'transform' in c;
  const multi = store.selection.size > 1;
  const sel = store.selectedIds.map((x) => T.findClip(store.project, x)?.clip).filter(Boolean);
  const allOff = sel.length > 0 && sel.every((x) => x.disabled);
  const grouped = sel.some((x) => x.group);
  const oneGroup = sel.length > 1 && sel.every((x) => x.group && x.group === sel[0].group);
  const hasAudio = c.type === 'video' && store.project.assets[c.assetId]?.hasAudio && !c.audioDetached;
  const editItems = [
    c.type === 'video' ? { label: 'Freeze frame', icon: 'freeze', shortcut: k('freeze'), onSelect: () => actions.freeze() } : null,
    c.type === 'video' && !c.freeze ? { label: c.reversed ? 'Play forward' : 'Reverse', icon: 'reverse', onSelect: () => actions.reverseClip(id) } : null,
    visual ? { label: 'Mirror', icon: 'flipH', onSelect: () => actions.mirror() } : null,
    visual ? { label: 'Rotate 90 degrees', icon: 'rotate', onSelect: () => actions.rotate() } : null,
    c.type === 'video' || c.type === 'image' ? { label: 'Crop...', icon: 'crop', shortcut: k('crop'), onSelect: () => ctx.openCrop?.(id) } : null,
    hasAudio ? { label: 'Detach audio', icon: 'detachAudio', shortcut: k('detachAudio'), onSelect: () => actions.detachAudio() } : null,
    c.type === 'video' && store.project.assets[c.assetId]?.hasAudio ? { label: 'Extract audio', icon: 'fileAudio', onSelect: () => actions.extractAudio(id) } : null,
    c.type === 'video' && !c.freeze ? { label: 'Split at scene changes', icon: 'scissors', onSelect: () => actions.splitScenes(id) } : null,
    c.type === 'video' || c.type === 'image' ? { label: c.cutout ? 'Keep background' : 'Remove background', icon: 'cutout', disabled: f.track.locked, onSelect: () => actions.removeBackground(id) } : null,
    c.type === 'video' || c.type === 'image' ? { label: 'Remove object...', icon: 'eraser', onSelect: () => ctx.inspector?.showVideoSub?.('remove') } : null,
    c.type === 'video' && !c.freeze ? { label: 'Stabilize...', icon: 'focus', onSelect: () => actions.stabilize(id) } : null,
    c.type === 'video' && !c.freeze ? { label: 'Remove flicker...', icon: 'brightness', onSelect: () => actions.removeFlicker(id) } : null,
    visual && !f.track.main ? { label: 'Track motion...', icon: 'crosshair', disabled: f.track.locked, onSelect: () => ctx.openTracking?.(id) } : null,
    store.selection.size === 2 ? { label: 'Sync the two clips by sound', icon: 'waveform', onSelect: () => actions.syncBySound() } : null,
  ].filter(Boolean);
  showMenu(anchor, [
    { label: 'Copy', icon: 'copy', shortcut: k('copy'), onSelect: () => actions.copy() },
    { label: 'Cut', icon: 'scissors', shortcut: k('cut'), onSelect: () => actions.cut() },
    { label: 'Paste', icon: 'paste', shortcut: k('paste'), disabled: !actions.hasClipboard(), onSelect: () => actions.paste() },
    { label: 'Duplicate', icon: 'copy', shortcut: k('duplicate'), onSelect: () => actions.duplicate() },
    { label: 'Delete', icon: 'trash', shortcut: k('delete'), danger: true, onSelect: () => actions.deleteSelected() },
    'separator',
    { label: 'Copy attributes', icon: 'clipboard', shortcut: k('copyAttributes'), onSelect: () => actions.copyAttributes(id) },
    { label: 'Paste attributes...', icon: 'paste', shortcut: k('pasteAttributes'), disabled: !actions.hasAttributes(), onSelect: () => actions.pasteAttributes() },
    { label: 'Save as preset...', icon: 'bookmark', onSelect: () => saveClipPreset(ctx, id) },
    { label: 'Apply preset', icon: 'bookmark', submenu: () => presetMenu(ctx, c) },
    'separator',
    { label: 'Split', icon: 'split', shortcut: k('split'), onSelect: () => actions.split() },
    editItems.length ? { label: 'Edit', icon: 'wand', submenu: () => editItems } : null,
    media && c.type !== 'image' ? { label: c.muted ? 'Unmute clip' : 'Mute clip', icon: c.muted ? 'volume' : 'mute', onSelect: () => actions.toggleClipMute(id) } : null,
    media ? { label: 'Replace clip', icon: 'replace', submenu: () => {
      const list = Object.values(store.project.assets).filter((a) => a.id !== c.assetId && (c.type === 'audio' ? a.kind !== 'image' : a.kind !== 'audio'));
      return list.length ? list.map((a) => ({ label: a.name, icon: a.kind === 'image' ? 'image' : a.kind === 'audio' ? 'music' : 'film', onSelect: () => actions.replaceClip(id, a) })) : [{ label: 'Import media first', disabled: true }];
    } } : null,
    'separator',
    { label: 'Create compound clip', icon: 'layers', shortcut: k('compound'), onSelect: () => actions.createCompound() },
    c.type === 'compound' ? { label: 'Open compound clip', icon: 'layers', onSelect: () => actions.openCompound(id) } : null,
    c.type === 'compound' ? { label: 'Break apart', icon: 'ungroup', shortcut: k('breakApart'), onSelect: () => actions.breakApartCompound(id) } : null,
    multi && sel.filter((x) => x.type === 'video').length >= 2 ? { label: 'Create multi-camera clip...', icon: 'multicam', onSelect: () => actions.createMulticam() } : null,
    c.multicam ? { label: 'Flatten multi-camera clip', icon: 'rows', onSelect: () => actions.flattenMulticam(id) } : null,
    multi && !oneGroup ? { label: 'Group', icon: 'group', shortcut: k('group'), onSelect: () => actions.group() } : null,
    grouped ? { label: 'Ungroup', icon: 'ungroup', shortcut: k('ungroup'), onSelect: () => actions.ungroup() } : null,
    { label: allOff ? 'Enable clip' : 'Disable clip', icon: allOff ? 'power' : 'powerOff', shortcut: k('toggleDisabled'), onSelect: () => actions.toggleDisabled() },
    { label: 'Label', icon: 'tag', submenu: () => [
      { label: 'None', radio: true, checked: !c.label, onSelect: () => actions.setLabel(null) },
      ...CLIP_LABELS.map((l) => ({ label: LABEL_NAMES[l], radio: true, checked: c.label === l, swatch: LABEL_COLORS[l], onSelect: () => actions.setLabel(l) })),
    ] },
    { label: 'Mark as in and out', icon: 'range', shortcut: k('markClip'), onSelect: () => actions.rangeFromSelection() },
    c.transition ? { label: 'Remove transition', icon: 'transition', onSelect: () => actions.applyTransition(null, { clipId: id }) } : null,
  ].filter(Boolean), { label: T.clipLabel(store.project, c) });
}
