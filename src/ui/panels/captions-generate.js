import { h, announce } from '../../lib/dom.js';
import { icon } from '../../lib/icons.js';
import * as T from '../../model/timeline.js';
import { sliderField } from '../controls.js';
import { toast } from '../dialog.js';
import {
  groupWords, lineCharsFor, parseSubtitles, segmentsToWords, subtitleText, errorMessage,
} from '../../media/transcribe.js';
import { downloadBlob } from '../../storage/bundle.js';
import { getDesktopClipboard } from '../../desktop/bridge.js';
import { exportProject } from '../../engine/exporter.js';

export const GEMINI_APP_URL = 'https://gemini.google.com/app';
export const GEMINI_SRT_PROMPT = [
  'Transcribe the attached video verbatim word by word in its original spoken language (Farsi/Persian, English, or mixed Farsi-English) without translating.',
  'Output ONLY a valid SubRip (.srt) subtitle file inside a fenced ```srt code block with ONE word per cue and accurate timestamps (HH:MM:SS,mmm --> HH:MM:SS,mmm).',
  'Keep English words spoken inside Farsi sentences in English script (Latin letters) exactly as heard—do not transliterate them into Persian.',
  'After generating the subtitles, check each word against the video and the speaker so every word is accurately synced, and ensure no subtitle cue extends past the total duration of the video.',
  'Attach trailing punctuation (such as commas, periods, or Persian ؟/،) to the word it follows, and keep numbers exact.',
  'Do not include any introduction, explanation, or extra text outside the ```srt code block.',
].join('\n');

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

