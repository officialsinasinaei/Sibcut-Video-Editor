/**
 * Timeline clip elements, badges, multi-camera angle labels/cuts, transition
 * chips, and roving focus restoration after re-renders.
 */
import { h, clamp } from '../../lib/dom.js';
import { icon } from '../../lib/icons.js';
import { US, timecode, spokenDuration } from '../../lib/time.js';
import * as T from '../../model/timeline.js';
import { hasCurve } from '../../model/speed-curve.js';
import { keyTimes } from '../../model/keyframes.js';
import { TRANSITIONS } from '../../model/catalog.js';
import { LABEL_COLORS, easeLabel } from '../organize-actions.js';
import { angleAt, angleName, visibleCuts } from '../../model/multicam.js';
import { getCutoutClipProgress } from '../../engine/cutout.js';
import { pref } from '../preferences-dialog.js';
import { trackNames } from './timeline-headers.js';

const MIN_WAVE_UI_W = 28;

export function calcVideoWaveHeight(rowH, { trackSize, hasAudio, showWaveform, audioDetached } = {}) {
  if (!hasAudio || !showWaveform || audioDetached || trackSize === 'small') return 0;
  const bodyH = rowH - 18;
  if (bodyH < 32) return 0;
  return Math.max(14, Math.min(32, Math.round(bodyH * 0.35)));
}

export function snapVolume(raw, snapDelta = 0.06) {
  const v = clamp(raw, 0, 2);
  if (Math.abs(v - 1) <= snapDelta) return 1;
  if (v <= 0.02) return 0;
  if (v >= 1.98) return 2;
  return Math.round(v * 100) / 100;
}

export function formatVolumeTip(volume) {
  const v = clamp(volume ?? 1, 0, 2);
  const pct = Math.round(v * 100);
  if (v <= 0.0005) return `-∞ dB (0%)`;
  const db = 20 * Math.log10(v);
  if (Math.abs(db) < 0.05) return `0.0 dB (${pct}%)`;
  const sign = db > 0 ? '+' : '-';
  return `${sign}${Math.abs(db).toFixed(1)} dB (${pct}%)`;
}

export function formatFadeTip(side, us) {
  const sec = Math.max(0, us) / US;
  return `${side === 'in' ? 'Fade in' : 'Fade out'} ${sec.toFixed(2)}s`;
}

export function clipWaveHeight(clip, track, rowH, asset, media) {
  if (!clip || !track || track.locked) return 0;
  if (clip.type !== 'audio' && clip.type !== 'video') return 0;
  if (!asset || asset.hasAudio === false) return 0;
  if (media?.peaksStatus?.(asset) === 'empty') return 0;
  if (clip.type === 'audio') return Math.max(0, rowH - 16);
  if (clip.freeze) return 0;
  const showWaveform = pref('showVideoWaveforms') !== false && track.showWaveform !== false;
  return calcVideoWaveHeight(rowH, {
    trackSize: track.size,
    hasAudio: Boolean(asset.hasAudio),
    showWaveform,
    audioDetached: Boolean(clip.audioDetached),
  });
}

const TYPE_LABEL = { video: 'Video', image: 'Photo', audio: 'Audio', text: 'Text', sticker: 'Graphic', avatar: 'Avatar', effect: 'Effect', filter: 'Filter', adjust: 'Color layer', compound: 'Compound clip' };

function iconForClip(c) {
  if (c.multicam) return 'multicam';
  return { video: 'film', image: 'image', audio: 'music', text: 'text', sticker: 'sticker', avatar: 'avatar', effect: 'effects', filter: 'filters', adjust: 'adjust', compound: 'layers' }[c.type];
}

/**
 * A clip's spoken name. It starts with the text shown on the clip (name,
 * length, badges), so speech input and screen readers match what is seen.
 */
