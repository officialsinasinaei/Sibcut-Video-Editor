/**
 * Export progress, completion, and failure views plus job orchestration for
 * the Export dialog.
 */
import { h, announce } from '../lib/dom.js';
import { icon } from '../lib/icons.js';
import { clock } from '../lib/time.js';
import { describeError, formatBytes } from '../engine/exporter.js';
import { exportHybrid, routeExportBackend } from '../engine/hybrid-exporter.js';
import { exportWithFfmpeg } from '../engine/ffmpeg-exporter.js';
import { captionCues, toSrt } from '../media/transcribe.js';
import { showItemInFolder, openPath } from '../desktop/bridge.js';
import { secondsLabel, formatBackendBadge, formatSpeed, exportGif } from './export-helpers.js';

export function createProgressView(projW, projH) {
  const progressCanvas = h('canvas.export-still-canvas', { 'aria-hidden': 'true' });
  const pct = h('div.export-pct', '0%');
  const bar = h('div.export-bar-fill');
  const barEl = h('div.export-bar', { role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': '0', 'aria-label': 'Export progress' }, bar);
  const phaseEl = h('h3.export-phase');
  const backendBadge = h('span.export-badge');
  const fallbackNote = h('p.export-hint.export-fallback-note', { role: 'status', 'aria-live': 'polite', hidden: true });
  const stat = (label) => {
    const dd = h('dd', '--');
    return { dd, el: [h('dt', label), dd] };
  };
  const stFrames = stat('Frames');
  const stElapsed = stat('Elapsed');
  const stRemain = stat('ETA');
  const stSpeed = stat('Speed');
  const el = h('div.export-layout.export-running',
    h('div.export-aside', h('div.export-still.ready', { style: { aspectRatio: `${projW} / ${projH}` } }, progressCanvas)),
    h('div.export-progress',
      h('div.export-progress-head', phaseEl, backendBadge),
      pct,
      barEl,
      fallbackNote,
      h('dl.export-stats', stFrames.el, stElapsed.el, stRemain.el, stSpeed.el)));
  return { el, progressCanvas, pct, bar, barEl, phaseEl, backendBadge, fallbackNote, stFrames, stElapsed, stRemain, stSpeed };
}

export function renderDoneView({ projW, projH, progressCanvas, results, stopped, download }) {
  const rows = results.map((r) => {
    const status = h('p.export-file-status', { role: 'status' }, r.filePath ? `Saved to ${r.filePath}` : '');
    // Several files each have these buttons: their spoken names say which file.
    const actions = [];
    if (r.filePath) {
      const showBtn = h('button.btn', { type: 'button', 'aria-label': `Show ${r.fileName} in Explorer` }, icon('folderOpen', 16), 'Show in Explorer');
      showBtn.addEventListener('click', async () => {
        const res = await showItemInFolder(r.filePath);
        if (!res.ok) status.textContent = res.error || 'Could not reveal file in Explorer.';
      });
      const openBtn = h('button.btn', { type: 'button', 'aria-label': `Open ${r.fileName}` }, icon('monitorPlay', 16), 'Open file');
      openBtn.addEventListener('click', async () => {
        const res = await openPath(r.filePath);
        if (!res.ok) status.textContent = res.error || 'Could not open file.';
      });
      actions.push(showBtn, openBtn);
    } else {
      const dl = h('button.btn', { type: 'button', 'aria-label': `Download ${r.fileName}` }, icon('download', 16), 'Download');
      dl.addEventListener('click', () => download(r));
      actions.push(dl);
    }
    const byteSize = r.size ?? r.blob?.size ?? 0;
    const meta = r.kind === 'video' || r.kind === 'gif'
      ? `${r.width} x ${r.height}, ${clock(r.duration)}, ${formatBytes(byteSize)}`
      : r.kind === 'captions' ? formatBytes(byteSize) : `${clock(r.duration)}, ${formatBytes(byteSize)}`;
    const fallbackHint = r.fallbackReason ? h('p.export-hint.export-fallback-note', { role: 'status' }, r.fallbackReason) : null;
    return h('li.export-file', h('span.export-file-icon', icon({ video: 'fileVideo', audio: 'fileAudio', gif: 'fileImage', captions: 'subtitles' }[r.kind] || 'fileVideo', 20)),
      h('div.export-file-text', h('span.export-file-name', r.fileName), h('span.export-file-meta', meta), status, fallbackHint),
      h('div.export-file-actions', actions));
  });
  const took = results.reduce((a, r) => a + (r.elapsed || 0), 0);
  const mainRes = results.find((r) => r.kind === 'video') || results[0];
  const doneBadge = mainRes?.backend ? h('span.export-badge', formatBackendBadge(mainRes.backend, mainRes.encoder)) : null;
  const speedSummary = mainRes
    ? formatSpeed({ fps: mainRes.fps, targetFps: mainRes.targetFps, fraction: 1, durationUs: mainRes.duration, elapsed: mainRes.elapsed })
    : '--';
  const doneMeta = speedSummary !== '--' ? `Finished in ${secondsLabel(took)} · ${speedSummary}.` : `Finished in ${secondsLabel(took)}.`;
  return h('div.export-layout.export-done',
    h('div.export-aside', h('div.export-still.ready', { style: { aspectRatio: `${projW} / ${projH}` } }, progressCanvas)),
    h('div.export-progress',
      h('div.export-done-head', h('span.export-done-icon', icon('check', 18)), h('h3.export-phase', stopped ? (results.length > 1 ? 'These files are ready' : 'This file is ready') : 'Your export is ready'), doneBadge),
      stopped ? h('p.export-hint', { role: stopped.canceled ? 'status' : 'alert' }, stopped.message) : null,
      h('p.export-hint', doneMeta),
      h('ul.export-files', rows)));
}

export async function runExportJobs({
  ctx, project, library, settings: s, duration, jobs, nativePaths, useNativeFfmpeg,
  caps, wcCaps, pv, controller, results, onFinish, onCancel, onFail, dlgEl,
}) {
  const { progressCanvas, pct, bar, barEl, phaseEl, backendBadge, fallbackNote, stFrames, stElapsed, stRemain, stSpeed } = pv;
  let lastAnnounced = 0;
  let highWaterOverall = 0;
  let jobName = '';
  try {
    for (let j = 0; j < jobs.length; j++) {
      const kind = jobs[j];
      const jobLabel = { video: 'Video', audio: 'Audio', gif: 'GIF', captions: 'Captions' }[kind];
      jobName = { video: 'video', audio: 'audio file', gif: 'GIF', captions: 'captions file' }[kind];
      phaseEl.textContent = jobs.length > 1 ? `${jobLabel} (${j + 1} of ${jobs.length})` : { video: 'Rendering video', audio: 'Mixing audio', gif: 'Rendering GIF', captions: 'Writing captions' }[kind];
      stFrames.dd.textContent = '--';
      stSpeed.dd.textContent = '--';
      let fallbackReason = '';
      if (fallbackNote) {
        fallbackNote.textContent = '';
        fallbackNote.hidden = true;
      }
      let activeBackend = kind === 'gif'
        ? (nativePaths.gif ? 'gif' : 'gif_browser')
        : kind === 'captions'
          ? 'captions'
          : routeExportBackend(s, {
            webcodecs: Boolean(wcCaps?.video?.length),
            ffmpeg: useNativeFfmpeg ? { available: true, hardware: caps?.hardware || [] } : { available: false, hardware: [] },
          });
      backendBadge.textContent = formatBackendBadge(activeBackend);
      backendBadge.title = '';

      if (kind === 'captions') {
        const blob = new Blob([toSrt(captionCues(project))], { type: 'application/x-subrip' });
        results.push({ kind, blob, fileName: `${s.name}.srt`, duration, elapsed: 0, backend: activeBackend });
        continue;
      }

      const targetFps = kind === 'gif' ? s.gifFps : s.fps;
      const pausePlayer = () => {
        if (ctx.player?.playing && typeof ctx.player.pause === 'function') {
          ctx.player.pause();
        }
      };
      const run = kind === 'gif'
        ? (o) => {
          pausePlayer();
          return nativePaths.gif
            ? exportWithFfmpeg(project, library, s, { kind: 'gif', outputPath: nativePaths.gif, ...o })
            : exportGif(project, library, s, o);
        }
        : (o) => exportHybrid(project, library, s, {
          kind,
          outputPath: nativePaths[kind],
          player: ctx.player,
          onFallback: ({ from, to, reason }) => {
            activeBackend = to;
            backendBadge.textContent = formatBackendBadge(to);
            backendBadge.title = reason || '';
            const fromLabel = formatBackendBadge(from);
            const toLabel = formatBackendBadge(to);
            const msg = reason
              ? `Switched from ${fromLabel} to ${toLabel}: ${reason}`
              : `Switched from ${fromLabel} to ${toLabel}.`;
            fallbackReason = msg;
            if (fallbackNote) {
              fallbackNote.textContent = msg;
              fallbackNote.hidden = false;
            }
            announce(msg);
          },
          ...o,
        });
      const r = await run({
        signal: controller.signal,
        onProgress: (p) => {
          if (p.preview) {
            progressCanvas.width = p.preview.width;
            progressCanvas.height = p.preview.height;
            progressCanvas.getContext('2d').drawImage(p.preview, 0, 0);
            p.preview.close();
          }
          const rawFraction = Math.max(0, Math.min(1, Number(p.fraction) || 0));
          const overall = Math.max(highWaterOverall, Math.min(1, (j + rawFraction) / jobs.length));
          highWaterOverall = overall;
          const n = Math.min(100, Math.floor(overall * 100));
          pct.textContent = p.phase === 'finalizing' && j === jobs.length - 1 ? 'Finishing...' : `${n}%`;
          bar.style.width = `${overall * 100}%`;
          barEl.setAttribute('aria-valuenow', String(n));
          if (p.phase === 'audio') {
            stFrames.dd.textContent = kind === 'video' ? 'Mixing audio' : 'Audio';
          } else if (kind === 'video' || kind === 'gif') {
            stFrames.dd.textContent = `${p.done} / ${p.total}`;
          } else {
            stFrames.dd.textContent = 'Audio';
          }
          if (!(kind === 'video' && p.phase === 'audio')) {
            const speedText = formatSpeed({
              fps: p.fps,
              targetFps: kind === 'video' || kind === 'gif' ? targetFps : 0,
              fraction: p.fraction,
              durationUs: duration,
              elapsed: p.elapsed,
            });
            if (speedText !== '--') stSpeed.dd.textContent = speedText;
          }
          stElapsed.dd.textContent = secondsLabel(p.elapsed);
          stRemain.dd.textContent = p.phase === 'finalizing'
            ? '00:00'
            : (p.done > 0 ? secondsLabel(p.remaining) : '--:--');
          if (n >= lastAnnounced + 25) {
            lastAnnounced = n - (n % 25);
            announce(`Export ${lastAnnounced}% done`);
          }
        },
      });
      // Finishing a file doesn't stop for Cancel or a closed dialog: drop what it made.
      if (controller.signal.aborted) {
        if (r?.discard) await r.discard().catch(() => {});
        else r?.release?.();
        throw new DOMException('Export canceled', 'AbortError');
      }
      if (r?.backend || r?.encoder) {
        backendBadge.textContent = formatBackendBadge(r.backend || activeBackend, r.encoder);
      }
      results.push({ ...r, backend: r.backend || activeBackend, targetFps, ...(fallbackReason ? { fallbackReason } : {}) });
    }
    onFinish();
  } catch (err) {
    const canceled = err?.name === 'AbortError';
    if (canceled && !dlgEl.isConnected) return;
    if (!canceled) console.error(err);
    // Files finished before the one that stopped are still offered.
    if (results.length) {
      onFinish({ canceled, message: canceled ? `The ${jobName} was canceled.` : `The ${jobName} could not be exported. ${describeError(err, s)}` });
      return;
    }
    if (canceled) {
      announce('Export canceled');
      onCancel();
      return;
    }
    onFail(err);
  }
}
