import { h, announce } from '../../lib/dom.js';
import { icon } from '../../lib/icons.js';
import * as T from '../../model/timeline.js';
import { selectField, sliderField } from '../controls.js';
import { toast } from '../dialog.js';
import {
  STT_RATE, groupWords, lineCharsFor, mixdown, parseSubtitles, segmentsToWords, subtitleText, errorMessage,
} from '../../media/transcribe.js';
import { transcribeWithTinyasr } from '../../media/tinyasr.js';
import { downloadBlob } from '../../storage/bundle.js';
import { getDesktopClipboard, getFfmpegExportBridge } from '../../desktop/bridge.js';
import { exportProject } from '../../engine/exporter.js';
import { exportProxyWithFfmpeg, geminiProxyFps, isNativeFfmpegAvailable } from '../../engine/ffmpeg-exporter.js';

export const GEMINI_APP_URL = 'https://gemini.google.com/app';
export const GEMINI_SRT_PROMPT = [
  'Transcribe the attached video verbatim word by word in its original spoken language (Farsi/Persian, English, or mixed Farsi-English) without translating.',
  'Output ONLY a valid SubRip (.srt) subtitle file inside a fenced ```srt code block with ONE word per cue and accurate timestamps (HH:MM:SS,mmm --> HH:MM:SS,mmm).',
  'Keep English words spoken inside Farsi sentences in English script (Latin letters) exactly as heard—do not transliterate them into Persian.',
  'After generating the subtitles, check each word against the video and the speaker so every word is accurately synced, and ensure no subtitle cue extends past the total duration of the video.',
  'Attach trailing punctuation (such as commas, periods, or Persian ؟/،) to the word it follows, and keep numbers exact.',
  'Do not include any introduction, explanation, or extra text outside the ```srt code block.',
].join('\n');

export const CAPTION_LANGUAGE_OPTIONS = Object.freeze([
  { value: 'auto', label: 'Auto (EN / FA)' },
  { value: 'en', label: 'English' },
  { value: 'fa', label: 'Farsi (Persian)' },
]);

function normalizeCaptionLanguage(lang) {
  return lang === 'en' || lang === 'fa' ? lang : 'auto';
}

function captionLanguageLabel(lang) {
  if (lang === 'en') return 'English';
  if (lang === 'fa') return 'Farsi';
  return null;
}

export function geminiPromptFor(lang = 'auto') {
  const mode = normalizeCaptionLanguage(lang);
  if (mode === 'en') {
    return [
      'Transcribe the attached video verbatim word by word in English without translating.',
      'Output ONLY a valid SubRip (.srt) subtitle file inside a fenced ```srt code block with ONE word per cue and accurate timestamps (HH:MM:SS,mmm --> HH:MM:SS,mmm).',
      'After generating the subtitles, check each word against the video and the speaker so every word is accurately synced, and ensure no subtitle cue extends past the total duration of the video.',
      'Attach trailing punctuation (such as commas, periods, or question marks) to the word it follows, and keep numbers exact.',
      'Do not include any introduction, explanation, or extra text outside the ```srt code block.',
    ].join('\n');
  }
  if (mode === 'fa') {
    return [
      'Transcribe the attached video verbatim word by word in Farsi/Persian (keeping any spoken English words in Latin letters) without translating.',
      'Output ONLY a valid SubRip (.srt) subtitle file inside a fenced ```srt code block with ONE word per cue and accurate timestamps (HH:MM:SS,mmm --> HH:MM:SS,mmm).',
      'Keep English words spoken inside Farsi sentences in English script (Latin letters) exactly as heard—do not transliterate them into Persian.',
      'After generating the subtitles, check each word against the video and the speaker so every word is accurately synced, and ensure no subtitle cue extends past the total duration of the video.',
      'Attach trailing punctuation (such as commas, periods, or Persian ؟/،) to the word it follows, and keep numbers exact.',
      'Do not include any introduction, explanation, or extra text outside the ```srt code block.',
    ].join('\n');
  }
  return GEMINI_SRT_PROMPT;
}

async function deliverMediaFile(blob, filename) {
  const clipBridge = getDesktopClipboard();
  if (clipBridge?.copyFile) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const res = await clipBridge.copyFile({ bytes, fileName: filename });
    if (!res?.ok) throw new Error("Couldn't copy video proxy to the Windows clipboard.");
    return 'clipboard';
  }
  downloadBlob(blob, filename);
  return 'download';
}

