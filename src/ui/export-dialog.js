/**
 * Export dialog: a still of the current frame beside the settings (file
 * name, destination, video file and audio file sections, size estimate), then a progress
 * view with a live thumbnail, then a result view. Settings are remembered per device.
 */
import '../styles/export.css';
import { h, announce } from '../lib/dom.js';
import { icon } from '../lib/icons.js';
import { US, clock } from '../lib/time.js';
import { projectDuration } from '../model/timeline.js';
import { audibleClips } from '../engine/scene.js';
import {
  RESOLUTIONS, FRAME_RATES, BITRATE_LEVELS, QUALITY_MODES, SPEED_PRESETS, BIT_DEPTHS, ENCODER_BACKENDS, EXPORT_PRESETS,
  VIDEO_CODECS, CONTAINERS, AUDIO_FORMATS, DEFAULT_SETTINGS,
  outputSize, videoBitrate, estimateSize, reconcile, supportedQualityModes, audioCodecFor, detectCapabilities, renderStill,
  describeError, formatBytes, safeFileName, WAV_MAX_US, WAV_TOO_LONG,
} from '../engine/exporter.js';
import { isNativeFfmpegAvailable, detectFfmpegCapabilities } from '../engine/ffmpeg-exporter.js';
import { getFfmpegExportBridge } from '../desktop/bridge.js';
import { sliceProject, exportSpan } from '../model/slice.js';
import { captionCues } from '../media/transcribe.js';
import { openDialog } from './dialog.js';
import { prefs } from './prefs.js';
import {
  nextExportId, pickedFps, GIF_WIDTHS, GIF_FPS, EXTRA_DEFAULTS,
  rememberExportSettings, selectField, checkSection,
} from './export-helpers.js';
import { createProgressView, renderDoneView, runExportJobs } from './export-runner-ui.js';

