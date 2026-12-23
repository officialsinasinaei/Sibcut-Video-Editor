import { describe, it, expect, vi, afterEach } from 'vitest';
import { EditorStore } from '../src/model/store.js';
import { anchorWords, transcriptWords } from '../src/media/transcript.js';
import { closeMenus } from '../src/ui/menu.js';
import { fixture, clip, onMain, s } from './helpers.js';

vi.mock('../src/media/transcribe.js', async (orig) => {
  const mod = await orig();
  return { ...mod, mixdown: vi.fn(async () => new Float32Array(1600)) };
});

import { mixdown } from '../src/media/transcribe.js';
import { transcriptPanel } from '../src/ui/panels/transcript.js';

const panels = [];
const tick = () => new Promise((r) => setTimeout(r, 0));

function setup() {
  const p = fixture();
  onMain(p, clip('video', 0, 4));
  p.transcript = {
    language: 'en',
    words: anchorWords(p, [
      { text: 'Original', start: s(0.5), end: s(0.9) },
      { text: 'words', start: s(1), end: s(1.4) },
    ]),
  };
  const store = new EditorStore(p);
  const panel = transcriptPanel({ store, player: null, library: {} }, { scope: 'all', language: 'en' }, () => {});
  panels.push(panel);
  document.body.append(panel.el);
  return { store, panel };
}

function clickMore(panel, label) {
  panel.el.querySelector('[aria-label="More transcript options"]').click();
  const item = [...document.querySelectorAll('.menu [role="menuitem"]')].find((b) => b.textContent.includes(label));
  item.click();
}

afterEach(() => {
  closeMenus();
  delete globalThis.__vsFakeTranscript;
  panels.splice(0).forEach((p) => p.dispose());
  document.querySelector('.toasts')?.replaceChildren();
  document.body.replaceChildren();
  vi.clearAllMocks();
});

describe('transcript actions', () => {
  it('preserves existing transcript when Transcribe again is unavailable', async () => {
    const { store, panel } = setup();
    clickMore(panel, 'Transcribe again');
    await tick();
    expect(transcriptWords(store.project).map((w) => w.text)).toEqual(['Original', 'words']);
    expect(mixdown).not.toHaveBeenCalled();
    expect([...document.querySelectorAll('.toast.error')].at(-1)?.textContent).toContain('not available');
  });

  it('preserves existing transcript when Transcribe again fails or returns no speech', async () => {
    const { store, panel } = setup();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    globalThis.__vsFakeTranscript = vi.fn().mockRejectedValueOnce(new Error('Model crashed'));
    clickMore(panel, 'Transcribe again');
    await tick();
    expect(transcriptWords(store.project).map((w) => w.text)).toEqual(['Original', 'words']);
    expect([...document.querySelectorAll('.toast.error')].at(-1)?.textContent).toContain('Model crashed');

    globalThis.__vsFakeTranscript = vi.fn().mockResolvedValueOnce([]);
    clickMore(panel, 'Transcribe again');
    await tick();
    expect(transcriptWords(store.project).map((w) => w.text)).toEqual(['Original', 'words']);
    expect([...document.querySelectorAll('.toast.info')].at(-1)?.textContent).toContain('No speech was found');
  });

  it('preserves existing transcript when canceled and replaces it only on success', async () => {
    const { store, panel } = setup();
    let finish;
    globalThis.__vsFakeTranscript = vi.fn(() => new Promise((r) => { finish = r; }));
    clickMore(panel, 'Transcribe again');
    await tick();
    expect(transcriptWords(store.project).map((w) => w.text)).toEqual(['Original', 'words']);
    const cancelBtn = [...document.querySelectorAll('.toast:not(.leaving) .toast-action')].find((b) => b.textContent === 'Cancel');
    expect(cancelBtn).toBeTruthy();
    cancelBtn.click();
    finish([{ text: 'Late', start: 0.5, end: 1 }]);
    await tick();
    expect(transcriptWords(store.project).map((w) => w.text)).toEqual(['Original', 'words']);

    globalThis.__vsFakeTranscript = vi.fn().mockResolvedValueOnce([
      { text: 'Updated', start: 0.5, end: 0.9 },
      { text: 'transcript', start: 1, end: 1.5 },
    ]);
    clickMore(panel, 'Transcribe again');
    await tick();
    expect(transcriptWords(store.project).map((w) => w.text)).toEqual(['Updated', 'transcript']);
  });

  it('shows an error toast when Copy text fails or clipboard is unavailable', async () => {
    const { panel } = setup();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    try {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: vi.fn().mockRejectedValueOnce(new Error('Permission denied')) },
      });
      clickMore(panel, 'Copy text');
      await tick();
      expect([...document.querySelectorAll('.toast.error')].at(-1)?.textContent).toContain("Couldn't copy");

      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
      clickMore(panel, 'Copy text');
      await tick();
      expect([...document.querySelectorAll('.toast.error')].length).toBeGreaterThanOrEqual(2);
    } finally {
      if (original) Object.defineProperty(navigator, 'clipboard', original);
      else delete navigator.clipboard;
    }
  });
});
