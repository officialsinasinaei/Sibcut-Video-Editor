import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  groupWords, joinWords, wrapCaption, segmentsToWords, distributeText, speechRegions,
  parseSubtitles, subtitleText, toSrt, buildCaptionClips, captionCues, splitForTranscription, lineCharsFor, CAPTION_POSITIONS,
  mixdown,
} from '../src/media/transcribe.js';
import { captionsTab, GEMINI_SRT_PROMPT } from '../src/ui/panels/captions.js';
import { multiView } from '../src/ui/inspector/multi.js';
import { EditorStore } from '../src/model/store.js';
import { createActions } from '../src/ui/actions.js';
import { setPref } from '../src/ui/prefs.js';
import { fixture, clip, onMain, s } from './helpers.js';
import { createProject, makeClip } from '../src/model/project.js';
import { TEXT_PRESETS } from '../src/model/catalog.js';

const W = (text, start, end) => ({ text, start, end });

// Decoding needs WebCodecs; the Generate test only needs a mix to hand on.
vi.mock('../src/media/transcribe.js', async (orig) => {
  const mod = await orig();
  return {
    ...mod,
    mixdown: vi.fn(async () => new Float32Array(16000)),
    buildCaptionClips: vi.fn(mod.buildCaptionClips),
  };
});

describe('groupWords', () => {
  it('caps words per caption', () => {
    const words = 'one two three four five six seven'.split(' ').map((t, i) => W(t, i * 0.3, i * 0.3 + 0.25));
    const g = groupWords(words, { maxWords: 3, maxChars: 100, maxGap: 5 });
    expect(g.map((c) => c.text)).toEqual(['one two three', 'four five six', 'seven']);
    expect(g[0].start).toBe(0);
    expect(g[0].end).toBeCloseTo(0.85);
    expect(g[2].start).toBeCloseTo(1.8);
  });

  it('caps characters per caption', () => {
    const words = ['alpha', 'beta', 'gamma', 'delta'].map((t, i) => W(t, i, i + 0.5));
    const g = groupWords(words, { maxWords: 10, maxChars: 11, maxGap: 5 });
    expect(g.map((c) => c.text)).toEqual(['alpha beta', 'gamma delta']);
  });

  it('starts a new caption after a long pause', () => {
    const g = groupWords([W('hi', 0, 0.2), W('there', 0.3, 0.5), W('later', 3, 3.4)], { maxWords: 10, maxGap: 1 });
    expect(g.map((c) => c.text)).toEqual(['hi there', 'later']);
  });

  it('ends captions at sentence ends and half-full commas', () => {
    const words = [W('Hello.', 0, 0.3), W('How', 0.4, 0.5), W('are', 0.5, 0.6), W('you,', 0.6, 0.8), W('friend?', 0.9, 1.2)];
    const g = groupWords(words, { maxWords: 6, maxGap: 5 });
    expect(g.map((c) => c.text)).toEqual(['Hello.', 'How are you,', 'friend?']);
  });

  it('attaches punctuation tokens and accepts the word field', () => {
    const g = groupWords([{ word: 'Yes', start: 0, end: 0.2 }, W(',', 0.2, 0.2), W('sure', 0.3, 0.5), W('.', 0.5, 0.5), W('ok', 1, 1.2)], { maxWords: 6 });
    expect(g.map((c) => c.text)).toEqual(['Yes, sure.', 'ok']);
    expect(g[0].end).toBe(0.5);
  });

  it('skips empty and invalid words and sorts by time', () => {
    const g = groupWords([W('b', 1, 1.2), W('', 0, 0), W('a', 0.5, 0.7), { text: 'x', start: 'nope', end: 1 }]);
    expect(g).toEqual([{ start: 0.5, end: 1.2, text: 'a b' }]);
    expect(groupWords([])).toEqual([]);
    expect(groupWords(null)).toEqual([]);
  });

  it('joins CJK without spaces', () => {
    expect(joinWords(['你', '好', 'world'])).toBe('你好 world');
  });
});

describe('wrapCaption', () => {
  it('splits long captions near the middle', () => {
    expect(wrapCaption('the quick brown fox jumps', 12)).toBe('the quick brown\nfox jumps');
    expect(wrapCaption('short', 12)).toBe('short');
    expect(wrapCaption('unbreakablewordthatislong', 5)).toBe('unbreakablewordthatislong');
  });

  it('gives fewer characters per line to narrow projects and big text', () => {
    const p = TEXT_PRESETS.find((x) => x.id === 'yellow-caption');
    expect(lineCharsFor(p, 1080)).toBeLessThan(lineCharsFor(p, 1920));
  });
});

