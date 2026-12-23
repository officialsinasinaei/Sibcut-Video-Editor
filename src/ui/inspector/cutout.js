/**
 * Video > Cutout: automatic background removal. clip.cutout = { feather,
 * shrink, smooth } (model/cutout.js); the person matte is worked out on
 * this device, frame by frame, while the clip is drawn. Turning it off
 * removes the object; the panel remembers the last settings this session.
 */
import { h, announce } from '../../lib/dom.js';
import { icon } from '../../lib/icons.js';
import { openCutoutRefine } from '../cutout-refine.js';
import { slider, toggle, propSection, keepFocus } from './common.js';
import { CUTOUT_DEFAULT } from '../../model/cutout.js';
import { canvasSection } from './video-extras.js';
import { ready, segmenterState, segmenterError, onSegmenterChange } from '../../media/segmenter.js';
import { getCutoutClipProgress, onCutoutProgress } from '../../engine/cutout.js';
import { modelStatusLine } from './model-status.js';

const MAX_REMEMBERED = 100;
const remembered = new Map();
function remember(id, value) {
  remembered.delete(id);
  remembered.set(id, value);
  if (remembered.size > MAX_REMEMBERED) remembered.delete(remembered.keys().next().value);
}

export function cutoutTab(view) {
  const cur = (c) => c.cutout || remembered.get(c.id) || CUTOUT_DEFAULT;
  const setCutout = (label, key, fn, final) => {
    const wasOff = !view.clip?.cutout;
    const ok = view.edit(label, (c) => {
      if (!c.cutout) c.cutout = { ...cur(c) };
      fn(c.cutout);
      remember(c.id, { ...c.cutout });
    }, { key: `cutout-${key}`, final });
    if (wasOff && ok !== false && view.clip?.cutout) ready();
    return ok;
  };

  const enable = toggle(view, {
    label: 'Remove background',
    hint: 'Keeps the people in the shot and hides everything around them. Runs on this device.',
    get: (c) => Boolean(c.cutout),
    set: (on) => {
      view.edit(on ? 'Remove background' : 'Keep background', (c) => {
        if (on) c.cutout = { ...cur(c) };
        else {
          if (c.cutout) remember(c.id, { ...c.cutout });
          delete c.cutout;
        }
      });
      if (on) ready();
      announce(on ? 'Background removal on' : 'Background removal off');
    },
  });

  const feather = slider(view, {
    label: 'Edge softness',
    min: 0,
    max: 100,
    resetTo: CUTOUT_DEFAULT.feather,
    get: (c) => Math.round(cur(c).feather),
    set: (v, final) => setCutout('Cutout edge softness', 'feather', (k) => (k.feather = v), final),
  });
  const shrink = slider(view, {
    label: 'Edge position',
    min: -50,
    max: 50,
    resetTo: CUTOUT_DEFAULT.shrink,
    get: (c) => Math.round(cur(c).shrink),
    set: (v, final) => setCutout('Cutout edge position', 'shrink', (k) => (k.shrink = v), final),
  });
  const smooth = slider(view, {
    label: 'Steadiness',
    min: 0,
    max: 100,
    resetTo: CUTOUT_DEFAULT.smooth,
    get: (c) => Math.round(cur(c).smooth),
    set: (v, final) => setCutout('Cutout steadiness', 'smooth', (k) => (k.smooth = v), final),
  });
  const refine = h('button.btn.small', { type: 'button' }, icon('brush', 14), 'Refine with brush...');
  refine.addEventListener('click', () => {
    if (!view.clip?.cutout) setCutout('Remove background', 'enable', () => {}, true);
    openCutoutRefine(view.ctx, view.id);
  });
  const fixes = h('span.asset-hint.cutout-fixes');
  const clearFixes = h('button.btn.small.ghost', { type: 'button' }, 'Clear fixes');
  // The button hides once there are no fixes; focus goes to the brush.
  clearFixes.addEventListener('click', () => keepFocus(() => {
    setCutout('Clear cutout fixes', 'strokes', (k) => delete k.strokes, true);
    announce('Cutout fixes cleared');
  }, () => refine));
  const refineRow = h('div.cutout-refine', refine, fixes, clearFixes);
  const bakeStatusDot = h('span.cutout-bake-dot', { 'aria-hidden': 'true' });
  const bakeCheckIcon = icon('check', 13);
  bakeCheckIcon.classList.add('cutout-bake-check');
  bakeCheckIcon.setAttribute('aria-hidden', 'true');
  const bakeTitle = h('span.cutout-bake-title');
  const bakeHeading = h('span.cutout-bake-heading', bakeStatusDot, bakeCheckIcon, bakeTitle);
  const bakePct = h('span.cutout-bake-pct');
  const bakeHead = h('div.cutout-bake-head', bakeHeading, bakePct);

  const bakeFill = h('div.cutout-bake-fill');
  const bakeTrack = h('div.cutout-bake-track', {
    role: 'progressbar',
    'aria-label': 'Cutout cache progress',
    'aria-valuemin': '0',
    'aria-valuemax': '100',
    'aria-valuenow': '0',
  }, bakeFill);

  const bakeCounts = h('span.cutout-bake-counts');
  const bakeSpeed = h('span.cutout-bake-speed');
  const bakeMeta = h('div.cutout-bake-meta', bakeCounts, bakeSpeed);

  const bakeBtn = h('button.btn.small.cutout-bake-btn', { type: 'button' }, 'Cancel');
  const bakeActions = h('div.cutout-bake-actions', bakeBtn);
  const bakeCard = h('div.cutout-bake-card', { hidden: true, 'data-state': 'baking' }, bakeHead, bakeTrack, bakeMeta, bakeActions);

  // Smooth per-clip speed/ETA estimator used when backend doesn't supply fpsActual/etaSec.
  let rateState = { key: '', done: 0, total: 0, atMs: 0, emaFps: 0 };
  const formatEta = (sec) => {
    if (!Number.isFinite(sec) || sec <= 0) return '';
    if (sec < 1) return '< 1s left';
    if (sec < 60) return `~${Math.ceil(sec)}s left`;
    const m = Math.floor(sec / 60);
    const s = Math.round(sec % 60);
    return s > 0 ? `~${m}m ${s}s left` : `~${m}m left`;
  };
  const estimateSpeedEta = (key, prog, active) => {
    const providedFps = Number.isFinite(prog.fpsActual) && prog.fpsActual > 0 ? prog.fpsActual : 0;
    const providedEta = Number.isFinite(prog.etaSec) && prog.etaSec >= 0 ? prog.etaSec : null;
    if (providedFps || providedEta !== null) {
      return { fpsActual: providedFps, etaSec: providedEta };
    }
    if (!active || !prog.total || prog.done >= prog.total) {
      rateState = { key: '', done: 0, total: 0, atMs: 0, emaFps: 0 };
      return { fpsActual: 0, etaSec: null };
    }
    const now = typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
    if (rateState.key !== key || rateState.total !== prog.total || prog.done < rateState.done) {
      rateState = { key, done: prog.done, total: prog.total, atMs: now, emaFps: 0 };
      return { fpsActual: 0, etaSec: null };
    }
    const dtMs = now - rateState.atMs;
    const df = prog.done - rateState.done;
    if (df > 0 && dtMs >= 80) {
      const instFps = df / (dtMs / 1000);
      if (Number.isFinite(instFps) && instFps > 0 && instFps < 1000) {
        rateState.emaFps = rateState.emaFps > 0 ? (rateState.emaFps * 0.75 + instFps * 0.25) : instFps;
      }
      rateState.done = prog.done;
      rateState.atMs = now;
    }
    if (rateState.emaFps <= 0) return { fpsActual: 0, etaSec: null };
    const remaining = Math.max(0, prog.total - prog.done);
    return { fpsActual: rateState.emaFps, etaSec: remaining / rateState.emaFps };
  };

  bakeBtn.addEventListener('click', () => {
    const c = view.clip;
    const asset = c?.assetId ? view.ctx?.store?.project?.assets?.[c.assetId] : null;
    const scheduler = view.ctx?.player?.scheduler;
    if (!c || !asset || !scheduler) return;
    const prog = getCutoutClipProgress(c, asset, view.ctx?.store?.fps || 30);
    if (prog.bakeState === 'canceled' || prog.bakeState === 'paused' || prog.bakeState === 'idle') {
      scheduler.resumeClipBake?.(asset);
      announce('Resuming cutout cache');
    } else {
      scheduler.cancelClipBake?.(asset);
      announce('Cutout cache canceled');
    }
    render();
  });
  const status = modelStatusLine();
  const tip = h('p.asset-hint', 'Works best with people in clear view. Raise Edge position to trim halos; lower it to keep loose hair. Turn on Canvas below to put a color, a gradient or a blurred copy of the shot behind them.');
  const params = h('div.chroma-params', feather.el, shrink.el, smooth.el, refineRow, tip);

  const render = () => {
    const c = view.clip;
    if (!c) return;
    const on = Boolean(c.cutout);
    params.classList.toggle('is-off', !on);
    refine.disabled = Boolean(view.found?.track.locked);
    const n = c.cutout?.strokes?.length || 0;
    fixes.textContent = n ? `${n} fix${n === 1 ? '' : 'es'}` : '';
    clearFixes.hidden = !n;
    const s = segmenterState();
    status.set(!on ? '' : s === 'loading' ? 'Getting background removal ready...' : s === 'failed' ? segmenterError() : '');
    const asset = c.assetId ? view.ctx?.store?.project?.assets?.[c.assetId] : null;
    const prog = on && asset ? getCutoutClipProgress(c, asset, view.ctx?.store?.fps || 30) : null;
    const isReady = prog?.status === 'ready';
    const showBake = Boolean(
      on
      && asset
      && c.type === 'video'
      && prog
      && (isReady || prog.status === 'analyzing' || prog.bakeState === 'baking' || prog.bakeState === 'paused' || prog.bakeState === 'canceled'),
    );
    bakeCard.hidden = !showBake;
    if (showBake && prog) {
      const pct = isReady ? 100 : Math.max(0, Math.min(100, Math.round((prog.fraction || 0) * 100)));
      const stopped = !isReady && (prog.bakeState === 'canceled' || prog.bakeState === 'paused');
      const idle = !isReady && prog.bakeState === 'idle';
      const active = !isReady && !stopped && !idle;
      const cardState = isReady ? 'ready' : stopped ? prog.bakeState : idle ? 'idle' : 'baking';

      bakeCard.dataset.state = cardState;
      bakeFill.style.width = `${pct}%`;
      bakeTrack.setAttribute('aria-valuenow', String(pct));
      const countText = prog.total > 0 ? `${prog.done} / ${prog.total} frames` : '';
      bakeTrack.setAttribute('aria-valuetext', countText ? `${pct}% (${countText})` : `${pct}%`);

      if (isReady) {
        bakeTitle.textContent = 'Cached';
        bakePct.textContent = 'Ready';
      } else if (prog.bakeState === 'canceled') {
        bakeTitle.textContent = 'Canceled';
        bakePct.textContent = `${pct}%`;
      } else if (prog.bakeState === 'paused') {
        bakeTitle.textContent = 'Paused';
        bakePct.textContent = `${pct}%`;
      } else if (idle) {
        bakeTitle.textContent = 'Partially cached';
        bakePct.textContent = `${pct}%`;
      } else {
        bakeTitle.textContent = 'Caching cutout…';
        bakePct.textContent = `${pct}%`;
      }

      bakeCounts.textContent = countText;
      const targetFpsLabel = `${Number.isInteger(prog.fps) ? prog.fps : Number((prog.fps || 30).toFixed(2))} fps`;
      const est = estimateSpeedEta(`${c.id}:${asset.id || ''}`, prog, active);
      if (active && est.fpsActual > 0) {
        const speedText = `${est.fpsActual >= 10 ? est.fpsActual.toFixed(0) : est.fpsActual.toFixed(1)} fps`;
        const etaText = est.etaSec !== null ? formatEta(est.etaSec) : '';
        bakeSpeed.textContent = etaText ? `${speedText} · ${etaText}` : speedText;
      } else {
        bakeSpeed.textContent = targetFpsLabel;
      }

      bakeActions.hidden = isReady;
      if (!isReady) {
        const canResume = stopped || idle;
        bakeBtn.textContent = canResume ? 'Resume' : 'Cancel';
        bakeBtn.classList.toggle('primary', canResume);
        bakeBtn.setAttribute('aria-label', canResume ? 'Resume cutout caching' : 'Cancel cutout caching');
      }
    }
  };
  render();
  view.bind(render);
  const section = h('div', propSection('Background removal', [enable.el, status.el, bakeCard, params], {
    onReset: () => view.edit('Reset background removal', (c) => {
      if (c.cutout) c.cutout = { ...CUTOUT_DEFAULT };
      remembered.delete(c.id);
    }),
  }), canvasSection(view));
  // Model & bake progress; listeners drop themselves once this panel is gone.
  const off = onSegmenterChange(() => {
    if (!section.isConnected) off();
    else render();
  });
  const offProg = onCutoutProgress(() => {
    if (!section.isConnected) offProg();
    else render();
  });
  return section;
}