function progressFraction(p) {
  const val = typeof p === 'number' ? p : p?.fraction;
  return Number.isFinite(val) ? Math.max(0, Math.min(1, val)) : 0;
}

function buildGroupedCues(cues, opts, width, { clampWords, resolvePreset }) {
  const effectivePreset = resolvePreset(opts.preset, { font: opts.font, fontSize: opts.fontSize, fontWeight: opts.fontWeight });
  const lineChars = lineCharsFor(effectivePreset, width);
  const maxW = clampWords(opts.maxWords);
  const maxChars = Math.min(lineChars * 2, 84);
  const isWordByWord = cues.every((c) => String(c.text || '').trim().split(/\s+/).filter(Boolean).length <= 1);
  if (isWordByWord) {
    return groupWords(segmentsToWords(cues), { maxWords: maxW, maxChars, maxGap: 0.8 });
  }
  if (cues.some((c) => String(c.text || '').trim().split(/\s+/).filter(Boolean).length > maxW)) {
    return cues.flatMap((c) => groupWords(segmentsToWords([c]), { maxWords: maxW, maxChars, maxGap: 0.8 }));
  }
  return cues;
}

export function createAutoPanel(ctx, opts, save, deps) {
  const {
    editingContext, CONTEXT_CHANGED, askReplace, applyCaptions, styleControls, stepProgress, clampWords, resolvePreset,
  } = deps;
  const { store } = ctx;
  const styles = styleControls(opts, save, store.project);
  const language = selectField({
    label: 'Language',
    options: CAPTION_LANGUAGE_OPTIONS,
    value: normalizeCaptionLanguage(opts.language),
    onChange: (v) => {
      opts.language = normalizeCaptionLanguage(v);
      save();
    },
  });
  const words = sliderField({
    label: 'Words per caption',
    min: 1,
    max: 8,
    value: clampWords(opts.maxWords),
    onInput: (v) => {
      opts.maxWords = v;
      save();
    },
  });

  // Primary card: Offline tinyasr (Farsi + English code-switching)
  const offlineBtn = h('button.btn.primary.block', { type: 'button' }, icon('captions', 16), 'Generate offline captions');
  const OFFLINE_STEPS = ['Mixing audio', 'Transcribing offline', 'Adding captions'];
  const PROXY_STEPS = ['Rendering proxy', 'Copying video'];
  let activeProg = stepProgress(OFFLINE_STEPS, 'Generating offline captions');
  let activeCancelFocus = offlineBtn;
  let activeCancelMsg = 'Caption generation cancelled.';
  const progSlotOffline = h('div.cap-prog-slot');
  const progSlotProxy = h('div.cap-prog-slot');
  progSlotOffline.append(activeProg.el);

  function activateProgress(steps, label, slot, focusTarget, cancelMessage) {
    const next = stepProgress(steps, label);
    next.cancel.addEventListener('click', () => {
      const hadFocus = next.el.contains(document.activeElement);
      cancelJob(activeCancelMsg, hadFocus ? activeCancelFocus : null);
    });
    activeProg.el.remove();
    activeProg = next;
    activeCancelFocus = focusTarget;
    activeCancelMsg = cancelMessage;
    slot.replaceChildren(next.el);
    next.el.hidden = false;
    next.setStep(0, 0);
    return next;
  }

  // Secondary card: Gemini Web proxy + SRT paste/drop
  const canCopyProxy = Boolean(getDesktopClipboard()?.copyFile);
  const exportBtn = h('button.btn.block', { type: 'button' }, icon(canCopyProxy ? 'copy' : 'download', 16), canCopyProxy ? 'Copy video proxy' : 'Export video proxy (.mp4)');
  const copyBtn = h('button.btn.block', { type: 'button' }, icon('copy', 16), 'Copy prompt');
  const openGemini = h('a.btn.block', { href: GEMINI_APP_URL, target: '_blank', rel: 'noopener noreferrer' }, icon('share', 16), 'Open Gemini');

  const pasteInput = h('textarea.cap-paste', {
    rows: 4,
    placeholder: 'Paste Gemini’s .srt response here, or drop a .srt / .vtt file…',
    'aria-label': 'Paste SRT or VTT captions',
  });
  const fileInput = h('input', { type: 'file', accept: '.srt,.vtt,text/vtt,application/x-subrip', hidden: true, tabindex: '-1', 'aria-hidden': 'true' });
  const loadBtn = h('button.btn.small', { type: 'button' }, icon('import', 14), 'Load .srt / .vtt');
  const applyBtn = h('button.btn.primary.block', { type: 'button' }, icon('captions', 16), 'Apply captions');

  let job = null;
  let picker = null;
  let disposed = false;
  const current = (task) => !disposed && job === task && !task.controller.signal.aborted && editingContext(store) === task.source;

  function setBusy(busy) {
    offlineBtn.disabled = busy;
    exportBtn.disabled = busy;
    applyBtn.disabled = busy;
    loadBtn.disabled = busy;
  }

  function finish(task) {
    task.off?.();
    task.off = null;
    if (job !== task) return;
    job = null;
    setBusy(false);
    activeProg.el.hidden = true;
  }

  function cancelJob(message, focusTarget = null) {
    if (!job) return;
    const task = job;
    finish(task);
    task.controller.abort();
    if (focusTarget && !disposed) focusTarget.focus();
    if (message && !disposed) toast(message, { kind: 'info' });
  }

  function beginJob(cancelMessage) {
    const task = { controller: new AbortController(), source: editingContext(store), off: null };
    job = task;
    task.off = store.on('change', () => {
      if (job === task && editingContext(store) !== task.source) cancelJob(cancelMessage);
    });
    return task;
  }

  async function commitCues(cues, task, { focusTarget, hadFocus, successMessage, onApplied, label = 'Import captions', alreadyGrouped = false }) {
    const mode = await askReplace(store, { signal: task.controller.signal });
    if (!mode || !current(task)) {
      finish(task);
      if (!disposed && hadFocus && editingContext(store) === task.source) focusTarget.focus();
      return 0;
    }
    const grouped = alreadyGrouped ? cues : buildGroupedCues(cues, opts, store.project.settings.width, { clampWords, resolvePreset });
    const n = applyCaptions(ctx, grouped, {
      mode,
      preset: opts.preset,
      position: opts.position,
      font: opts.font,
      fontWeight: opts.fontWeight,
      fontSize: opts.fontSize,
      wrap: true,
      label,
      captionStyle: opts.captionStyle,
    });
    if (!n) {
      toast('No valid timed captions were found.', { kind: 'error' });
      return 0;
    }
    onApplied?.();
    toast(successMessage(n), { kind: 'success' });
    return n;
  }

  offlineBtn.addEventListener('click', async () => {
    if (job || disposed) return;
    if (T.projectDuration(store.project) <= 0) {
      toast('The timeline is empty. Add some media first.', { kind: 'info' });
      return;
    }
    const task = beginJob(CONTEXT_CHANGED);
    const { signal } = task.controller;
    const hadFocus = document.activeElement === offlineBtn;
    setBusy(true);
    const prog = activateProgress(OFFLINE_STEPS, 'Generating offline captions', progSlotOffline, offlineBtn, 'Caption generation cancelled.');
    announce(OFFLINE_STEPS[0]);
    try {
      const project = structuredClone(store.project);
      const pcm = await mixdown(project, ctx.library, {
        scope: 'all',
        sampleRate: STT_RATE,
        signal,
        onProgress: (f) => { if (current(task)) prog.setStep(0, progressFraction(f)); },
      });
      if (!current(task)) return;

      prog.setStep(1, 0);
      announce(OFFLINE_STEPS[1]);
      const requestedLang = normalizeCaptionLanguage(opts.language);
      const { words: recognized, lang: detectedLang } = await transcribeWithTinyasr(pcm, {
        langs: requestedLang,
        signal,
        onProgress: (f) => { if (current(task)) prog.setStep(1, progressFraction(f)); },
      });
      if (!current(task)) return;
      if (!recognized.length) {
        toast('No speech was detected in this timeline.', { kind: 'info' });
        return;
      }

      prog.setStep(2, 0.5);
      announce(OFFLINE_STEPS[2]);
      const effectivePreset = resolvePreset(opts.preset, { font: opts.font, fontSize: opts.fontSize, fontWeight: opts.fontWeight });
      const lineChars = lineCharsFor(effectivePreset, project.settings.width);
      const grouped = groupWords(recognized, {
        maxWords: clampWords(opts.maxWords),
        maxChars: Math.min(lineChars * 2, 84),
        maxGap: 0.8,
      });
      const langLabel = captionLanguageLabel(detectedLang) || captionLanguageLabel(requestedLang);
      await commitCues(grouped, task, {
        focusTarget: offlineBtn,
        hadFocus,
        label: 'Generate captions',
        alreadyGrouped: true,
        successMessage: (n) => `Generated ${n} offline caption${n === 1 ? '' : 's'}${langLabel ? ` (${langLabel})` : ''}.`,
      });
    } catch (err) {
      if (!current(task)) return;
      if (err?.name === 'AbortError') toast(err.message || 'Captions cancelled.', { kind: 'info' });
      else {
        console.error(err);
        toast(errorMessage(err, "Couldn't generate offline captions."), { kind: 'error' });
      }
    } finally {
      finish(task);
    }
  });

  exportBtn.addEventListener('click', async () => {
    if (job || disposed) return;
    if (T.projectDuration(store.project) <= 0) {
      toast('The timeline is empty. Add some media first.', { kind: 'info' });
      return;
    }
    const task = beginJob(CONTEXT_CHANGED);
    const { signal } = task.controller;
    setBusy(true);
    const prog = activateProgress(PROXY_STEPS, 'Preparing video proxy', progSlotProxy, exportBtn, 'Video proxy export cancelled.');
    announce(PROXY_STEPS[0]);
    try {
      const project = structuredClone(store.project);
      const baseName = store.project.name || 'captions';
      const proxyName = `${baseName}-proxy.mp4`;
      const clipBridge = getDesktopClipboard();
      const ffBridge = getFfmpegExportBridge();
      let via;

      if (isNativeFfmpegAvailable() && ffBridge?.proxyTempPath && clipBridge?.copyFile) {
        const res = await exportProxyWithFfmpeg(project, ctx.library, {
          fileName: proxyName,
          signal,
          onProgress: (p) => { if (current(task)) prog.setStep(0, progressFraction(p)); },
        });
        if (!current(task)) return;
        prog.setStep(1, 0.5);
        announce(PROXY_STEPS[1]);
        const copied = await clipBridge.copyFile({ sourcePath: res.filePath, fileName: proxyName });
        if (!copied?.ok) throw new Error("Couldn't copy video proxy to the Windows clipboard.");
        via = 'clipboard';
      } else {
        const res = await exportProject(
          project,
          ctx.library,
          { format: 'mp4', codec: 'avc', resolution: 360, fps: geminiProxyFps(project), bitrate: 'small', includeAudio: true, audioOptional: true },
          { kind: 'video', target: 'memory', signal, onProgress: (p) => { if (current(task)) prog.setStep(0, progressFraction(p)); } },
        );
        if (!current(task)) return;
        prog.setStep(1, 0.5);
        announce(PROXY_STEPS[1]);
        via = await deliverMediaFile(res.blob, proxyName);
      }

      if (!current(task)) return;
      prog.setStep(1, 1);
      toast(via === 'clipboard' ? 'Video proxy copied. Press Ctrl+V in Gemini with the copied prompt.' : 'Video proxy exported. Upload it to Gemini with the copied prompt.', { kind: 'success' });
    } catch (err) {
      if (!current(task)) return;
      if (err?.name === 'AbortError') toast(err.message, { kind: 'info' });
      else {
        console.error(err);
        toast(errorMessage(err, "Couldn't prepare video proxy."), { kind: 'error' });
      }
    } finally {
      finish(task);
    }
  });

  copyBtn.addEventListener('click', async () => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(geminiPromptFor(opts.language));
      toast('Prompt copied. Paste it with your video in Gemini.', { kind: 'success' });
      announce('Prompt copied');
    } catch {
      toast("Couldn't copy the prompt. Check clipboard permissions.", { kind: 'error' });
    }
  });

  async function runImportJob({
    existingTask = null,
    cancelMessage = CONTEXT_CHANGED,
    focusTarget,
    reading = false,
    cues = null,
    read = null,
    emptyMessage,
    readErrorMessage = null,
    successMessage,
    onApplied,
  }) {
    if (disposed || (!existingTask && job)) return;
    const task = existingTask || beginJob(cancelMessage);
    if (reading) task.reading = true;
    const hadFocus = document.activeElement === focusTarget;
    setBusy(true);
    try {
      let resolvedCues = cues;
      if (resolvedCues === null) {
        try {
          resolvedCues = await read(task);
        } catch (err) {
          if (!current(task)) return;
          console.error(err);
          toast(errorMessage(err, readErrorMessage || "Couldn't read the subtitle file."), { kind: 'error' });
          return;
        }
      }
      if (!current(task)) return;
      if (!resolvedCues.length) {
        toast(emptyMessage, { kind: 'error' });
        return;
      }
      await commitCues(resolvedCues, task, { focusTarget, hadFocus, successMessage, onApplied });
    } finally {
      finish(task);
    }
  }

  function importSubtitleText(raw, { focusTarget = applyBtn } = {}) {
    return runImportJob({
      focusTarget,
      cues: parseSubtitles(raw),
      emptyMessage: "No valid captions were found. Paste Gemini's .srt output or load a .srt/.vtt file.",
      successMessage: (n) => `Added ${n} caption${n === 1 ? '' : 's'}.`,
      onApplied: () => { pasteInput.value = ''; },
    });
  }

  function readAndApplyFile(file, existingTask = null) {
    if (!file || disposed) return;
    return runImportJob({
      existingTask,
      cancelMessage: 'Subtitle import cancelled because the open timeline changed.',
      focusTarget: loadBtn,
      reading: true,
      read: async (task) => {
        const text = await subtitleText(file);
        return current(task) ? parseSubtitles(text) : [];
      },
      readErrorMessage: `Couldn't read ${file.name}.`,
      emptyMessage: `No captions were found in ${file.name}.`,
      successMessage: (n) => `Imported ${n} caption${n === 1 ? '' : 's'}.`,
    });
  }

  applyBtn.addEventListener('click', () => {
    importSubtitleText(pasteInput.value, { focusTarget: applyBtn });
  });

  loadBtn.addEventListener('click', () => {
    if (job || disposed) return;
    picker = beginJob('Subtitle import cancelled because the open timeline changed.');
    fileInput.click();
  });
  fileInput.addEventListener('cancel', () => {
    const task = picker;
    picker = null;
    if (task && job === task) cancelJob();
  });
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    const selected = picker;
    picker = null;
    if (disposed || (selected && !current(selected)) || job?.reading) return;
    if (!file) {
      if (selected) cancelJob();
      return;
    }
    await readAndApplyFile(file, selected);
  });

  const pasteWrap = h('div.cap-paste-wrap',
    pasteInput,
    h('div.cap-paste-tools', loadBtn, fileInput),
  );
  pasteWrap.addEventListener('dragover', (e) => {
    if (!e.dataTransfer?.types?.includes?.('Files')) return;
    e.preventDefault();
    pasteWrap.classList.add('dragover');
  });
  pasteWrap.addEventListener('dragleave', () => pasteWrap.classList.remove('dragover'));
  pasteWrap.addEventListener('drop', (e) => {
    pasteWrap.classList.remove('dragover');
    const file = e.dataTransfer?.files?.[0];
    if (!file || job || disposed) return;
    e.preventDefault();
    readAndApplyFile(file);
  });

  const el = h('div.cap-form',
    styles.els,
    language.el,
    words.el,
    h('div.cap-step-card',
      h('span.cap-step-title', 'Generate offline captions (Farsi / English)'),
      h('p.asset-hint', '100% local speech recognition with word-level timestamps. Auto-detects English or Farsi, or pick a language above. No internet required.'),
      offlineBtn,
      progSlotOffline,
    ),
    h('div.cap-step-card',
      h('span.cap-step-title', 'Or transcribe with Gemini Web'),
      h('p.asset-hint', canCopyProxy
        ? 'Copy a tiny normal-FPS 360p video proxy, paste it into Gemini with the prompt, then paste or drop the .srt output below.'
        : 'Export a tiny normal-FPS 360p video proxy, transcribe it in Gemini, then paste or drop the .srt output below.'),
      exportBtn,
      h('div.cap-btn-row', copyBtn, openGemini),
      progSlotProxy,
      pasteWrap,
      applyBtn,
    ),
  );

  return {
    el,
    sync() {
      styles.sync();
      language.set(normalizeCaptionLanguage(opts.language));
      words.set(clampWords(opts.maxWords));
    },
    onHide() {
      picker = null;
      cancelJob();
    },
    dispose() {
      disposed = true;
      picker = null;
      cancelJob();
    },
  };
}