describe('timing fallbacks', () => {
  it('spreads segment words over the segment', () => {
    const w = segmentsToWords([{ start: 1, end: 2, text: 'aa bb' }, { start: 5, end: 6, text: 'cc' }]);
    expect(w.map((x) => x.text)).toEqual(['aa', 'bb', 'cc']);
    expect(w[0].start).toBe(1);
    expect(w[1].end).toBeCloseTo(2);
    expect(w[2]).toEqual({ text: 'cc', start: 5, end: 6 });
  });

  it('spreads plain text over sound regions, skipping silence', () => {
    const w = distributeText('one two', [{ start: 0, end: 1 }, { start: 3, end: 4 }]);
    expect(w[0].start).toBe(0);
    expect(w[1].start).toBeCloseTo(3);
    expect(w[1].end).toBeCloseTo(4);
  });

  it('finds the stretches of sound in a signal', () => {
    const sr = 1000;
    const s = new Float32Array(3 * sr);
    for (let i = 500; i < 1000; i++) s[i] = Math.sin(i);
    for (let i = 2000; i < 2600; i++) s[i] = Math.sin(i) * 0.5;
    const r = speechRegions(s, sr);
    expect(r).toHaveLength(2);
    expect(r[0].start).toBeCloseTo(0.45, 1);
    expect(r[0].end).toBeCloseTo(1.05, 1);
    expect(r[1].start).toBeCloseTo(1.95, 1);
    expect(speechRegions(new Float32Array(100), sr)).toEqual([]);
  });

  it('splits long mixes at quiet points with offsets', () => {
    const sr = 100;
    const s = new Float32Array(25 * sr).fill(0.5);
    s.fill(0, 9.3 * sr, 9.5 * sr);
    const pieces = splitForTranscription(s, sr, 10);
    expect(pieces.length).toBe(3);
    expect(pieces[0].offset).toBe(0);
    expect(pieces[1].offset).toBeGreaterThan(9.2);
    expect(pieces[1].offset).toBeLessThan(9.6);
    expect(pieces.reduce((n, p) => n + p.samples.length, 0)).toBe(s.length);
    for (const p of pieces) expect(p.samples.length).toBeLessThanOrEqual(10 * sr);
    expect(splitForTranscription(new Float32Array(10), sr, 10)).toHaveLength(1);
  });
});

describe('subtitle files', () => {
  it('parses SubRip', () => {
    const srt = '﻿1\r\n00:00:01,000 --> 00:00:02,500\r\nHello <i>there</i>\r\n\r\n2\r\n00:00:03,250 --> 00:00:04,000\r\nTwo\r\nlines\r\n';
    expect(parseSubtitles(srt)).toEqual([
      { start: 1, end: 2.5, text: 'Hello there' },
      { start: 3.25, end: 4, text: 'Two\nlines' },
    ]);
  });

  it('parses WebVTT with headers, settings, notes and short times', () => {
    const vtt = 'WEBVTT\nKind: captions\n\nNOTE a comment\n\nintro\n00:01.000 --> 00:02.000 align:start position:10%\n<v Speaker>Hi &amp; bye</v>\n\n01:00:00.5 --> 01:00:01.000\nLate\n';
    expect(parseSubtitles(vtt)).toEqual([
      { start: 1, end: 2, text: 'Hi & bye' },
      { start: 3600.5, end: 3601, text: 'Late' },
    ]);
  });

  it('keeps text that only looks like markup, and drops real tags', () => {
    const srt = '1\n00:00:01,000 --> 00:00:02,000\nif a < b and c > d\n\n2\n00:00:03,000 --> 00:00:04,000\n<font color="#ff0">One</font> <00:00:03.500><c.loud>two</c> <b>3</b> <3\n';
    expect(parseSubtitles(srt).map((c) => c.text)).toEqual(['if a < b and c > d', 'One two 3 <3']);
  });

  it('drops HTML left in converted subtitles and turns <br> into a line break', () => {
    const srt = '1\n00:00:01,000 --> 00:00:02,000\nline one<br>line two<br/>three\n\n2\n00:00:03,000 --> 00:00:04,000\n<span style="color:red">Yellow</span> <em>text</em> <p>para</p>\n';
    expect(parseSubtitles(srt).map((c) => c.text)).toEqual(['line one\nline two\nthree', 'Yellow text para']);
  });

  it('round-trips captions with blank lines in them', () => {
    const cues = [{ start: 1, end: 2, text: 'First line\n\n  \nafter blank' }, { start: 3, end: 4, text: 'Second' }];
    expect(parseSubtitles(toSrt(cues))).toEqual([{ start: 1, end: 2, text: 'First line\nafter blank' }, { start: 3, end: 4, text: 'Second' }]);
  });

  it('skips broken cues', () => {
    expect(parseSubtitles('1\n00:00:02,000 --> 00:00:01,000\nbackwards\n\n2\nno timing\n\n3\n00:00:01,000 --> 00:00:02,000\n\n')).toEqual([]);
  });

  it('reads cues when the file leaves out the blank lines between them', () => {
    const srt = '1\n00:00:01,000 --> 00:00:02,000\nHello\n2\n00:00:03,000 --> 00:00:04,000\nWorld\nagain\n3\n00:00:05,000 --> 00:00:06,000\nEnd';
    expect(parseSubtitles(srt)).toEqual([
      { start: 1, end: 2, text: 'Hello' },
      { start: 3, end: 4, text: 'World\nagain' },
      { start: 5, end: 6, text: 'End' },
    ]);
  });

  it('reads times without milliseconds and keeps arrows in the text', () => {
    const srt = '1\n00:00:01 --> 00:00:03\nStep one --> step two\n\n2\n00:01:00 --> 00:01:02,5\nLater\n';
    expect(parseSubtitles(srt)).toEqual([
      { start: 1, end: 3, text: 'Step one --> step two' },
      { start: 60, end: 62.5, text: 'Later' },
    ]);
  });

  it('reads subtitle files saved as UTF-16 or Windows-1252', async () => {
    const srt = '1\r\n00:00:01,000 --> 00:00:02,000\r\nCafé déjà vu\r\n';
    const utf16 = (le, bom) => {
      const out = [];
      if (bom) out.push(...(le ? [0xff, 0xfe] : [0xfe, 0xff]));
      for (const ch of srt) out.push(...(le ? [ch.charCodeAt(0) & 255, ch.charCodeAt(0) >> 8] : [ch.charCodeAt(0) >> 8, ch.charCodeAt(0) & 255]));
      return new Uint8Array(out);
    };
    const want = [{ start: 1, end: 2, text: 'Café déjà vu' }];
    for (const bytes of [utf16(true, true), utf16(true, false), utf16(false, true), Uint8Array.from(srt, (c) => c.charCodeAt(0))]) {
      expect(parseSubtitles(await subtitleText(new Blob([bytes])))).toEqual(want);
    }
    expect(parseSubtitles(await subtitleText(new Blob([`\ufeff${srt}`])))).toEqual(want);
  });

  it('writes SubRip that parses back', () => {
    const cues = [{ start: 0, end: 1.234, text: 'First' }, { start: 3661.5, end: 3662, text: 'Second\nline' }, { start: 4000, end: 4001, text: '  ' }];
    const srt = toSrt(cues);
    expect(srt).toBe('1\n00:00:00,000 --> 00:00:01,234\nFirst\n\n2\n01:01:01,500 --> 01:01:02,000\nSecond\nline\n');
    expect(parseSubtitles(srt)).toEqual(cues.slice(0, 2));
  });

  it('strips markdown code fences and surrounding prose from Gemini responses', () => {
    const raw = [
      'Sure! Here is the transcription (example 00:00:01 --> 00:00:02):',
      '```srt',
      '1',
      '00:00:00,500 --> 00:00:02,800',
      'سلام، خوش آمدید!',
      '',
      '2',
      '00:00:03,000 --> 00:00:05,500',
      'Welcome to Sibcut video editor.',
      '```',
      'Hope this helps!',
    ].join('\n');
    expect(parseSubtitles(raw)).toEqual([
      { start: 0.5, end: 2.8, text: 'سلام، خوش آمدید!' },
      { start: 3, end: 5.5, text: 'Welcome to Sibcut video editor.' },
    ]);
    expect(parseSubtitles('Here is some plain chatter with no subtitles.')).toEqual([]);
  });
});

