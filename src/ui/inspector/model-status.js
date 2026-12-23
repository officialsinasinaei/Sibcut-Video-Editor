/**
 * Status line under a people tool: what its on-device model is doing
 * ("Finding faces...") or why it could not load, with Try again after a
 * failure (a dropped connection would otherwise disable the tool until
 * the page is reloaded).
 */
import { h } from '../../lib/dom.js';
import { icon } from '../../lib/icons.js';
import { ready, segmenterState, segmenterError } from '../../media/segmenter.js';
import { faceModelReady, faceModelState, faceModelError } from '../../media/face-landmarks.js';
import { hairModelReady, hairModelState, hairModelError } from '../../media/hair-segmenter.js';
import { poseModelReady, poseModelState, poseModelError } from '../../media/pose-landmarks.js';

const MODELS = {
  segmenter: [segmenterState, segmenterError, ready],
  face: [faceModelState, faceModelError, faceModelReady],
  hair: [hairModelState, hairModelError, hairModelReady],
  pose: [poseModelState, poseModelError, poseModelReady],
};

/** Whether desktop BiSeNet semantic face parsing is available. */
export function hasDesktopFaceParse() {
  return Boolean(typeof window !== 'undefined' && window.sibcutDesktop?.isDesktop && window.sibcutDesktop?.faceParse);
}

/** Rewrite generic cutout error copy when displayed inside Skin Retouch. */
export function retouchModelMessage(modelKey, rawMessage) {
  const msg = String(rawMessage || '');
  if (!msg) return '';
  if (modelKey === 'segmenter') {
    return msg
      .replace(/^Cutout requires\b/i, 'Skin retouch requires')
      .replace(/^Cutout could not start\b/i, 'Skin retouch could not start');
  }
  return msg;
}

/** Load again failed people models (scoped to `keys` when provided, else all failed models). */
export function retryPeopleModels(keys = null) {
  const list = Array.isArray(keys) && keys.length ? keys.filter((k) => k in MODELS) : Object.keys(MODELS);
  for (const key of list) {
    const [state, , load] = MODELS[key];
    if (state() === 'failed') load({ retry: true });
  }
}

/**
 * { el, text, set(messageOrEntries) }:
 * Accepts either a plain status string (legacy) or an array of
 * `{ model, state, error, loading }` entries so multiple models can report
 * loading and error states simultaneously without masking each other.
 */
export function modelStatusLine({ models = null, rewrite = null } = {}) {
  const spinner = h('span.model-status-spinner', { 'aria-hidden': 'true', hidden: true });
  const text = h('p.asset-hint.cutout-status', { role: 'status' });
  const again = h('button.btn.small', { type: 'button', hidden: true }, icon('reset', 14), 'Try again');
  let failedKeys = [];
  again.addEventListener('click', () => retryPeopleModels(failedKeys.length ? failedKeys : models));
  const el = h('div.model-status', h('div.model-status-row', spinner, text), again);

  const fmt = (key, msg) => (rewrite ? rewrite(key, msg) : msg);

  return {
    el,
    text,
    set(input) {
      if (Array.isArray(input)) {
        const errors = [];
        const loading = [];
        failedKeys = [];
        for (const item of input) {
          if (!item) continue;
          if (item.state === 'failed') {
            failedKeys.push(item.model);
            const msg = fmt(item.model, item.error || 'Model could not load.');
            if (msg && !errors.includes(msg)) errors.push(msg);
          } else if (item.state === 'loading' && item.loading) {
            if (!loading.includes(item.loading)) loading.push(item.loading);
          }
        }
        const parts = [...errors, ...loading];
        const msg = parts.join(' ');
        text.textContent = msg;
        text.hidden = !msg;
        spinner.hidden = loading.length === 0;
        again.hidden = failedKeys.length === 0;
        el.classList.toggle('is-error', errors.length > 0);
        el.hidden = !msg;
        return;
      }
      const message = String(input || '');
      failedKeys = Object.entries(MODELS)
        .filter(([k, [state, error]]) => (!models || models.includes(k)) && state() === 'failed' && (error() === message || fmt(k, error()) === message))
        .map(([k]) => k);
      text.textContent = message;
      text.hidden = !message;
      spinner.hidden = true;
      again.hidden = !message || failedKeys.length === 0;
      el.classList.toggle('is-error', failedKeys.length > 0);
      el.hidden = !message;
    },
  };
}