function clipAria(clip, track, e) {
  const visible = [e.name.textContent, e.dur.textContent, e.badges.textContent].filter(Boolean).join(' ');
  const bits = [visible, TYPE_LABEL[clip.type], `starts at ${spokenDuration(clip.start)}`, `length ${spokenDuration(clip.duration)}`];
  if (track.main) bits.push('base track');
  if (hasCurve(clip)) bits.push('speed curve');
  else if (clip.speed && clip.speed !== 1) bits.push(`speed ${clip.speed}x`);
  if (clip.muted) bits.push('muted');
  if (track.locked) bits.push('locked');
  return bits.join(', ');
}

export function createClipsRenderer(ctx, env) {
  const { store, media, actions } = ctx;
  const { content, tracksEl, clipEls, trChips, timeToX, getPps, getRows, getDrag, getActiveId, setActiveId, render, chipDown } = env;
  // Multi-camera clips on screen: their label names the angle at the playhead.
  let multicams = [];

  function clipEl(clip) {
    let e = clipEls.get(clip.id);
    if (!e) {
      const name = h('span.clip-name');
      const dur = h('span.clip-dur');
      const badges = h('span.clip-badges');
      const cv = h('canvas.clip-canvas', { 'aria-hidden': 'true' });
      const kf = h('div.clip-kf', { 'aria-hidden': 'true' });
      const cuts = h('div.clip-cuts', { 'aria-hidden': 'true' });
      const cutoutFill = h('div.clip-cutout-fill');
      const cutoutBar = h('div.clip-cutout-bar', {
        hidden: true,
        'data-state': 'pending',
        'data-bake-state': 'idle',
        role: 'progressbar',
        'aria-label': 'Cutout cache progress',
        'aria-valuemin': '0',
        'aria-valuemax': '100',
        'aria-valuenow': '0',
      }, cutoutFill);
      const node = h('div.tl-clip', { role: 'option', tabindex: '-1', 'data-id': clip.id },
        cv,
        cuts,
        // The spaces are not laid out (flex) but keep the words apart in the clip's text.
        h('div.clip-head', h('span.clip-type', icon(iconForClip(clip), 12)), name, ' ', dur, ' ', badges),
        kf,
        cutoutBar,
        h('div.clip-trim.l', { 'data-edge': 'start', 'aria-hidden': 'true' }),
        h('div.clip-trim.r', { 'data-edge': 'end', 'aria-hidden': 'true' }),
      );
      e = {
        node, name, dur, badges, cv, kf, cuts, cutoutBar, cutoutFill,
        waveUi: null, waveVol: null, waveFadeIn: null, waveFadeOut: null,
        sig: '', cutSig: '', cutoutSig: '', kfSig: '', waveSig: '',
      };
      clipEls.set(clip.id, e);
    }
    return e;
  }

  function updateCutoutBar(e, clip) {
    if (!e?.cutoutBar) return;
    if (!clip?.cutout) {
      if (!e.cutoutBar.hidden) {
        e.cutoutBar.hidden = true;
        e.cutoutSig = '';
      }
      return;
    }
    const asset = clip.assetId ? store.project.assets?.[clip.assetId] : null;
    const prog = getCutoutClipProgress(clip, asset, store.fps);
    const status = prog.status || 'pending';
    const bakeState = prog.bakeState || 'idle';
    const fps = prog.fps || 30;
    const done = prog.done || 0;
    const total = prog.total || 0;
    const pct = status === 'ready' ? 100 : Math.max(0, Math.min(100, Math.round((prog.fraction || 0) * 100)));
    const sig = `${status}|${bakeState}|${pct}|${done}|${total}|${fps}`;
    if (e.cutoutSig === sig && !e.cutoutBar.hidden) return;
    e.cutoutSig = sig;
    e.cutoutBar.hidden = false;
    e.cutoutBar.dataset.state = status;
    e.cutoutBar.dataset.bakeState = bakeState;
    e.cutoutFill.style.width = `${status === 'pending' ? 100 : pct}%`;
    e.cutoutBar.setAttribute('aria-valuenow', String(status === 'pending' ? 0 : pct));
    const fpsLabel = `${Number.isInteger(fps) ? fps : Number(fps.toFixed(2))} fps`;
    if (status === 'ready') {
      e.cutoutBar.title = `Cutout cached & ready (${fpsLabel})`;
      e.cutoutBar.setAttribute('aria-valuetext', `Cached and ready (${fpsLabel})`);
    } else if (status === 'analyzing') {
      const count = total > 0 ? ` (${done}/${total})` : '';
      const prefix = bakeState === 'canceled' ? 'Cutout bake canceled' : bakeState === 'paused' ? 'Cutout bake paused' : 'Analyzing cutout…';
      e.cutoutBar.title = `${prefix} ${pct}%${count}`;
      e.cutoutBar.setAttribute('aria-valuetext', `${prefix} ${pct}%${count}`);
    } else {
      e.cutoutBar.title = bakeState === 'canceled'
        ? `Cutout bake canceled (${fpsLabel})`
        : `Cutout pending analysis (${fpsLabel})`;
      e.cutoutBar.setAttribute('aria-valuetext', e.cutoutBar.title);
    }
  }

  function updateWaveUi(e, clip, track, rowH, w, pps, drag) {
    const asset = clip.assetId ? store.project.assets?.[clip.assetId] : null;
    const waveH = w >= MIN_WAVE_UI_W ? clipWaveHeight(clip, track, rowH, asset, media) : 0;
    if (waveH <= 0) {
      if (e.waveUi) {
        e.waveUi.remove();
        e.waveUi = null;
        e.waveVol = null;
        e.waveFadeIn = null;
        e.waveFadeOut = null;
        e.waveSig = '';
      }
      return;
    }
    if (drag?.waveClipId === clip.id && e.waveUi) return;
    if (!e.waveUi) {
      const waveVol = h('div.clip-wave-vol', { 'aria-hidden': 'true' });
      const waveFadeIn = h('div.clip-wave-fade-in', { 'aria-hidden': 'true' });
      const waveFadeOut = h('div.clip-wave-fade-out', { 'aria-hidden': 'true' });
      const waveUi = h('div.clip-wave-ui', { 'aria-hidden': 'true' }, waveVol, waveFadeIn, waveFadeOut);
      const leftTrim = e.node.querySelector('.clip-trim.l');
      e.node.insertBefore(waveUi, leftTrim || null);
      e.waveUi = waveUi;
      e.waveVol = waveVol;
      e.waveFadeIn = waveFadeIn;
      e.waveFadeOut = waveFadeOut;
    }
    const vol = clamp(clip.volume ?? 1, 0, 2);
    const fadeIn = Math.max(0, clip.fadeIn || 0);
    const fadeOut = Math.max(0, clip.fadeOut || 0);
    const sig = `${clip.type}|${waveH}|${w}|${pps}|${vol}|${fadeIn}|${fadeOut}|${clip.duration}`;
    if (e.waveSig === sig) return;
    e.waveSig = sig;
    e.waveUi.dataset.kind = clip.type;
    e.waveUi.style.height = `${waveH}px`;
    e.waveVol.style.top = `${(1 - vol / 2) * 100}%`;
    e.waveVol.dataset.volume = String(vol);
    e.waveVol.title = `Volume ${formatVolumeTip(vol)} (drag to adjust, double-click to reset)`;
    const fiPx = clamp((fadeIn / US) * pps, 0, w);
    const foPx = clamp((fadeOut / US) * pps, 0, w);
    e.waveFadeIn.style.left = `${fiPx}px`;
    e.waveFadeOut.style.right = `${foPx}px`;
    e.waveFadeIn.dataset.hasFade = String(fadeIn > 0);
    e.waveFadeOut.dataset.hasFade = String(fadeOut > 0);
    e.waveFadeIn.title = formatFadeTip('in', fadeIn);
    e.waveFadeOut.title = formatFadeTip('out', fadeOut);
  }

  /** Update cutout progress bars in place without rebuilding any timeline clip DOM. */
  function refreshCutoutBars() {
    for (const [id, e] of clipEls) {
      if (!e.node.isConnected) continue;
      const found = T.findClip(store.project, id);
      if (found?.clip) updateCutoutBar(e, found.clip);
    }
  }

  /** Clip name, plus the angle showing at the playhead on a multi-camera clip. */
  function clipText(clip) {
    const label = T.clipLabel(store.project, clip);
    if (!clip.multicam) return label;
    const inner = Math.min(clip.in + clip.duration - 1, Math.max(clip.in, store.time - clip.start + clip.in));
    return `${label} · ${angleName(clip, angleAt(clip.multicam, inner))}`;
  }

  function refreshAngleLabels() {
    for (const clip of multicams) {
      const e = clipEls.get(clip.id);
      const text = clipText(clip);
      if (!e || e.name.textContent === text) continue;
      e.name.textContent = text;
      const track = T.findClip(store.project, clip.id)?.track;
      if (track) e.node.setAttribute('aria-label', clipAria(clip, track, e));
    }
  }

  /** A multi-camera clip's angle cuts: a mark with the angle number where each run starts. */
  function renderCuts(e, clip, pps) {
    const mc = clip.multicam;
    const sig = mc ? `${pps}|${clip.in}|${clip.duration}|${JSON.stringify(mc.cuts)}` : '';
    if (sig === e.cutSig) return;
    e.cutSig = sig;
    if (!mc) {
      e.cuts.replaceChildren();
      return;
    }
    const runs = [{ t: clip.in, angle: angleAt(mc, clip.in) }, ...visibleCuts(clip)];
    e.cuts.replaceChildren(...runs.map((c, i) => h(`span.mc-mark${i ? '' : '.first'}`, { style: { left: `${((c.t - clip.in) / US) * pps}px` } }, String(c.angle + 1))));
  }

  /** Transition chips on the cuts in view (t0..t1), plus a selected or focused one. */
  function renderTransitions(t0, t1) {
    const rows = getRows();
    const pps = getPps();
    const keep = new Set();
    rows.forEach((row) => {
      if (row.track.kind !== 'video') return;
      const clips = row.track.clips;
      for (let i = 0; i < clips.length - 1; i++) {
        const a = clips[i];
        const b = clips[i + 1];
        const cut = T.clipEnd(a);
        if (Math.abs(b.start - cut) > 2000) continue;
        // Only cuts a transition can go on (not next to compound clips or graphics).
        if (!a.transition && ((a.type !== 'video' && a.type !== 'image') || b.type === 'compound')) continue;
        const id = a.id;
        let chip = trChips.get(id);
        if ((cut < t0 || cut > t1) && store.transition !== id && !(chip && chip === document.activeElement)) continue;
        const has = Boolean(a.transition);
        // Show chips for existing transitions; others appear on hover as "add" targets.
        keep.add(id);
        if (!chip) {
          chip = h('button.tl-transition', { type: 'button' }, icon('transition', 12));
          chip.addEventListener('pointerdown', (e) => chipDown(e, id));
          chip.addEventListener('click', (e) => {
            e.stopPropagation();
            const clip = T.findClip(store.project, id)?.clip;
            if (clip?.transition) store.selectTransition(id);
            else if (actions.applyTransition('mix', { clipId: id })) {
              ctx.assets.show('transitions');
              store.selectTransition(id);
            }
          });
          trChips.set(id, chip);
        }
        const name = has ? TRANSITIONS.find((t) => t.id === a.transition.id)?.label || 'Transition' : null;
        const label = has ? `${name} transition between ${T.clipLabel(store.project, a)} and ${T.clipLabel(store.project, b)}` : `Add transition after ${T.clipLabel(store.project, a)}`;
        const w = has ? Math.max(18, (a.transition.duration / US) * pps) : 18;
        const sig = `${has}|${store.transition === id}|${label}|${name}|${timeToX(cut) - w / 2}|${row.y + row.h / 2 - 9}|${w}`;
        if (chip._sig !== sig) {
          chip._sig = sig;
          chip.className = `tl-transition${has ? ' has' : ''}${store.transition === id ? ' selected' : ''}`;
          chip.setAttribute('aria-label', label);
          chip.setAttribute('data-tip', has ? name : 'Add transition');
          chip.style.left = `${timeToX(cut) - w / 2}px`;
          chip.style.top = `${row.y + row.h / 2 - 9}px`;
          chip.style.width = `${w}px`;
        }
        if (chip.parentNode !== content) content.append(chip);
      }
    });
    for (const [id, chip] of trChips) {
      if (!keep.has(id)) {
        chip.remove();
        trChips.delete(id);
      }
    }
  }

  /**
   * The focused clip's node was rebuilt or its clip is gone (deleted, cut,
   * nested, undone): focus it again, or the clip now in its place on its
   * track, so keyboard users stay in the timeline instead of on the page.
   */
  function keepFocus(id, at) {
    let target = T.findClip(store.project, id) ? id : null;
    if (!target && at) {
      const track = T.findTrack(store.project, at.track) || T.mainTrack(store.project);
      const clips = track?.clips || [];
      target = (clips.find((c) => T.clipEnd(c) > at.start) || clips.at(-1))?.id || null;
    }
    if (!target) {
      tracksEl.focus({ preventScroll: true });
      return;
    }
    setActiveId(target);
    if (!clipEls.get(target)?.node.isConnected) render();
    const node = clipEls.get(target)?.node;
    if (!node?.isConnected) return;
    node.tabIndex = 0;
    node.focus({ preventScroll: true });
  }

  function renderClips(t0, t1, force) {
    const rows = getRows();
    const pps = getPps();
    const drag = getDrag();
    const activeId = getActiveId();
    const keep = new Set();
    const live = new Set();
    multicams = [];
    const fps = store.fps;
    // Track rows (lanes).
    let lanes = tracksEl.querySelectorAll(':scope > .tl-lane');
    if (lanes.length !== rows.length || force || [...lanes].some((l, i) => l.dataset.track !== rows[i].track.id)) {
      tracksEl.replaceChildren(...rows.map(({ track, y, h: hgt }) => h(`div.tl-lane.kind-${track.kind}${track.main ? '.main' : ''}`, { role: 'listbox', 'aria-multiselectable': 'true', 'aria-orientation': 'horizontal', 'data-track': track.id, style: { top: `${y}px`, height: `${hgt}px` } })));
      lanes = tracksEl.querySelectorAll(':scope > .tl-lane');
      clipEls.forEach((v) => v.node.remove());
    }
    const names = trackNames(rows);
    rows.forEach((row, i) => {
      const lane = lanes[i];
      lane.style.top = `${row.y}px`;
      lane.style.height = `${row.h}px`;
      // The same name as its header, a renamed track's own included.
      const name = names[i];
      if (lane.getAttribute('aria-label') !== name) lane.setAttribute('aria-label', name);
      lane.classList.toggle('locked', row.track.locked);
      lane.classList.toggle('hidden-track', row.track.hidden);
      for (const clip of row.track.clips) {
        live.add(clip.id);
        const visible = T.clipEnd(clip) >= t0 && clip.start <= t1;
        // Off-screen clips are only kept while dragged (they move into view with the drag).
        if (!visible && !drag?.ids?.has(clip.id) && clip.id !== activeId) continue;
        keep.add(clip.id);
        const e = clipEl(clip);
        e.at = { track: row.track.id, start: clip.start };
        if (e.node.parentNode !== lane) lane.append(e.node);
        const x = timeToX(clip.start);
        const w = Math.max(2, (clip.duration / US) * pps);
        // Clips being dragged or trimmed keep their preview position.
        const held = drag?.cls && drag.ids.has(clip.id);
        if (!held) {
          e.node.style.transform = `translateX(${x}px)`;
          e.node.style.width = `${w}px`;
        }
        e.node.className = `tl-clip type-${clip.type}${store.selection.has(clip.id) ? ' selected' : ''}${row.track.locked ? ' locked' : ''}${w < 40 ? ' narrow' : ''}${clip.caption ? ' caption' : ''}${clip.disabled ? ' disabled' : ''}${clip.group ? ' grouped' : ''}${clip.label ? ' labeled' : ''}${held ? ` ${drag.cls}` : ''}`;
        if (clip.label) e.node.style.setProperty('--clip-tag', LABEL_COLORS[clip.label]);
        else e.node.style.removeProperty('--clip-tag');
        e.node.setAttribute('aria-selected', String(store.selection.has(clip.id)));
        e.node.tabIndex = clip.id === activeId ? 0 : -1;
        const label = clipText(clip);
        if (clip.multicam) multicams.push(clip);
        const sig = `${label}|${clip.duration}|${clip.speed}|${Boolean(clip.freeze)}|${clip.muted}|${row.track.locked}|${clip.start}|${clip.disabled}|${clip.group}|${clip.label}|${hasCurve(clip)}|${Boolean(clip.filter)}|${clip.effects?.length || 0}`;
        if (e.sig !== sig) {
          e.sig = sig;
          e.name.textContent = label;
          e.dur.textContent = clip.type === 'video' || clip.type === 'audio' || clip.type === 'image' ? timecode(clip.duration, fps) : '';
          const badges = [];
          if (hasCurve(clip)) badges.push(h('span.badge.curve-badge', { title: 'Speed curve' }, icon('speedCurve', 10)));
          else if (clip.speed && clip.speed !== 1) badges.push(h('span.badge', `${+clip.speed.toFixed(2)}x`));
          if (clip.freeze) badges.push(h('span.badge', icon('freeze', 10)));
          if (clip.muted) badges.push(h('span.badge', icon('mute', 10)));
          if (clip.filter) badges.push(h('span.badge', icon('filters', 10)));
          if (clip.effects?.length) badges.push(h('span.badge', { title: `${clip.effects.length} clip ${clip.effects.length === 1 ? 'effect' : 'effects'}` }, icon('effects', 10), clip.effects.length > 1 ? String(clip.effects.length) : null));
          if (clip.group) badges.push(h('span.badge', { title: 'Grouped' }, icon('group', 10)));
          if (clip.disabled) badges.push(h('span.badge', { title: 'Disabled' }, icon('powerOff', 10)));
          e.badges.replaceChildren(...badges);
          e.node.setAttribute('aria-label', clipAria(clip, row.track, e));
        }
        if (clip.multicam || e.cutSig) renderCuts(e, clip, pps);
        updateCutoutBar(e, clip);
        updateWaveUi(e, clip, row.track, row.h, w, pps, drag);
        // Keyframe diamonds for the selected clip.
        if (store.selection.has(clip.id) && clip.keyframes && Object.keys(clip.keyframes).length) {
          const times = keyTimes(clip.keyframes);
          const local = store.time - clip.start;
          const near = Math.round(US / store.fps / 2);
          let structSig = `${pps}|${clip.start}|${fps}`;
          const eases = times.map((t) => {
            const ease = T.keyEaseAt(clip, t) || '';
            structSig += `|${t}:${ease}`;
            return ease;
          });
          if (e.kfSig !== structSig) {
            e.kfSig = structSig;
            e.kf.replaceChildren(...times.map((t, i) => {
              const ease = eases[i];
              return h(`span.kf-dot${Math.abs(t - local) <= near ? '.current' : ''}`, {
                'data-t': String(t),
                'data-ease': ease || 'linear',
                title: `Keyframe at ${timecode(clip.start + t, fps)} (${ease ? easeLabel(ease) : 'Mixed easing'})`,
                style: { left: `${(t / US) * pps}px` },
              });
            }));
          } else {
            const dots = e.kf.children;
            for (let i = 0; i < times.length; i++) {
              const dot = dots[i];
              if (dot) dot.classList.toggle('current', Math.abs(times[i] - local) <= near);
            }
          }
        } else if (e.kf.childNodes.length || e.kfSig) {
          e.kfSig = '';
          e.kf.replaceChildren();
        }
      }
    });
    for (const [id, e] of clipEls) {
      if (!keep.has(id)) {
        e.node.remove();
        if (!live.has(id)) clipEls.delete(id);
      }
    }
    return live.size;
  }

  return {
    renderClips,
    renderTransitions,
    refreshAngleLabels,
    refreshCutoutBars,
    keepFocus,
    hasMulticams: () => multicams.length > 0,
  };
}