describe('buildCaptionClips', () => {
  it('makes non-overlapping caption text clips in microseconds', () => {
    const clips = buildCaptionClips([
      { start: 1, end: 2.2, text: 'b' },
      { start: 0, end: 1.5, text: 'a' },
      { start: 3, end: 3.05, text: 'short' },
      { start: 5, end: 6, text: '   ' },
    ], { presetId: 'yellow-caption', position: 'top' });
    expect(clips.map((c) => c.text)).toEqual(['a', 'b', 'short']);
    expect(clips[0].start).toBe(0);
    expect(clips[0].start + clips[0].duration).toBe(1_000_000);
    expect(clips[1].start).toBe(1_000_000);
    expect(clips[2].duration).toBe(400_000);
    for (const c of clips) {
      expect(c.type).toBe('text');
      expect(c.caption).toBe(true);
      expect(c.preset).toBe('yellow-caption');
      expect(c.style.color).toBe('#ffe14d');
      expect(c.transform.y).toBe(CAPTION_POSITIONS.top);
    }
  });

  it('shows cues that start together as one caption instead of a one-frame flash', () => {
    const clips = buildCaptionClips([
      { start: 1, end: 2, text: 'Speaker A' },
      { start: 1, end: 2.5, text: 'Speaker B says more' },
      { start: 3, end: 4, text: 'Next' },
    ], { lineChars: 12 });
    expect(clips.map((c) => [c.start / 1e6, c.duration / 1e6, c.text])).toEqual([[1, 1.5, 'Speaker A\nSpeaker B\nsays more'], [3, 1, 'Next']]);
  });

  it('applies an offset and wraps long lines', () => {
    const [c] = buildCaptionClips([{ start: 0, end: 1, text: 'one two three four' }], { offset: 2, lineChars: 8 });
    expect(c.start).toBe(2_000_000);
    expect(c.text).toBe('one two\nthree four');
    expect(c.preset).toBe('subtitle');
  });

  it('reads caption cues back from a project', () => {
    const p = createProject();
    const clips = buildCaptionClips([{ start: 0, end: 1, text: 'x' }, { start: 1, end: 2, text: 'y' }]);
    p.tracks.unshift({ id: 't1', kind: 'text', locked: false, hidden: false, muted: false, clips });
    expect(captionCues(p)).toEqual([{ start: 0, end: 1, text: 'x' }, { start: 1, end: 2, text: 'y' }]);
  });
  it('reads captions inside compound clips, where the compound shows them', () => {
    const p = createProject();
    const inner = buildCaptionClips([{ start: 0, end: 1, text: 'cut off' }, { start: 1, end: 2, text: 'one' }, { start: 2, end: 4, text: 'two' }]);
    const comp = makeClip('compound', { start: 10 * 1e6, in: 1e6, duration: 2.5 * 1e6, sequence: { tracks: [{ id: 'n1', kind: 'text', locked: false, hidden: false, muted: false, clips: inner }] } });
    p.tracks.unshift({ id: 't1', kind: 'video', locked: false, hidden: false, muted: false, clips: [comp] });
    expect(captionCues(p)).toEqual([{ start: 10, end: 11, text: 'one' }, { start: 11, end: 12.5, text: 'two' }]);
  });

  it('leaves captions that are turned off or on a hidden track out of the cues', () => {
    const p = createProject();
    const [a, b, c] = buildCaptionClips([{ start: 0, end: 1, text: 'shown' }, { start: 1, end: 2, text: 'off' }, { start: 2, end: 3, text: 'hidden' }]);
    b.disabled = true;
    p.tracks.unshift({ id: 't1', kind: 'text', locked: false, hidden: false, muted: false, clips: [a, b] });
    p.tracks.unshift({ id: 't2', kind: 'text', locked: false, hidden: true, muted: false, clips: [c] });
    expect(captionCues(p).map((x) => x.text)).toEqual(['shown']);
  });
});