export function openExportDialog(ctx) {
  const { store, library } = ctx;
  const full = store.project;
  const projW = full.settings.width;
  const projH = full.settings.height;
  const selection = store.selectedIds || [];
  const saved = prefs().exportSettings || {};
  let caps = null;
  let wcCaps = null;
  let capsPending = true;
  // With several timelines the file is named after the project and the timeline.
  const multi = (ctx.timelines?.list().length || 0) > 1;
  const nativeRes = RESOLUTIONS.find((r) => r.value === Math.min(projW, projH))?.value ?? DEFAULT_SETTINGS.resolution;
  let s = {
    ...DEFAULT_SETTINGS,
    ...EXTRA_DEFAULTS,
    ...saved,
    resolution: saved.resolution ?? nativeRes,
    preset: saved.preset ?? 'best_fastest',
    scope: 'all',
    name: multi ? `${full.name} - ${ctx.timelines.active().name}` : full.name,
  };
  // Frame rate: the timeline's own, unless another was picked for it earlier.
  const fpsKey = `${full.id}/${full.timelineId || ''}`;
  const ownFps = FRAME_RATES.includes(full.settings.fps) ? full.settings.fps : s.fps;
  s.fps = pickedFps.get(fpsKey) ?? ownFps;
  // The in/out range is the natural default whenever one is set.
  if (full.range) s.scope = 'range';
  else if (s.scope === 'range' || (s.scope === 'selection' && !selection.length)) s.scope = 'all';
  /** The project to export: all of it, or a slice for the range or selection. */
  const source = () => {
    if (s.scope === 'all') return full;
    const span = exportSpan(full, s.scope, selection);
    return sliceProject(full, span.start, span.end, s.scope === 'selection' ? { keep: new Set(selection) } : {});
  };
  let project = source();
  let duration = projectDuration(project);
  // Sound and captions of the part being exported (a range or a selection may have none).
  const hasSound = () => audibleClips(project).length > 0;
  let hasCaptions = captionCues(project).length > 0;
  if (!BITRATE_LEVELS.some((l) => l.value === s.bitrate)) s.bitrate = DEFAULT_SETTINGS.bitrate;
  s.destination = 'device';
  if (!s.video && !s.audio && !s.gif && !(s.captions && hasCaptions)) s.video = true;

  let controller = null;
  let results = [];
  let state = 'settings';
  const urls = [];

  function releaseResources() {
    for (const u of urls) URL.revokeObjectURL(u);
    urls.length = 0;
    for (const r of results) r.release?.();
    results = [];
  }

  /* Still frame ---------------------------------------------------------- */
  const stillController = new AbortController();
  const stillCanvas = h('canvas.export-still-canvas', { 'aria-hidden': 'true' });
  const stillWrap = h('div.export-still', { style: { aspectRatio: `${projW} / ${projH}` } }, stillCanvas, h('div.spinner.export-still-spinner', { 'aria-hidden': 'true' }));
  const stillMeta = h('p.export-still-meta');
  const drawBitmap = (bmp) => {
    if (!bmp) return;
    try {
      if (stillController.signal.aborted) return;
      stillCanvas.width = bmp.width;
      stillCanvas.height = bmp.height;
      stillCanvas.getContext('2d').drawImage(bmp, 0, 0);
      stillWrap.classList.add('ready');
    } finally {
      bmp.close?.();
    }
  };
  const stillTime = Math.max(0, Math.min(store.time, projectDuration(full) - 1));
  if (duration > 0) {
    renderStill(full, library, stillTime, { maxWidth: 640, signal: stillController.signal }).then(drawBitmap).catch(() => {
      if (!stillController.signal.aborted) stillWrap.classList.add('ready');
    });
  } else stillWrap.classList.add('ready');
  const aside = h('div.export-aside', stillWrap, stillMeta);

  /* Settings form ---------------------------------------------------------- */
  const nameId = nextExportId();
  const nameInput = h('input.input', { id: nameId, type: 'text', value: s.name, maxLength: 120, spellcheck: false, autocomplete: 'off' });
  nameInput.addEventListener('input', () => {
    s.name = nameInput.value;
  });
  const nameRow = h('div.export-row', h('label.export-label', { for: nameId }, 'File name'), nameInput);

  const destOptions = [{ value: 'device', label: 'This device', icon: 'saveLocal' }];
  const destGroup = h('div.segmented.export-dest', { role: 'radiogroup', 'aria-labelledby': `${nameId}-dest` });
  const destButtons = destOptions.map((o) => {
    const b = h('button', { type: 'button', role: 'radio', 'aria-checked': String(s.destination === o.value), tabindex: s.destination === o.value ? '0' : '-1' }, icon(o.icon, 15), o.label);
    b.addEventListener('click', () => {
      s.destination = o.value;
      destButtons.forEach((x, i) => {
        const on = destOptions[i].value === o.value;
        x.setAttribute('aria-checked', String(on));
        x.tabIndex = on ? 0 : -1;
      });
      update();
    });
    return b;
  });
  destGroup.addEventListener('keydown', (e) => {
    const i = destButtons.indexOf(document.activeElement);
    if (i < 0 || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
    e.preventDefault();
    const j = (i + (e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1) + destButtons.length) % destButtons.length;
    destButtons[j].focus();
    destButtons[j].click();
  });
  destGroup.append(...destButtons);
  const destHint = h('p.export-hint');
  const destRow = h('div.export-row', h('span.export-label', { id: `${nameId}-dest` }, 'Save to'), h('div.export-dest-wrap', destGroup, destHint));

  const scopeOptions = [{ value: 'all', label: 'Whole timeline' }];
  if (full.range) scopeOptions.push({ value: 'range', label: 'In to out points' });
  if (selection.length) scopeOptions.push({ value: 'selection', label: selection.length === 1 ? 'Selected clip' : `Selected clips (${selection.length})` });
  const scope = selectField('Export', scopeOptions, s.scope, (v) => {
    s.scope = v;
    project = source();
    duration = projectDuration(project);
    hasCaptions = captionCues(project).length > 0;
    update();
  });
  scope.row.hidden = scopeOptions.length < 2;

  // Projects with several timelines export the open one; picking another opens it.
  const timelines = ctx.timelines?.list() || [];
  const timelineSel = selectField('Timeline', timelines.map((t) => ({ value: t.id, label: t.name })), timelines.find((t) => t.active)?.id, (id) => {
    dlg.close();
    ctx.timelines.open(id);
    ctx.openExport();
  });
  timelineSel.row.hidden = timelines.length < 2;

  const presetButtons = EXPORT_PRESETS.map((p) => {
    const btn = h('button.export-preset', {
      type: 'button',
      'data-preset': p.id,
      'aria-pressed': String(s.preset === p.id),
    }, h('span.export-preset-title', p.label), h('span.export-preset-desc', p.description));
    btn.addEventListener('click', () => {
      const prevRes = s.resolution;
      const prevFps = s.fps;
      s = {
        ...s,
        ...p.settings,
        preset: p.id,
        video: true,
        resolution: p.nativeResolution ? nativeRes : (p.settings.resolution ?? s.resolution),
        fps: p.nativeFps ? ownFps : s.fps,
      };
      if (p.nativeFps) pickedFps.delete(fpsKey);
      if (s.resolution !== prevRes || s.fps !== prevFps) refreshCaps();
      else update();
    });
    return btn;
  });
  const presetGrid = h('div.export-presets', { role: 'group', 'aria-label': 'Export presets' }, presetButtons);

  const res = selectField('Resolution', RESOLUTIONS, s.resolution, (v) => {
    s.resolution = Number(v);
    s.preset = 'custom';
    refreshCaps();
  });
  const bitrate = selectField('Quality', BITRATE_LEVELS, s.bitrate, (v) => {
    s.bitrate = v;
    s.preset = 'custom';
    update();
  });
  const customId = nextExportId();
  const customInput = h('input', { type: 'range', id: customId, min: 1, max: 150, step: 1, value: s.customMbps });
  const customNum = h('output.export-custom-value', { for: customId });
  const setCustomPct = () => customInput.style.setProperty('--pct', `${((customInput.value - 1) / 149) * 100}%`);
  customInput.addEventListener('input', () => {
    s.customMbps = Number(customInput.value);
    s.preset = 'custom';
    setCustomPct();
    update();
  });
  setCustomPct();
  const customRow = h('div.export-row.export-custom', h('label.export-label', { for: customId }, 'Custom bitrate'), h('div.export-custom-ctl', customInput, customNum));

  const qualityMode = selectField('Quality mode', QUALITY_MODES, s.qualityMode, (v) => {
    s.qualityMode = v;
    s.preset = 'custom';
    update();
  });
  const crfId = nextExportId();
  const crfInput = h('input', { type: 'range', id: crfId, min: 0, max: 51, step: 1, value: s.crf ?? 20 });
  const crfNum = h('output.export-custom-value', { for: crfId });
  const setCrfPct = () => crfInput.style.setProperty('--pct', `${(crfInput.value / 51) * 100}%`);
  crfInput.addEventListener('input', () => {
    s.crf = Number(crfInput.value);
    s.preset = 'custom';
    setCrfPct();
    update();
  });
  setCrfPct();
  const crfRow = h('div.export-row.export-custom', h('label.export-label', { for: crfId }, 'CRF'), h('div.export-custom-ctl', crfInput, crfNum));

  const speedPreset = selectField('Speed preset', SPEED_PRESETS, s.speedPreset, (v) => {
    s.speedPreset = v;
    s.preset = 'custom';
    update();
  });
  const bitDepth = selectField('Bit depth', BIT_DEPTHS, s.bitDepth, (v) => {
    s.bitDepth = Number(v);
    s.preset = 'custom';
    update();
  });
  const encoderBackend = selectField('Encoder backend', ENCODER_BACKENDS, s.encoderBackend, (v) => {
    s.encoderBackend = v;
    s.preset = 'custom';
    update();
  });

  const codec = selectField('Codec', VIDEO_CODECS, s.codec, (v) => {
    s.codec = v;
    s.preset = 'custom';
    s = reconcile(s, caps, 'codec');
    update();
  });
  const format = selectField('Format', Object.entries(CONTAINERS).map(([k, c]) => ({ value: k, label: c.label })), s.format, (v) => {
    s.format = v;
    s.preset = 'custom';
    s = reconcile(s, caps, 'format');
    update();
  });
  const fps = selectField('Frame rate', FRAME_RATES.map((f) => ({ value: f, label: `${f} fps` })), s.fps, (v) => {
    s.fps = Number(v);
    if (s.fps === ownFps) pickedFps.delete(fpsKey);
    else pickedFps.set(fpsKey, s.fps);
    s.preset = 'custom';
    refreshCaps();
  });
  const audioSwitchId = nextExportId();
  const audioSwitch = h('button.switch', { type: 'button', role: 'switch', id: audioSwitchId, 'aria-checked': String(s.includeAudio), 'aria-labelledby': `${audioSwitchId}-l` });
  audioSwitch.addEventListener('click', () => {
    s.includeAudio = !s.includeAudio;
    audioSwitch.setAttribute('aria-checked', String(s.includeAudio));
    update();
  });
  const audioRow = h('div.export-row', h('span.export-label', { id: `${audioSwitchId}-l` }, 'Export audio'), h('div.export-switch-wrap', audioSwitch));
  const codecNote = h('p.export-hint.export-codec-note', { role: 'status' });
  const advancedDetails = h('details.export-advanced',
    h('summary.export-advanced-summary', 'Advanced'),
    h('div.export-advanced-body',
      format.row,
      codec.row,
      qualityMode.row,
      crfRow,
      bitrate.row,
      customRow,
      speedPreset.row,
      bitDepth.row,
      encoderBackend.row,
    ));
  const videoSection = checkSection('Video file', s.video, (v) => {
    s.video = v;
    update();
  }, [presetGrid, res.row, fps.row, audioRow, codecNote, advancedDetails]);

  const audioFormat = selectField('Format', Object.entries(AUDIO_FORMATS).map(([k, f]) => ({ value: k, label: f.label })), s.audioFormat, (v) => {
    s.audioFormat = v;
    update();
  });
  const audioHint = h('p.export-hint');
  const audioSection = checkSection('Audio file', s.audio, (v) => {
    s.audio = v;
    update();
  }, [audioFormat.row, audioHint]);

  const gifWidth = selectField('Width', GIF_WIDTHS.map((w) => ({ value: w, label: `${w} px` })), s.gifWidth, (v) => {
    s.gifWidth = Number(v);
    update();
  });
  const gifFps = selectField('Frame rate', GIF_FPS.map((f) => ({ value: f, label: `${f} fps` })), s.gifFps, (v) => {
    s.gifFps = Number(v);
    update();
  });
  const gifLoop = selectField('Playback', [{ value: 'loop', label: 'Loop forever' }, { value: 'once', label: 'Play once' }], s.gifLoop ? 'loop' : 'once', (v) => {
    s.gifLoop = v === 'loop';
  });
  const gifHint = h('p.export-hint');
  const gifSection = checkSection('Animated GIF', s.gif, (v) => {
    s.gif = v;
    update();
  }, [gifWidth.row, gifFps.row, gifLoop.row, gifHint]);
  const capSection = checkSection('Captions file (.srt)', s.captions, (v) => {
    s.captions = v;
    update();
  }, [h('p.export-hint', 'Saves the captions as a subtitle file next to the video.')]);

  const form = h('form.export-form', { novalidate: true }, nameRow, destRow, timelineSel.row, scope.row, videoSection.el, audioSection.el, gifSection.el, capSection.el);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    start();
  });
  const settingsView = h('div.export-layout', aside, form);

  /* Footer ------------------------------------------------------------------ */
  const footerInfo = h('div.export-footer-info');
  const footerButtons = h('div.export-footer-buttons');
  const footer = h('div.export-footer', footerInfo, footerButtons);
  const body = h('div.export-body', settingsView);

  const dlg = openDialog({
    title: 'Export',
    body,
    actions: [footer],
    className: 'export-dialog',
    closeOnBackdrop: false,
    onClose: () => {
      stillController.abort();
      if (state === 'running') controller?.abort();
      releaseResources();
    },
  });
  const titleEl = dlg.el.querySelector('.dialog-title');

  const exportBtn = h('button.btn.primary', { type: 'button' }, icon('export', 16), 'Export');
  exportBtn.addEventListener('click', () => start());
  const cancelBtn = h('button.btn', { type: 'button' }, 'Cancel');
  cancelBtn.addEventListener('click', () => dlg.close());

  function showSettingsFooter() {
    footerButtons.replaceChildren(cancelBtn, exportBtn);
  }

  /* Live state ---------------------------------------------------------------- */
  function update() {
    if (state !== 'settings') return;
    const size = outputSize(projW, projH, s.resolution);
    // Options the browser cannot encode are not offered at all.
    const codecList = VIDEO_CODECS.filter((c) => !caps || caps.video.includes(c.value));
    const formatList = Object.entries(CONTAINERS).filter(([, c]) => !caps || c.video.some((v) => caps.video.includes(v))).map(([k, c]) => ({ value: k, label: c.label }));
    const audioList = Object.entries(AUDIO_FORMATS).filter(([k]) => !caps || caps.audioFormats.includes(k)).map(([k, f]) => ({ value: k, label: f.label }));
    if (caps) s = reconcile(s, caps);
    const allowedModes = supportedQualityModes(caps);
    const qualityModeList = allowedModes
      ? QUALITY_MODES.filter((m) => allowedModes.includes(m.value))
      : QUALITY_MODES;
    const isProres = s.codec === 'prores' || s.codec === 'prores_hq';
    const mode = s.qualityMode || 'bitrate';
    codec.setOptions(codecList.length ? codecList : VIDEO_CODECS, s.codec);
    format.setOptions(formatList, s.format);
    audioFormat.setOptions(audioList, s.audioFormat);
    qualityMode.setOptions(qualityModeList.length ? qualityModeList : QUALITY_MODES, s.qualityMode);
    res.set(s.resolution);
    fps.set(s.fps);
    qualityMode.set(s.qualityMode);
    qualityMode.row.hidden = isProres;
    crfInput.value = String(s.crf ?? 20);
    setCrfPct();
    crfNum.textContent = `CRF ${s.crf ?? 20}`;
    crfRow.hidden = isProres || mode !== 'crf';
    bitrate.row.hidden = isProres || mode !== 'bitrate';
    bitrate.set(s.bitrate);
    customRow.hidden = isProres || mode !== 'bitrate' || s.bitrate !== 'custom';
    speedPreset.set(s.speedPreset);
    bitDepth.set(s.bitDepth);
    bitDepth.el.disabled = isProres;
    encoderBackend.set(s.encoderBackend);
    presetButtons.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.preset === s.preset)));
    const bps = videoBitrate({
      ...size,
      fps: s.fps,
      codec: s.codec,
      level: s.bitrate,
      customMbps: s.customMbps,
      qualityMode: mode,
      crf: s.crf,
      bitDepth: s.bitDepth,
    });
    customNum.textContent = `${s.customMbps} Mbps`;
    bitrate.el.title = `${(bps / 1e6).toFixed(1)} Mbps`;
    const codecLabel = VIDEO_CODECS.find((c) => c.value === s.codec)?.label;
    const bitPrefix = Number(s.bitDepth) === 10 ? '10-bit, ' : '';
    const rateLabel = isProres
      ? `10-bit, about ${(bps / 1e6).toFixed(1)} Mbps`
      : mode === 'lossless'
        ? `${bitPrefix}lossless (~${(bps / 1e6).toFixed(1)} Mbps)`
        : mode === 'crf'
          ? `${bitPrefix}CRF ${s.crf ?? 20} (~${(bps / 1e6).toFixed(1)} Mbps)`
          : `${bitPrefix}about ${(bps / 1e6).toFixed(1)} Mbps`;
    // The container's sound codecs may not be encodable here (MOV needs AAC).
    const sound = hasSound();
    const noSound = Boolean(s.video && s.includeAudio && sound && caps && !audioCodecFor(s.format, caps.audio));
    if (capsPending) codecNote.textContent = 'Checking video support for this resolution and frame rate...';
    else if (caps && !caps.video.length) codecNote.textContent = 'This browser cannot encode video. Audio export still works.';
    else if (noSound) codecNote.replaceChildren(icon('alert', 14), `This browser cannot encode sound for ${CONTAINERS[s.format].label}. Choose another format, or turn off Export audio.`);
    else codecNote.textContent = `${size.width} x ${size.height}, ${codecLabel}, ${rateLabel}`;
    audioSwitch.disabled = !sound;
    audioRow.classList.toggle('disabled', !sound);
    capSection.el.hidden = !hasCaptions;
    if (!sound) audioHint.textContent = s.scope === 'all' ? 'This project has no sound yet.' : 'The part being exported has no sound.';
    else audioHint.textContent = s.video ? 'Also saves the sound as a separate file.' : 'Audio only: exports just the sound.';
    const wavTooLong = s.audio && s.audioFormat === 'wav' && duration > WAV_MAX_US;
    if (wavTooLong) audioHint.replaceChildren(icon('alert', 14), WAV_TOO_LONG);
    destHint.textContent = isNativeFfmpegAvailable() ? 'Saved directly to a file you choose.' : 'Downloaded by your browser.';
    const gifW = Math.min(s.gifWidth, projW);
    const gifFrames = Math.ceil((duration / US) * s.gifFps);
    // GIFs land around half a byte per pixel per frame for video content.
    const gifBytes = s.gif ? gifFrames * gifW * Math.round((projH * gifW) / projW) * 0.45 : 0;
    gifHint.textContent = `${gifW} x ${Math.round((projH * gifW) / projW)}, ${gifFrames} frames. GIFs are large; keep them short.`;
    const bytes = (s.video || s.audio ? estimateSize(s, duration, { projW, projH }) : 0) + gifBytes;
    const nothing = !s.video && !s.audio && !s.gif && !(s.captions && hasCaptions);
    const noVideo = s.video && caps && !caps.video.length;
    exportBtn.disabled = duration <= 0 || nothing || (s.video && capsPending) || noVideo || noSound || wavTooLong;
    scope.set(s.scope);
    footerInfo.replaceChildren(
      h('span', icon('clock', 14), `Length ${clock(duration)}`),
      h('span', icon('drive', 14), duration > 0 && !nothing ? `Estimated size ${formatBytes(bytes)}` : 'Nothing to export'),
    );
    stillMeta.textContent = `${size.width} x ${size.height}  ${s.fps} fps`;
  }

  let capsReq = 0;
  async function refreshCaps() {
    const id = ++capsReq;
    capsPending = true;
    update();
    const size = outputSize(projW, projH, s.resolution);
    const [detectedWc, nativeCaps] = await Promise.all([
      detectCapabilities({ ...size, fps: s.fps }).catch(() => null),
      isNativeFfmpegAvailable() ? detectFfmpegCapabilities().catch(() => null) : Promise.resolve(null),
    ]);
    if (id !== capsReq) return;
    wcCaps = detectedWc;
    caps = nativeCaps || detectedWc || { video: ['avc'], audio: ['aac'], audioFormats: ['wav'], qualityModes: ['bitrate'] };
    capsPending = false;
    update();
  }

  /* Export run --------------------------------------------------------------- */
  const pv = createProgressView(projW, projH);

  async function start() {
    if (state === 'running' || exportBtn.disabled) return;
    s.name = safeFileName(nameInput.value || project.name);
    const jobs = [];
    if (s.video) jobs.push('video');
    if (s.audio) jobs.push('audio');
    if (s.gif) jobs.push('gif');
    if (s.captions && hasCaptions) jobs.push('captions');

    const useNativeFfmpeg = isNativeFfmpegAvailable();
    const nativePaths = {};
    if (useNativeFfmpeg) {
      const bridge = getFfmpegExportBridge();
      const dialogKinds = jobs.filter((kind) => kind === 'video' || kind === 'audio' || kind === 'gif');
      let pickedCount = 0;
      for (const kind of dialogKinds) {
        const picked = await bridge.showSaveDialog({
          kind,
          format: s.format,
          audioFormat: s.audioFormat,
          defaultName: s.name,
        });
        if (picked?.canceled || !picked?.filePath) {
          const msg = pickedCount > 0
            ? `Export canceled before starting (${pickedCount} of ${dialogKinds.length} save locations chosen).`
            : 'Export canceled.';
          footerInfo.replaceChildren(h('span.export-cancel-note', { role: 'status' }, msg));
          announce(msg);
          return;
        }
        nativePaths[kind] = picked.filePath;
        pickedCount += 1;
      }
    }

    rememberExportSettings(s);
    releaseResources();
    state = 'running';
    controller = new AbortController();
    body.replaceChildren(pv.el);
    if (stillCanvas.width) {
      pv.progressCanvas.width = stillCanvas.width;
      pv.progressCanvas.height = stillCanvas.height;
      pv.progressCanvas.getContext('2d').drawImage(stillCanvas, 0, 0);
    }
    const stopBtn = h('button.btn', { type: 'button' }, 'Cancel');
    stopBtn.addEventListener('click', () => controller.abort());
    footerInfo.replaceChildren(h('span', `Exporting ${s.name}`));
    footerButtons.replaceChildren(stopBtn);
    stopBtn.focus();
    titleEl.textContent = 'Exporting';
    announce('Export started');
    results = [];
    await runExportJobs({
      ctx, project, library, settings: s, duration, jobs, nativePaths, useNativeFfmpeg,
      caps, wcCaps, pv, controller, results, dlgEl: dlg.el,
      onFinish: finish,
      onCancel: backToSettings,
      onFail: fail,
    });
  }

  function backToSettings() {
    state = 'settings';
    titleEl.textContent = 'Export';
    body.replaceChildren(settingsView);
    showSettingsFooter();
    update();
    exportBtn.focus();
  }

  function fail(err) {
    state = 'error';
    titleEl.textContent = 'Export failed';
    const msg = describeError(err, s);
    body.replaceChildren(h('div.export-message', { role: 'alert' }, icon('alert', 28), h('p', msg)));
    const back = h('button.btn', { type: 'button' }, 'Back to settings');
    back.addEventListener('click', backToSettings);
    const close = h('button.btn.primary', { type: 'button' }, 'Close');
    close.addEventListener('click', () => dlg.close());
    footerInfo.replaceChildren();
    footerButtons.replaceChildren(back, close);
    back.focus();
  }

  function download(r) {
    const url = URL.createObjectURL(r.blob);
    urls.push(url);
    const a = h('a', { href: url, download: r.fileName, hidden: true });
    document.body.append(a);
    a.click();
    a.remove();
  }

  /** The finished files; stopped = { canceled, message } when a later file was canceled or failed. */
  function finish(stopped = null) {
    state = 'done';
    titleEl.textContent = stopped ? (stopped.canceled ? 'Export canceled' : 'Export failed') : 'Export complete';
    body.replaceChildren(renderDoneView({ projW, projH, progressCanvas: pv.progressCanvas, results, stopped, download }));
    const doneBtn = h('button.btn.primary', { type: 'button' }, 'Done');
    doneBtn.addEventListener('click', () => dlg.close());
    footerInfo.replaceChildren();
    footerButtons.replaceChildren(doneBtn);
    doneBtn.focus();
    if (!stopped) announce('Export complete');
    else if (stopped.canceled) announce(stopped.message);
    for (const r of results) if (!r.filePath && r.blob) download(r);
  }

  showSettingsFooter();
  refreshCaps();
  nameInput.focus();
  nameInput.select();
  return dlg;
}