function formatRangeTime(sec) {
  const total = Math.max(0, Math.round(sec));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

export function createAutoPanel(ctx, opts, save, deps) {
  const {
    editingContext, CONTEXT_CHANGED, askReplace, applyCaptions, styleControls, stepProgress, clampWords, resolvePreset,
  } = deps;
  const { store } = ctx;
  const styles = styleControls(opts, save, store.project);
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
  const canCopyAudio = Boolean(getDesktopClipboard()?.copyFile);
  const exportBtn = h('button.btn.primary.block', { type: 'button' }, icon(canCopyAudio ? 'copy' : 'download', 16), canCopyAudio ? 'Copy video proxy' : 'Export video proxy (.mp4)');
  const copyBtn = h('button.btn.block', { type: 'button' }, icon('copy', 16), 'Copy prompt');
  const openGemini = h('a.btn.block', { href: GEMINI_APP_URL, target: '_blank', rel: 'noopener noreferrer' }, icon('share', 16), 'Open Gemini');

  const partsList = h('div.cap-parts', { hidden: true, role: 'list', 'aria-label': 'Audio parts' });
  const partSelectId = `cap-part-${Math.random().toString(36).slice(2, 7)}`;
  const partSelect = h('select.select.cap-part-select', { id: partSelectId });
  const partField = h('div.field.select-field.cap-part-field', { hidden: true }, h('label.field-label', { for: partSelectId }, 'Audio part'), partSelect);

  const pasteInput = h('textarea.cap-paste', {
    rows: 4,
    placeholder: 'Paste Gemini’s .srt response here, or drop a .srt / .vtt file…',
    'aria-label': 'Paste SRT or VTT captions',
  });
  const fileInput = h('input', { type: 'file', accept: '.srt,.vtt,text/vtt,application/x-subrip', hidden: true, tabindex: '-1', 'aria-hidden': 'true' });
  const loadBtn = h('button.btn.small', { type: 'button' }, icon('import', 14), 'Load .srt / .vtt');
  const applyBtn = h('button.btn.primary.block', { type: 'button' }, icon('captions', 16), 'Apply captions');

  const STEPS = ['Rendering proxy', 'Copying video'];
  const { el: progress, cancel, setStep } = stepProgress(STEPS, 'Preparing video proxy');
  let job = null;
  let picker = null;
  let disposed = false;
  let parts = [];
  let partsSource = null;
  let activePartIndex = 0;
  const current = (task) => !disposed && job === task && !task.controller.signal.aborted && editingContext(store) === task.source;

  function syncActivePartRow() {
    for (const row of partsList.querySelectorAll('.cap-part-row')) {
      row.classList.toggle('active', Number(row.dataset.part) === activePartIndex);
    }
  }

  function setParts(nextParts, source) {
    parts = nextParts;
    partsSource = source;
    activePartIndex = 0;
    const multi = parts.length > 1;
    partsList.hidden = !multi;
    partField.hidden = !multi;
    if (!multi) {
      partsList.replaceChildren();
      partSelect.replaceChildren();
      return;
    }
    const rows = [];
    const options = [];
    for (const p of parts) {
      const range = `${formatRangeTime(p.offset)} – ${formatRangeTime(p.end)}`;
      const partActionBtn = h('button.btn.small', { type: 'button' }, icon(canCopyAudio ? 'copy' : 'download', 14), canCopyAudio ? 'Copy' : 'Download');
      partActionBtn.addEventListener('click', async () => {
        try {
          const via = await deliverMediaFile(p.wav, p.filename);
          activePartIndex = p.index;
          partSelect.value = String(p.index);
          syncActivePartRow();
          toast(via === 'clipboard' ? `Part ${p.index + 1} (${range}) copied. Paste it in Gemini.` : `Part ${p.index + 1} (${range}) downloaded.`, { kind: 'info' });
        } catch (err) {
          toast(errorMessage(err, "Couldn't copy media."), { kind: 'error' });
        }
      });
      rows.push(h('div.cap-part-row', { role: 'listitem', 'data-part': String(p.index) },
        h('div.cap-part-info',
          h('span.cap-part-name', `Part ${p.index + 1}`),
          h('span.cap-part-range', range),
        ),
        partActionBtn,
      ));
      options.push(h('option', { value: String(p.index) }, `Part ${p.index + 1} (${range})`));
    }
    partsList.replaceChildren(...rows);
    partSelect.replaceChildren(...options);
    partSelect.value = '0';
    syncActivePartRow();
  }

  partSelect.addEventListener('change', () => {
    activePartIndex = Number(partSelect.value) || 0;
    syncActivePartRow();
  });

  const offPartsContext = store.on('change', () => {
    if (parts.length && editingContext(store) !== partsSource) setParts([], null);
  });

  function setBusy(busy) {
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
    progress.hidden = true;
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

  cancel.addEventListener('click', () => {
    const hadFocus = progress.contains(document.activeElement);
    cancelJob('Audio export cancelled.', hadFocus ? exportBtn : null);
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
    progress.hidden = false;
    setStep(0, 0);
    announce(STEPS[0]);
    try {
      const project = structuredClone(store.project);
      const res = await exportProject(
        project,
        ctx.library,
        { format: 'mp4', codec: 'avc', resolution: 360, fps: 10, bitrate: 'small', includeAudio: true, audioOptional: true },
        { kind: 'video', target: 'memory', signal, onProgress: (f) => { if (current(task)) setStep(0, Math.min(1, f)); } },
      );
      if (!current(task)) return;
      setParts([], null);
      setStep(1, 0.5);
      announce(STEPS[1]);
      const baseName = store.project.name || 'captions';
      const via = await deliverMediaFile(res.blob, `${baseName}-proxy.mp4`);
      if (!current(task)) return;
      setStep(1, 1);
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
      await navigator.clipboard.writeText(GEMINI_SRT_PROMPT);
      toast('Prompt copied. Paste it with your audio in Gemini.', { kind: 'success' });
      announce('Prompt copied');
    } catch {
      toast("Couldn't copy the prompt. Check clipboard permissions.", { kind: 'error' });
    }
  });

  async function commitCues(cues, task, { focusTarget, hadFocus, successMessage, onApplied, offset = 0 }) {
    const mode = await askReplace(store, { signal: task.controller.signal });
    if (!mode || !current(task)) {
      finish(task);
      if (!disposed && hadFocus && editingContext(store) === task.source) focusTarget.focus();
      return;
    }
    const effectivePreset = resolvePreset(opts.preset, { font: opts.font, fontSize: opts.fontSize, fontWeight: opts.fontWeight });
    const lineChars = lineCharsFor(effectivePreset, store.project.settings.width);
    const maxW = clampWords(opts.maxWords);
    const maxChars = Math.min(lineChars * 2, 84);
    const isWordByWord = cues.every((c) => String(c.text || '').trim().split(/\s+/).filter(Boolean).length <= 1);
    let grouped = cues;
    if (isWordByWord) {
      grouped = groupWords(segmentsToWords(cues), { maxWords: maxW, maxChars, maxGap: 0.8 });
    } else if (cues.some((c) => String(c.text || '').trim().split(/\s+/).filter(Boolean).length > maxW)) {
      grouped = cues.flatMap((c) => groupWords(segmentsToWords([c]), { maxWords: maxW, maxChars, maxGap: 0.8 }));
    }
    const n = applyCaptions(ctx, grouped, {
      mode,
      preset: opts.preset,
      position: opts.position,
      font: opts.font,
      fontWeight: opts.fontWeight,
      fontSize: opts.fontSize,
      wrap: true,
      label: 'Import captions',
      captionStyle: opts.captionStyle,
      offset,
    });
    if (!n) {
      toast('No valid timed captions were found.', { kind: 'error' });
      return;
    }
    onApplied?.();
    toast(successMessage(n), { kind: 'success' });
  }

  function currentPartOffset() {
    return parts.length > 1 && editingContext(store) === partsSource ? (parts[activePartIndex]?.offset ?? 0) : 0;
  }

  async function runImportJob({
    existingTask = null,
    cancelMessage = CONTEXT_CHANGED,
    focusTarget,
    reading = false,
    cues = null,
    read = null,
    emptyMessage,
    successMessage,
    onApplied,
  }) {
    if (disposed || (!existingTask && job)) return;
    const offset = currentPartOffset();
    const task = existingTask || beginJob(cancelMessage);
    if (reading) task.reading = true;
    const hadFocus = document.activeElement === focusTarget;
    setBusy(true);
    try {
      const resolvedCues = cues ?? await read(task);
      if (!current(task)) return;
      if (!resolvedCues.length) {
        toast(emptyMessage, { kind: 'error' });
        return;
      }
      await commitCues(resolvedCues, task, { focusTarget, hadFocus, offset, successMessage, onApplied });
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
        try {
          const text = await subtitleText(file);
          return current(task) ? parseSubtitles(text) : [];
        } catch {
          return [];
        }
      },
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
    h('p.asset-hint', canCopyAudio
      ? 'Copy a fast 360p video proxy of your timeline, paste it into Gemini with the prompt, then paste or drop the .srt output below.'
      : 'Export a fast 360p video proxy of your timeline, transcribe it in Gemini, then paste or drop the .srt output below.'),
    styles.els,
    words.el,
    h('div.cap-step-card',
      h('span.cap-step-title', canCopyAudio ? '1. Copy video proxy & open Gemini' : '1. Export video proxy & open Gemini'),
      exportBtn,
      h('div.cap-btn-row', copyBtn, openGemini),
      progress,
      partsList,
    ),
    h('div.cap-step-card',
      h('span.cap-step-title', '2. Paste or drop .srt captions'),
      partField,
      pasteWrap,
      applyBtn,
    ),
  );
  return {
    el,
    sync() {
      styles.sync();
      words.set(clampWords(opts.maxWords));
    },
    onHide() {
      picker = null;
      cancelJob();
    },
    dispose() {
      disposed = true;
      picker = null;
      offPartsContext?.();
      cancelJob();
    },
  };
}