describe('Generate captions in the Captions tab', () => {
  afterEach(() => {
    delete globalThis.puter;
    delete globalThis.__vsFakeTranscript;
    document.body.replaceChildren();
  });

  it.each([{ isComposing: true }, { keyCode: 229 }])('keeps composition Enter in the current caption (%j)', (composition) => {
    const p = createProject();
    p.tracks.unshift({ id: 'tc', kind: 'text', locked: false, hidden: false, muted: false, clips: buildCaptionClips([
      { start: 0, end: 1, text: 'First' }, { start: 1, end: 2, text: 'Second' },
    ]) });
    const store = new EditorStore(p);
    const ctx = { store, player: null, library: { backend: { kind: 'local' } }, account: {} };
    ctx.actions = createActions(ctx);
    const tab = captionsTab(ctx);
    document.body.append(tab.el);
    try {
      [...tab.el.querySelectorAll('.asset-cat')].find((b) => b.textContent === 'Captions').click();
      const [first, second] = tab.el.querySelectorAll('.cap-text');
      first.focus();
      const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...composition });
      first.dispatchEvent(event);
      expect(document.activeElement).toBe(first);
      expect(store.time).toBe(0);
      expect(event.defaultPrevented).toBe(false);
      first.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      expect(document.activeElement).toBe(second);
      expect(store.time).toBe(s(1));
    } finally {
      tab.el.querySelector('[data-cat="auto"]').click();
      tab.dispose?.();
    }
  });

  it('renders Auto-generate without Puter sign-in, exports 16 kHz mono .wav, and copies the Gemini prompt', async () => {
    setPref('captionOpts', {});
    const p = fixture();
    onMain(p, clip('video', 0, 6));
    const store = new EditorStore(p);
    const ctx = { store, player: null, library: { backend: { kind: 'local' } }, account: {} };
    ctx.actions = createActions(ctx);
    const tab = captionsTab(ctx);
    document.body.append(tab.el);

    expect(tab.el.textContent).not.toContain('Sign in to generate captions');
    const geminiLink = tab.el.querySelector('a[href="https://gemini.google.com/app"]');
    expect(geminiLink).toBeTruthy();

    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const copyBtn = [...tab.el.querySelectorAll('button')].find((b) => b.textContent.includes('Copy prompt'));
    expect(copyBtn).toBeTruthy();
    copyBtn.click();
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText.mock.calls[0][0]).toContain('.srt');

    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:wav-test');
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const exportBtn = [...tab.el.querySelectorAll('button')].find((b) => b.textContent.includes('Export audio'));
    expect(exportBtn).toBeTruthy();
    exportBtn.click();
    await vi.waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(1));
    expect(mixdown).toHaveBeenCalled();
    expect(tab.el.querySelector('.cap-parts')?.hidden ?? true).toBe(true);
    expect(tab.el.querySelector('.cap-part-field')?.hidden ?? true).toBe(true);
    const wavBlob = createObjectURL.mock.calls[0][0];
    expect(wavBlob).toBeInstanceOf(Blob);
    expect(wavBlob.type).toBe('audio/wav');
    const header = new Uint8Array(await wavBlob.slice(0, 44).arrayBuffer());
    expect(String.fromCharCode(...header.slice(0, 4))).toBe('RIFF');
    expect(new DataView(header.buffer).getUint32(24, true)).toBe(16000);
    expect(new DataView(header.buffer).getUint16(22, true)).toBe(1);

    createObjectURL.mockRestore();
    revokeObjectURL.mockRestore();
    clickSpy.mockRestore();
    tab.dispose?.();
  });

  it('pastes fenced Gemini SRT, respects Replace/Keep-both, locked tracks, look, and single-step undo', async () => {
    setPref('captionOpts', { preset: 'yellow-caption', position: 'top', captionStyle: 'word-pop' });
    const p = fixture();
    p.tracks.push({ id: 't-old', kind: 'text', locked: false, hidden: false, muted: false, clips: buildCaptionClips([{ start: 0, end: 1, text: 'Old caption' }]) });
    p.tracks.push({ id: 't-lock', kind: 'text', locked: true, hidden: false, muted: false, clips: buildCaptionClips([{ start: 0, end: 1, text: 'Locked caption' }]) });
    const store = new EditorStore(p);
    const ctx = { store, player: null, library: { backend: { kind: 'local' } }, account: {} };
    ctx.actions = createActions(ctx);
    const tab = captionsTab(ctx);
    document.body.append(tab.el);

    const ta = tab.el.querySelector('textarea.cap-paste');
    const applyBtn = [...tab.el.querySelectorAll('button')].find((b) => b.textContent.includes('Apply captions'));

    // Invalid/empty input shows error without mutating timeline or opening dialog
    ta.value = 'Just chatting, no SRT cues here.';
    applyBtn.click();
    await vi.waitFor(() => expect(document.body.textContent).toContain('No valid captions were found'));
    expect(document.querySelector('dialog[open]')).toBeNull();
    expect(store.history.undoStack).toHaveLength(0);

    // Valid fenced Gemini output with Farsi + English
    ta.value = 'Here are your captions:\n```srt\n1\n00:00:01,000 --> 00:00:03,000\nسلام دنیا\n\n2\n00:00:03,500 --> 00:00:05,000\nHello world\n```\nDone!';
    applyBtn.click();
    await vi.waitFor(() => expect(document.querySelector('dialog[open]')).not.toBeNull());
    [...document.querySelectorAll('dialog button')].find((b) => b.textContent === 'Replace').click();
    await vi.waitFor(() => expect(store.project.tracks.flatMap((t) => t.clips).filter((c) => c.caption).map((c) => c.text)).toEqual(['سلام دنیا', 'Hello world', 'Locked caption']));

    const added = store.project.tracks.flatMap((t) => t.clips).filter((c) => c.caption && c.text !== 'Locked caption');
    expect(added[0].transform.y).toBe(CAPTION_POSITIONS.top);
    expect(store.history.undoStack).toHaveLength(1);
    store.undo();
    expect(store.project.tracks.flatMap((t) => t.clips).filter((c) => c.caption).map((c) => c.text)).toEqual(['Old caption', 'Locked caption']);

    tab.dispose?.();
  });

  it('loads a dropped .srt file in Auto-generate', async () => {
    setPref('captionOpts', {});
    const p = fixture();
    const store = new EditorStore(p);
    const ctx = { store, player: null, library: { backend: { kind: 'local' } }, account: {} };
    ctx.actions = createActions(ctx);
    const tab = captionsTab(ctx);
    document.body.append(tab.el);

    const wrap = tab.el.querySelector('.cap-paste-wrap');
    const file = new File(['1\n00:00:00,000 --> 00:00:02,000\nDropped cue\n'], 'subs.srt', { type: 'application/x-subrip' });
    const drop = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(drop, 'dataTransfer', { value: { files: [file], types: ['Files'] } });
    wrap.dispatchEvent(drop);

    await vi.waitFor(() => expect(store.project.tracks.flatMap((t) => t.clips).filter((c) => c.caption).map((c) => c.text)).toEqual(['Dropped cue']));
    tab.dispose?.();
  });

  it('splits >10 min timelines at quiet boundaries into numbered parts, downloads each, and shifts pasted SRT by part offset', async () => {
    setPref('captionOpts', {});
    const sr = 16000;
    // 21 minutes of audio with quiet pauses near 595s and 1190s
    const longMix = new Float32Array(21 * 60 * sr).fill(0.4);
    longMix.fill(0, 595 * sr, 596 * sr);
    longMix.fill(0, 1190 * sr, 1191 * sr);
    const expectedPieces = splitForTranscription(longMix, sr);
    expect(expectedPieces.length).toBe(3);
    expect(expectedPieces[1].offset).toBeGreaterThan(594);
    expect(expectedPieces[1].offset).toBeLessThan(597);

    mixdown.mockResolvedValueOnce(longMix);

    const p = fixture();
    onMain(p, clip('video', 0, 1260));
    const store = new EditorStore(p);
    const ctx = { store, player: null, library: { backend: { kind: 'local' } }, account: {} };
    ctx.actions = createActions(ctx);
    const tab = captionsTab(ctx);
    document.body.append(tab.el);

    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:wav-part');
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    const exportBtn = [...tab.el.querySelectorAll('button')].find((b) => b.textContent.includes('Export audio'));
    exportBtn.click();

    await vi.waitFor(() => {
      const partsBox = tab.el.querySelector('.cap-parts');
      expect(partsBox).toBeTruthy();
      expect(partsBox.hidden).toBe(false);
    });

    const rows = [...tab.el.querySelectorAll('.cap-part-row')];
    expect(rows).toHaveLength(3);
    expect(rows[0].textContent).toContain('Part 1');
    expect(rows[0].textContent).toContain('0:00');
    expect(rows[1].textContent).toContain('Part 2');
    expect(rows[1].textContent).toContain('9:55');
    expect(rows[2].textContent).toContain('Part 3');

    // No auto-download burst on split; user downloads each part individually.
    expect(createObjectURL).not.toHaveBeenCalled();

    // Download Part 2 -> downloads valid 16kHz mono .wav and selects Part 2 for import
    rows[1].querySelector('button').click();
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    const part2Blob = createObjectURL.mock.calls[0][0];
    const header = new Uint8Array(await part2Blob.slice(0, 44).arrayBuffer());
    expect(String.fromCharCode(...header.slice(0, 4))).toBe('RIFF');
    expect(new DataView(header.buffer).getUint32(24, true)).toBe(16000);

    const partSelect = tab.el.querySelector('.cap-part-select');
    expect(partSelect).toBeTruthy();
    expect(partSelect.value).toBe('1');

    // Paste Part 2 SRT -> cue at 00:00:02,000 lands at (offset + 2)s on Timeline
    const ta = tab.el.querySelector('textarea.cap-paste');
    const applyBtn = [...tab.el.querySelectorAll('button')].find((b) => b.textContent.includes('Apply captions'));
    ta.value = '1\n00:00:02,000 --> 00:00:04,500\nPart two cue\n';
    applyBtn.click();

    await vi.waitFor(() => expect(store.project.tracks.flatMap((t) => t.clips).filter((c) => c.caption)).toHaveLength(1));
    const [added] = store.project.tracks.flatMap((t) => t.clips).filter((c) => c.caption);
    expect(added.text).toBe('Part two cue');
    expect(added.start).toBe(Math.round((expectedPieces[1].offset + 2) * 1_000_000));
    expect(added.duration).toBe(2_500_000);

    createObjectURL.mockRestore();
    revokeObjectURL.mockRestore();
    clickSpy.mockRestore();
    tab.dispose?.();
  });

  it('shifts dropped .srt files by the selected part offset and clears parts when the timeline changes', async () => {
    setPref('captionOpts', {});
    const sr = 16000;
    const longMix = new Float32Array(21 * 60 * sr).fill(0.4);
    longMix.fill(0, 595 * sr, 596 * sr);
    longMix.fill(0, 1190 * sr, 1191 * sr);
    const expectedPieces = splitForTranscription(longMix, sr);
    mixdown.mockResolvedValueOnce(longMix);

    const p = fixture();
    onMain(p, clip('video', 0, 1260));
    const store = new EditorStore(p);
    const ctx = { store, player: null, library: { backend: { kind: 'local' } }, account: {} };
    ctx.actions = createActions(ctx);
    const tab = captionsTab(ctx);
    document.body.append(tab.el);

    const exportBtn = [...tab.el.querySelectorAll('button')].find((b) => b.textContent.includes('Export audio'));
    exportBtn.click();
    await vi.waitFor(() => expect(tab.el.querySelector('.cap-parts').hidden).toBe(false));

    // Select Part 3 via the dropdown and drop a .srt file
    const partSelect = tab.el.querySelector('.cap-part-select');
    partSelect.value = '2';
    partSelect.dispatchEvent(new Event('change', { bubbles: true }));

    const wrap = tab.el.querySelector('.cap-paste-wrap');
    const file = new File(['1\n00:00:05,000 --> 00:00:07,000\nPart three cue\n'], 'part3.srt', { type: 'application/x-subrip' });
    const drop = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(drop, 'dataTransfer', { value: { files: [file], types: ['Files'] } });
    wrap.dispatchEvent(drop);

    await vi.waitFor(() => expect(store.project.tracks.flatMap((t) => t.clips).filter((c) => c.caption)).toHaveLength(1));
    const [added] = store.project.tracks.flatMap((t) => t.clips).filter((c) => c.caption);
    expect(added.start).toBe(Math.round((expectedPieces[2].offset + 5) * 1_000_000));

    // Switching to another project/timeline clears multi-part state
    store.load(fixture());
    expect(tab.el.querySelector('.cap-parts').hidden).toBe(true);
    expect(tab.el.querySelector('.cap-part-field').hidden).toBe(true);

    tab.dispose?.();
  });

  it('instructs Gemini to output word-by-word srt with English words kept in English inside a fenced srt code block', () => {
    expect(GEMINI_SRT_PROMPT).toMatch(/word by word/i);
    expect(GEMINI_SRT_PROMPT).not.toMatch(/non-overlapping/i);
    expect(GEMINI_SRT_PROMPT).toMatch(/English script/i);
    expect(GEMINI_SRT_PROMPT).toContain('```srt');
  });

  it('shows an error toast and leaves the timeline untouched when all parsed cues are dropped', async () => {
    setPref('captionOpts', {});
    document.querySelectorAll('.toast').forEach((t) => t.remove());
    buildCaptionClips.mockReturnValueOnce([]);

    const p = fixture();
    onMain(p, clip('video', 0, 10));
    const store = new EditorStore(p);
    const ctx = { store, player: null, library: { backend: { kind: 'local' } }, account: {} };
    ctx.actions = createActions(ctx);
    const tab = captionsTab(ctx);
    document.body.append(tab.el);

    const ta = tab.el.querySelector('textarea.cap-paste');
    const applyBtn = [...tab.el.querySelectorAll('button')].find((b) => b.textContent.includes('Apply captions'));
    const raw = '1\n00:00:01,000 --> 00:00:02,000\nDropped cue\n';
    ta.value = raw;
    applyBtn.click();

    await vi.waitFor(() => {
      const errors = [...document.querySelectorAll('.toast.error')];
      expect(errors.some((e) => e.textContent.includes('No valid timed captions were found.'))).toBe(true);
    });
    expect([...document.querySelectorAll('.toast.success')].some((t) => /Added 0|Imported 0/.test(t.textContent))).toBe(false);
    expect(store.project.tracks.flatMap((t) => t.clips).filter((c) => c.caption)).toHaveLength(0);
    expect(store.history.canUndo()).toBe(false);
    expect(ta.value).toBe(raw);

    document.querySelectorAll('.toast').forEach((t) => t.remove());
    tab.dispose?.();
  });

  it('cancels an active mixdown export job when switching to another Captions sub-tab', async () => {
    setPref('captionOpts', {});
    document.querySelectorAll('.toast').forEach((t) => t.remove());

    let resolveMix = null;
    let mixSignal = null;
    mixdown.mockImplementationOnce(async (_proj, _lib, opts = {}) => {
      mixSignal = opts.signal;
      return new Promise((r) => { resolveMix = r; });
    });

    const p = fixture();
    onMain(p, clip('video', 0, 10));
    const store = new EditorStore(p);
    const ctx = { store, player: null, library: { backend: { kind: 'local' } }, account: {} };
    ctx.actions = createActions(ctx);
    const tab = captionsTab(ctx);
    document.body.append(tab.el);

    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:wav');
    const exportBtn = [...tab.el.querySelectorAll('button')].find((b) => b.textContent.includes('Export audio'));
    exportBtn.click();

    await vi.waitFor(() => expect(mixSignal).toBeTruthy());
    expect(mixSignal.aborted).toBe(false);
    expect(exportBtn.disabled).toBe(true);

    // Switch to another sub-tab inside Captions
    [...tab.el.querySelectorAll('.asset-cat')].find((b) => b.textContent === 'Styles').click();
    expect(mixSignal.aborted).toBe(true);

    // Late mixdown resolution must not trigger a download or toast
    resolveMix(new Float32Array(16000));
    await new Promise((r) => setTimeout(r, 10));
    expect(createObjectURL).not.toHaveBeenCalled();
    expect([...document.querySelectorAll('.toast.success')].filter((t) => t.textContent.includes('Audio exported'))).toHaveLength(0);

    // Switching back to Generate shows controls ready for a new job
    [...tab.el.querySelectorAll('.asset-cat')].find((b) => b.textContent === 'Generate').click();
    const generateBtn = [...tab.el.querySelectorAll('button')].find((b) => b.textContent.includes('Export audio'));
    expect(generateBtn.disabled).toBe(false);
    expect(tab.el.querySelector('.cap-progress').hidden).toBe(true);

    createObjectURL.mockRestore();
    document.querySelectorAll('.toast').forEach((t) => t.remove());
    tab.dispose?.();
  });
});

describe('Transcript in the Captions tab', () => {
  afterEach(() => {
    delete globalThis.puter;
    delete globalThis.__vsFakeTranscript;
    document.body.replaceChildren();
  });

  it('keeps words on their media after a timeline edit', async () => {
    setPref('captionOpts', {});
    globalThis.puter = { ai: {} };
    globalThis.__vsFakeTranscript = async () => [W('Hello', 0.5, 1), W('there', 4.5, 5)];
    const p = fixture();
    const [first] = onMain(p, clip('video', 0, 4), clip('video', 4, 4, { in: s(4) }));
    const store = new EditorStore(p);
    const ctx = { store, player: null, library: { backend: { kind: 'puter' } }, account: {} };
    ctx.actions = createActions(ctx);
    const tab = captionsTab(ctx);
    document.body.append(tab.el);
    [...tab.el.querySelectorAll('.asset-cat')].find((b) => b.textContent === 'Transcript').click();
    [...tab.el.querySelectorAll('button')].find((b) => b.textContent === 'Transcribe').click();
    await vi.waitFor(() => expect(tab.el.querySelectorAll('.tr-word')).toHaveLength(2));
    store.select(first.id);
    ctx.actions.deleteSelected();
    const words = [...tab.el.querySelectorAll('.tr-word')];
    expect(words.map((w) => w.textContent)).toEqual(['there']);
    words[0].dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1 }));
    words[0].dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1 }));
    expect(store.time).toBe(s(0.5));
    tab.dispose?.();
  });
});

describe('Translate captions', () => {
  afterEach(() => {
    delete globalThis.puter;
    document.body.replaceChildren();
  });

  it('stops translating when the dialog is canceled or closed', async () => {
    for (const how of ['cancel', 'escape', 'x', 'backdrop']) {
      document.body.replaceChildren();
      let reply = null;
      globalThis.puter = { ai: { chat: () => new Promise((r) => (reply = r)) } };
      const p = createProject();
      p.tracks.unshift({ id: 'tc', kind: 'text', locked: false, hidden: false, muted: false, clips: buildCaptionClips([{ start: 0, end: 1, text: 'Hello' }]) });
      const store = new EditorStore(p);
      const ctx = { store, player: null, library: { backend: { kind: 'puter' } }, account: {} };
      ctx.actions = createActions(ctx);
      const tab = captionsTab(ctx);
      document.body.append(tab.el);
      [...tab.el.querySelectorAll('.asset-cat')].find((b) => b.textContent === 'Captions').click();
      [...tab.el.querySelectorAll('button')].find((b) => b.textContent.trim() === 'AI').click();
      [...document.querySelectorAll('.menu [role^=menuitem]')].find((b) => b.textContent.includes('Translate')).click();
      const d = document.querySelector('dialog');
      [...d.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Translate').click();
      await vi.waitFor(() => expect(reply).toBeTypeOf('function'));
      if (how === 'cancel') [...d.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Cancel').click();
      else if (how === 'escape') d.dispatchEvent(new Event('cancel', { cancelable: true }));
      else if (how === 'x') d.querySelector('.dialog-close').click();
      else d.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      expect(d.isConnected).toBe(false);
      reply('["Hola"]');
      await new Promise((r) => setTimeout(r, 10));
      expect(store.project.tracks.flatMap((t) => t.clips).map((c) => c.text)).toEqual(['Hello']);
      expect(store.history.canUndo(), how).toBe(false);
      tab.dispose?.();
    }
  });
});

describe('Farsi / RTL captions', () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it('handles Persian punctuation in groupWords and preserves ZWNJ when wrapping', () => {
    const words = [W('سلام', 0, 0.2), W('،', 0.2, 0.2), W('خوبی', 0.3, 0.5), W('؟', 0.5, 0.5), W('بله', 0.8, 1.0)];
    expect(groupWords(words, { maxWords: 6 }).map((c) => c.text)).toEqual(['سلام، خوبی؟', 'بله']);
    expect(wrapCaption('من می‌خواهم یک ویدیو بسازم', 14)).toBe('من می‌خواهم یک\nویدیو بسازم');
  });

  it('sets dir="rtl" on Persian and mixed Farsi-English caption rows and keeps pure English ltr', () => {
    const p = createProject();
    p.tracks.unshift({
      id: 'tc',
      kind: 'text',
      locked: false,
      hidden: false,
      muted: false,
      clips: buildCaptionClips([
        { start: 0, end: 1, text: 'Hello world!' },
        { start: 1, end: 2, text: 'سلام دنیا!' },
        { start: 2, end: 3, text: 'AI در فارسی؟' },
      ]),
    });
    const store = new EditorStore(p);
    const ctx = { store, player: null, library: { backend: { kind: 'puter' } }, account: {} };
    ctx.actions = createActions(ctx);
    const tab = captionsTab(ctx);
    document.body.append(tab.el);
    [...tab.el.querySelectorAll('.asset-cat')].find((b) => b.textContent === 'Captions').click();

    const boxes = [...tab.el.querySelectorAll('.cap-text')];
    expect(boxes.map((b) => b.dir)).toEqual(['ltr', 'rtl', 'rtl']);

    boxes[0].value = 'سلام!';
    boxes[0].dispatchEvent(new Event('input', { bubbles: true }));
    expect(boxes[0].dir).toBe('rtl');
    tab.dispose?.();
  });

  it('removes Caption files tab, supports font/size/words-per-caption before Apply, and copies audio to desktop clipboard', async () => {
    setPref('captionOpts', {});
    const copyFile = vi.fn(async () => ({ ok: true, filePath: 'C:\\temp\\audio.wav' }));
    const prevDesktop = window.sibcutDesktop;
    window.sibcutDesktop = { isDesktop: true, clipboard: { copyFile } };
    try {
      const p = fixture();
      onMain(p, clip('video', 0, 6));
      const store = new EditorStore(p);
      const ctx = { store, player: null, library: { backend: { kind: 'local' }, mediaBlob: async () => new Blob([new Uint8Array(100)]) }, account: {} };
      ctx.actions = createActions(ctx);
      const tab = captionsTab(ctx);
      document.body.append(tab.el);
      tab.el.querySelector('[data-cat=auto]')?.click();

      expect(tab.el.querySelector('[data-cat=files]')).toBeNull();
      expect([...tab.el.querySelectorAll('.asset-cat')].some((b) => b.textContent === 'Caption files')).toBe(false);

      const copyAudioBtn = [...tab.el.querySelectorAll('button')].find((b) => b.textContent.includes('Copy audio'));
      expect(copyAudioBtn).toBeTruthy();
      copyAudioBtn.click();
      await vi.waitFor(() => expect(copyFile).toHaveBeenCalledTimes(1));
      expect(copyFile.mock.calls[0][0].fileName).toMatch(/-audio\.wav$/);

      const selects = [...tab.el.querySelectorAll('select.select')];
      const fontSelect = selects.find((s) => [...s.options].some((o) => o.value === 'Poppins'));
      expect(fontSelect).toBeTruthy();
      fontSelect.value = 'Poppins';
      fontSelect.dispatchEvent(new Event('change', { bubbles: true }));

      const numInputs = [...tab.el.querySelectorAll('input[type=range]')];
      const sizeInput = numInputs.find((i) => Number(i.max) === 200);
      const wordsInput = numInputs.find((i) => Number(i.max) === 8);
      expect(sizeInput).toBeTruthy();
      expect(wordsInput).toBeTruthy();

      sizeInput.value = '42';
      sizeInput.dispatchEvent(new Event('input', { bubbles: true }));
      wordsInput.value = '1';
      wordsInput.dispatchEvent(new Event('input', { bubbles: true }));

      const ta = tab.el.querySelector('textarea.cap-paste');
      ta.value = '```srt\n1\n00:00:00,000 --> 00:00:00,500\nسلام\n\n2\n00:00:00,500 --> 00:00:01,000\nدنیا\n```';
      const applyBtn = [...tab.el.querySelectorAll('button')].find((b) => b.textContent.includes('Apply captions'));
      applyBtn.click();

      await vi.waitFor(() => expect(store.project.tracks.flatMap((t) => t.clips).filter((c) => c.caption)).toHaveLength(2));
      const added = store.project.tracks.flatMap((t) => t.clips).filter((c) => c.caption);
      expect(added.map((c) => c.text)).toEqual(['سلام', 'دنیا']);
      expect(added[0].style.font).toBe('Poppins');
      expect(added[0].style.size).toBe(42);
      expect(added[1].style.font).toBe('Poppins');
      expect(added[1].style.size).toBe(42);

      // Multi-clip inspector lets user change Font and Font size together after Apply
      store.select([added[0].id, added[1].id]);
      const multi = multiView({ store, actions: ctx.actions });
      document.body.append(multi.el);
      const multiFont = [...multi.el.querySelectorAll('select.select')].find((s) => [...s.options].some((o) => o.value === 'Inter'));
      const multiSize = [...multi.el.querySelectorAll('input[type=range]')].find((i) => Number(i.max) === 200);
      expect(multiFont).toBeTruthy();
      expect(multiSize).toBeTruthy();
      multiFont.value = 'Inter';
      multiFont.dispatchEvent(new Event('change', { bubbles: true }));
      multiSize.value = '60';
      multiSize.dispatchEvent(new Event('input', { bubbles: true }));
      expect(added[0].style.font).toBe('Inter');
      expect(added[1].style.font).toBe('Inter');
      expect(added[0].style.size).toBe(60);
      expect(added[1].style.size).toBe(60);

      // Close subtitle gaps pulls later captions backward to stick to earlier ones without changing durations
      const gapBtn = [...multi.el.querySelectorAll('button')].find((b) => b.textContent === 'Close subtitle gaps');
      expect(gapBtn).toBeTruthy();
      const dur0 = added[0].duration;
      const dur1 = added[1].duration;
      store.update('Shift', () => { added[1].start = added[0].start + added[0].duration + 400_000; });
      gapBtn.click();
      expect(added[0].duration).toBe(dur0);
      expect(added[1].duration).toBe(dur1);
      expect(added[1].start).toBe(added[0].start + added[0].duration);

      multi.scope.dispose();
      tab.dispose?.();
    } finally {
      if (prevDesktop === undefined) delete window.sibcutDesktop;
      else window.sibcutDesktop = prevDesktop;
    }
  });

  it('never falls back to download in Desktop Shell if clipboard copy fails', async () => {
    setPref('captionOpts', {});
    document.querySelectorAll('.toast').forEach((t) => t.remove());
    const copyFile = vi.fn(async () => ({ ok: false }));
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock');
    const prevDesktop = window.sibcutDesktop;
    window.sibcutDesktop = { isDesktop: true, clipboard: { copyFile } };
    try {
      const p = fixture();
      onMain(p, clip('video', 0, 6));
      const store = new EditorStore(p);
      const ctx = { store, player: null, library: { backend: { kind: 'local' } }, account: {} };
      ctx.actions = createActions(ctx);
      const tab = captionsTab(ctx);
      document.body.append(tab.el);
      tab.el.querySelector('[data-cat=auto]')?.click();

      const copyAudioBtn = [...tab.el.querySelectorAll('button')].find((b) => b.textContent.includes('Copy audio'));
      copyAudioBtn.click();
      await vi.waitFor(() => expect(copyFile).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(document.body.textContent).toContain("Couldn't copy audio"));
      expect(createObjectURL).not.toHaveBeenCalled();
      tab.dispose?.();
    } finally {
      createObjectURL.mockRestore();
      if (prevDesktop === undefined) delete window.sibcutDesktop;
      else window.sibcutDesktop = prevDesktop;
    }
  });
});
