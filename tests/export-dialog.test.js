import { describe, it, expect, beforeEach, vi } from 'vitest';
import { US } from '../src/lib/time.js';
import { createProject, makeClip } from '../src/model/project.js';
import { prefs, setPref } from '../src/ui/prefs.js';

vi.mock('../src/engine/exporter.js', async (orig) => {
  const real = await orig();
  return {
    ...real,
    detectCapabilities: vi.fn(async () => ({ video: ['avc', 'vp9'], audio: ['aac', 'opus'], audioFormats: ['wav', 'm4a', 'ogg'] })),
    renderStill: vi.fn(async () => null),
    renderFrames: vi.fn(real.renderFrames),
    exportProject: vi.fn(real.exportProject),
  };
});

vi.mock('../src/engine/hybrid-exporter.js', async (orig) => {
  const real = await orig();
  return {
    ...real,
    exportHybrid: vi.fn(real.exportHybrid),
  };
});

vi.mock('../src/engine/ffmpeg-exporter.js', async (orig) => {
  const real = await orig();
  return {
    ...real,
    isNativeFfmpegAvailable: vi.fn(real.isNativeFfmpegAvailable),
    detectFfmpegCapabilities: vi.fn(real.detectFfmpegCapabilities),
    exportWithFfmpeg: vi.fn(real.exportWithFfmpeg),
  };
});

const { openExportDialog } = await import('../src/ui/export-dialog.js');
const { exportProject, detectCapabilities, renderFrames, renderStill } = await import('../src/engine/exporter.js');
const { exportHybrid } = await import('../src/engine/hybrid-exporter.js');
const { isNativeFfmpegAvailable, detectFfmpegCapabilities, exportWithFfmpeg } = await import('../src/engine/ffmpeg-exporter.js');

function ctxWith(project) {
  return { store: { project, time: 0 }, library: { backend: { kind: 'opfs' } }, account: { user: null } };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
});

describe('export dialog', () => {
  it('cancels the settings preview when closed and discards a late bitmap', async () => {
    let finish;
    renderStill.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage });
    const p = createProject();
    p.tracks[0].clips.push(makeClip('text', { text: 'Preview', duration: US }));
    const d = openExportDialog(ctxWith(p));
    const bitmap = { width: 64, height: 36, close: vi.fn() };
    try {
      const options = renderStill.mock.lastCall[3];
      d.close();
      expect(options.signal?.aborted).toBe(true);
      finish(bitmap);
      await flush();
      expect(drawImage).not.toHaveBeenCalled();
      expect(bitmap.close).toHaveBeenCalledTimes(1);
    } finally {
      finish?.(bitmap);
      await flush();
      d.close();
      vi.restoreAllMocks();
    }
  });

  it('rechecks codecs after changing frame rate before allowing video export', async () => {
    const p = createProject();
    p.settings.fps = 30;
    p.tracks[0].clips.push(makeClip('text', { text: 'Frame rate check', duration: US }));
    const d = openExportDialog(ctxWith(p));
    try {
      await flush();
      const btn = [...d.el.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Export');
      const fps = [...d.el.querySelectorAll('select')].find((s) => [...s.options].some((o) => o.textContent === '60 fps'));
      let answer;
      detectCapabilities.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
      fps.value = '60';
      fps.dispatchEvent(new Event('change'));
      expect(detectCapabilities).toHaveBeenLastCalledWith(expect.objectContaining({ fps: 60 }));
      expect(btn.disabled).toBe(true);
      expect(d.el.querySelector('.export-codec-note').textContent).toMatch(/checking/i);
      answer({ video: ['vp9'], audio: ['opus'], audioFormats: ['wav', 'ogg'] });
      await flush();
      const codec = [...d.el.querySelectorAll('select')].find((s) => [...s.options].some((o) => o.value === 'vp9'));
      expect([...codec.options].map((o) => o.value)).toEqual(['vp9']);
      expect(codec.value).toBe('vp9');
      expect(btn.disabled).toBe(false);
    } finally {
      detectCapabilities.mockImplementation(async () => ({ video: ['avc', 'vp9'], audio: ['aac', 'opus'], audioFormats: ['wav', 'm4a', 'ogg'] }));
      d.close();
    }
  });

  it('waits for the latest resolution check while allowing outputs that need no video encoder', async () => {
    const answers = [];
    detectCapabilities.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
    const p = createProject();
    p.tracks[0].clips.push(makeClip('text', { text: 'Resolution check', duration: US }));
    const d = openExportDialog(ctxWith(p));
    try {
      const btn = [...d.el.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Export');
      expect(btn.disabled).toBe(true);
      const resolution = [...d.el.querySelectorAll('select')].find((s) => [...s.options].some((o) => o.textContent === '720p'));
      resolution.value = '720';
      resolution.dispatchEvent(new Event('change'));
      answers[0]({ video: ['avc'], audio: ['aac'], audioFormats: ['wav'] });
      await flush();
      expect(btn.disabled).toBe(true);
      const check = (title) => [...d.el.querySelectorAll('.export-section')].find((s) => s.querySelector('.export-section-title').textContent === title).querySelector('.export-check');
      check('Video file').click();
      check('Animated GIF').click();
      expect(btn.disabled).toBe(false);
      check('Video file').click();
      expect(btn.disabled).toBe(true);
      answers[1]({ video: [], audio: ['aac'], audioFormats: ['wav'] });
      await flush();
      expect(btn.disabled).toBe(true);
      expect(d.el.querySelector('.export-codec-note').textContent).toMatch(/cannot encode video/);
      resolution.value = '480';
      resolution.dispatchEvent(new Event('change'));
      answers[2]({ video: ['avc'], audio: ['aac'], audioFormats: ['wav'] });
      await flush();
      expect(btn.disabled).toBe(false);
    } finally {
      detectCapabilities.mockImplementation(async () => ({ video: ['avc', 'vp9'], audio: ['aac', 'opus'], audioFormats: ['wav', 'm4a', 'ogg'] }));
      d.close();
    }
  });

  it('warns and holds Export when the format cannot carry sound in this browser', async () => {
    detectCapabilities.mockResolvedValueOnce({ video: ['avc', 'vp9'], audio: ['opus'], audioFormats: ['wav', 'ogg'] });
    const p = createProject({ name: 'Trip' });
    p.tracks[0].clips.push(makeClip('video', { assetId: 'v', duration: 2 * US }));
    p.assets.v = { id: 'v', kind: 'video', width: 100, height: 100, duration: 2 * US, hasAudio: true };
    const d = openExportDialog(ctxWith(p));
    await flush();
    const format = [...d.el.querySelectorAll('select')].find((x) => [...x.options].some((o) => o.value === 'mov'));
    const exportBtn = [...d.el.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Export');
    const note = d.el.querySelector('.export-codec-note');
    expect(exportBtn.disabled).toBe(false);
    format.value = 'mov';
    format.dispatchEvent(new Event('change'));
    expect(note.textContent).toMatch(/cannot encode sound for MOV/);
    expect(exportBtn.disabled).toBe(true);
    // Without sound, MOV is fine.
    d.el.querySelector('button.switch').click();
    expect(note.textContent).not.toMatch(/cannot encode sound/);
    expect(exportBtn.disabled).toBe(false);
    d.close();
  });

  it("starts at the timeline's frame rate, keeping a rate picked for it this session", async () => {
    const { setPref } = await import('../src/ui/prefs.js');
    setPref('exportSettings', { fps: 30, resolution: 720 });
    const make = (fps) => {
      const p = createProject({ name: 'Trip' });
      p.settings.fps = fps;
      p.tracks[0].clips.push(makeClip('image', { assetId: 'a', duration: 2 * US }));
      p.assets.a = { id: 'a', kind: 'image', width: 100, height: 100 };
      return p;
    };
    const fpsSelect = (d) => [...d.el.querySelectorAll('select')].find((x) => [...x.options].some((o) => o.textContent === '25 fps'));
    const resSelect = (d) => [...d.el.querySelectorAll('select')].find((x) => [...x.options].some((o) => o.textContent === '720p'));
    const pal = make(25);
    let d = openExportDialog(ctxWith(pal));
    await flush();
    let sel = fpsSelect(d);
    expect(sel.value).toBe('25');
    sel.value = '50';
    sel.dispatchEvent(new Event('change'));
    d.close();
    d = openExportDialog(ctxWith(pal));
    await flush();
    expect(fpsSelect(d).value).toBe('50');
    d.close();
    d = openExportDialog(ctxWith(make(24)));
    await flush();
    expect(fpsSelect(d).value).toBe('24');
    // Other choices are still remembered.
    expect(resSelect(d).value).toBe('720');
    d.close();
    setPref('exportSettings', null);
  });

  it.each([
    { gif: true, captions: false, title: 'Animated GIF' },
    { gif: false, captions: true, title: 'Captions file (.srt)' },
  ])('preserves a saved $title-only export without enabling video', async ({ gif, captions, title }) => {
    const { setPref } = await import('../src/ui/prefs.js');
    setPref('exportSettings', { video: false, audio: false, gif, captions });
    const p = createProject({ name: 'Captions' });
    p.tracks.unshift({ id: 'tt', kind: 'text', clips: [makeClip('text', { text: 'Hi', caption: true, duration: US })] });
    const d = openExportDialog(ctxWith(p));
    try {
      await flush();
      const check = (label) => [...d.el.querySelectorAll('.export-section')].find((x) => x.querySelector('.export-section-title').textContent === label).querySelector('.export-check');
      expect(check('Video file').checked).toBe(false);
      expect(check('Audio file').checked).toBe(false);
      expect(check(title).checked).toBe(true);
      expect([...d.el.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Export').disabled).toBe(false);
    } finally {
      d.close();
      setPref('exportSettings', null);
    }
  });

  it('defaults to video when saved captions-only output is unavailable', async () => {
    const { setPref } = await import('../src/ui/prefs.js');
    setPref('exportSettings', { video: false, audio: false, gif: false, captions: true });
    const p = createProject();
    p.tracks[0].clips.push(makeClip('image', { assetId: 'a', duration: US }));
    p.assets.a = { id: 'a', kind: 'image', width: 100, height: 100 };
    const d = openExportDialog(ctxWith(p));
    try {
      await flush();
      expect(d.el.querySelector('.export-check').checked).toBe(true);
      expect([...d.el.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Export').disabled).toBe(false);
    } finally {
      d.close();
      setPref('exportSettings', null);
    }
  });

  it('labels every control and lists only encodable codecs', async () => {
    const p = createProject({ name: 'Trip' });
    p.tracks[0].clips.push(makeClip('image', { assetId: 'a', duration: 2 * US }));
    p.assets.a = { id: 'a', kind: 'image', width: 100, height: 100 };
    const d = openExportDialog(ctxWith(p));
    await flush();
    const el = d.el;
    for (const c of el.querySelectorAll('input, select, button')) {
      const labelled = c.getAttribute('aria-label') || c.getAttribute('aria-labelledby') || (c.id && el.querySelector(`label[for="${c.id}"]`)) || c.textContent.trim();
      expect(labelled, c.outerHTML).toBeTruthy();
    }
    const selects = [...el.querySelectorAll('select')];
    const codec = selects.find((s) => [...s.options].some((o) => o.value === 'avc'));
    expect([...codec.options].map((o) => o.value)).toEqual(['avc', 'vp9']);
    expect(el.querySelector('input[type=text]').value).toBe('Trip');
    expect(el.textContent).toMatch(/Length 00:02/);
    // Picking VP9 moves the format to WebM.
    codec.value = 'vp9';
    codec.dispatchEvent(new Event('change'));
    const format = selects.find((s) => [...s.options].some((o) => o.value === 'webm'));
    expect(format.value).toBe('webm');
    d.close();
  });

  it('disables Export for an empty timeline and when nothing is checked', async () => {
    const d = openExportDialog(ctxWith(createProject()));
    await flush();
    const btn = [...d.el.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Export');
    expect(btn.disabled).toBe(true);
    d.close();
    const p = createProject();
    p.tracks[0].clips.push(makeClip('image', { assetId: 'a', duration: US }));
    p.assets.a = { id: 'a', kind: 'image', width: 100, height: 100 };
    const d2 = openExportDialog(ctxWith(p));
    await flush();
    const btn2 = [...d2.el.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Export');
    expect(btn2.disabled).toBe(false);
    d2.el.querySelector('.export-check').click(); // uncheck Video, Audio is off too
    expect(btn2.disabled).toBe(true);
    d2.close();
  });

  it('offers the captions file only when the part being exported has captions', async () => {
    const p = createProject({ name: 'Trip' });
    const a = makeClip('image', { assetId: 'a', duration: 2 * US });
    const b = makeClip('image', { assetId: 'a', start: 2 * US, duration: 2 * US });
    p.tracks[0].clips.push(a, b);
    p.tracks.unshift({ id: 'tt', kind: 'text', locked: false, hidden: false, muted: false, clips: [makeClip('text', { text: 'Hi', caption: true, duration: US })] });
    p.assets.a = { id: 'a', kind: 'image', width: 100, height: 100 };
    const ctx = ctxWith(p);
    ctx.store.selectedIds = [b.id];
    const d = openExportDialog(ctx);
    await flush();
    const caps = [...d.el.querySelectorAll('.export-section')].find((x) => x.textContent.includes('Captions file'));
    const scope = [...d.el.querySelectorAll('select')].find((x) => [...x.options].some((o) => o.value === 'selection'));
    expect(scope.value).toBe('all');
    expect(caps.hidden).toBe(false);
    scope.value = 'selection';
    scope.dispatchEvent(new Event('change'));
    expect(caps.hidden).toBe(true);
    // Only the captions file checked: nothing is left to export for the selected clip.
    const check = (title) => [...d.el.querySelectorAll('.export-section')].find((x) => x.querySelector('.export-section-title').textContent === title).querySelector('.export-check');
    if (check('Video file').checked) check('Video file').click();
    scope.value = 'all';
    scope.dispatchEvent(new Event('change'));
    if (!check('Captions file (.srt)').checked) check('Captions file (.srt)').click();
    const exportBtn = [...d.el.querySelectorAll('button')].find((x) => x.textContent.trim() === 'Export');
    expect(exportBtn.disabled).toBe(false);
    scope.value = 'selection';
    scope.dispatchEvent(new Event('change'));
    expect(exportBtn.disabled).toBe(true);
    d.close();
  });

  it('starts on the whole timeline even when an older version remembered a selection export', async () => {
    const p = createProject({ name: 'Trip' });
    const a = makeClip('image', { assetId: 'a', duration: 2 * US });
    const b = makeClip('image', { assetId: 'a', start: 2 * US, duration: 2 * US });
    p.tracks[0].clips.push(a, b);
    p.assets.a = { id: 'a', kind: 'image', width: 100, height: 100 };
    setPref('exportSettings', { ...(prefs().exportSettings || {}), scope: 'selection' });
    const ctx = ctxWith(p);
    ctx.store.selectedIds = [b.id];
    const d = openExportDialog(ctx);
    await flush();
    const scope = [...d.el.querySelectorAll('select')].find((x) => [...x.options].some((o) => o.value === 'selection'));
    expect(scope.value).toBe('all');
    d.close();
    setPref('exportSettings', null);
  });

  it('holds Export and explains when a WAV would be too long for its format', async () => {
    const p = createProject({ name: 'Trip' });
    p.tracks[0].clips.push(makeClip('image', { assetId: 'a', duration: 7 * 3600 * US }));
    p.assets.a = { id: 'a', kind: 'image', width: 100, height: 100 };
    const d = openExportDialog(ctxWith(p));
    await flush();
    const check = (title) => [...d.el.querySelectorAll('.export-section')].find((x) => x.querySelector('.export-section-title').textContent === title).querySelector('.export-check');
    const exportBtn = [...d.el.querySelectorAll('button')].find((x) => x.textContent.trim() === 'Export');
    if (!check('Audio file').checked) check('Audio file').click();
    expect(exportBtn.disabled).toBe(true);
    expect(d.el.textContent).toMatch(/WAV file can hold at most about 6 hours/);
    const format = [...d.el.querySelectorAll('select')].find((x) => [...x.options].some((o) => o.value === 'm4a'));
    format.value = 'm4a';
    format.dispatchEvent(new Event('change'));
    expect(exportBtn.disabled).toBe(false);
    d.close();
  });

  it('picks which timeline to export when the project has several', async () => {
    const { ensureTimelines, addTimeline } = await import('../src/model/timelines.js');
    const p = createProject({ name: 'Trip' });
    p.tracks[0].clips.push(makeClip('image', { assetId: 'a', duration: 2 * US }));
    p.assets.a = { id: 'a', kind: 'image', width: 100, height: 100 };
    ensureTimelines(p);
    const short = addTimeline(p, { name: 'Short' });
    const opened = [];
    const ctx = ctxWith(p);
    ctx.timelines = {
      list: () => p.timelines.map((t) => ({ id: t.id, name: t.name, active: t.id === p.timelineId })),
      active: () => ({ id: p.timelineId, name: 'Timeline 1' }),
      open: (id) => opened.push(id),
    };
    ctx.openExport = vi.fn();
    const d = openExportDialog(ctx);
    await flush();
    expect(d.el.querySelector('input[type=text]').value).toBe('Trip - Timeline 1');
    const sel = [...d.el.querySelectorAll('select')].find((x) => [...x.options].some((o) => o.textContent === 'Short'));
    expect(sel.closest('.export-row').hidden).toBe(false);
    sel.value = short;
    sel.dispatchEvent(new Event('change'));
    expect(opened).toEqual([short]);
    expect(ctx.openExport).toHaveBeenCalled();
    expect(d.el.isConnected).toBe(false);
  });
});

describe('export dialog with several files', () => {
  const twoJobs = async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage() {} });
    const p = createProject({ name: 'Trip' });
    p.tracks[0].clips.push(makeClip('image', { assetId: 'a', duration: 2 * US }));
    p.assets.a = { id: 'a', kind: 'image', width: 100, height: 100 };
    const d = openExportDialog(ctxWith(p));
    await flush();
    const section = (title) => [...d.el.querySelectorAll('.export-section')].find((x) => x.querySelector('.export-section-title').textContent === title);
    const audio = section('Audio file').querySelector('.export-check');
    if (!audio.checked) audio.click();
    return d;
  };
  const released = [];
  const video = { kind: 'video', blob: new Blob(['mp4']), fileName: 'Trip.mp4', width: 1920, height: 1080, duration: 2 * US, elapsed: 1, release: () => released.push('video') };
  const button = (d, text) => [...d.el.querySelectorAll('button')].find((b) => b.textContent.trim() === text);

  it('keeps the finished video when the next file is canceled', async () => {
    exportProject.mockImplementation(async (project, library, settings, { kind, signal }) => {
      if (kind === 'video') return video;
      await new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new DOMException('Export canceled', 'AbortError'))));
      return null;
    });
    try {
      const d = await twoJobs();
      button(d, 'Export').click();
      await flush();
      await flush();
      button(d, 'Cancel').click();
      await flush();
      expect(d.el.querySelector('.dialog-title').textContent).toBe('Export canceled');
      expect([...d.el.querySelectorAll('.export-file-name')].map((x) => x.textContent)).toEqual(['Trip.mp4']);
      expect(d.el.textContent).toContain('The audio file was canceled.');
      expect(button(d, 'Download').getAttribute('aria-label')).toBe('Download Trip.mp4');
      d.close();
    } finally {
      exportProject.mockReset();
      vi.restoreAllMocks();
    }
  });

  it('downloads nothing when the dialog is closed while the last file is being finished', async () => {
    let finish = null;
    exportProject.mockImplementation(async (project, library, settings, { kind }) => {
      if (kind === 'video') return video;
      // Finishing the file doesn't look at the signal: it completes after the dialog closed.
      await new Promise((r) => (finish = r));
      return { kind: 'audio', blob: new Blob(['wav']), fileName: 'Trip.wav', duration: 2 * US, elapsed: 1, release: () => released.push('audio') };
    });
    const clicks = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    try {
      released.length = 0;
      const d = await twoJobs();
      button(d, 'Export').click();
      await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
      vi.useFakeTimers({ toFake: ['setTimeout'] });
      d.close();
      finish();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(clicks).not.toHaveBeenCalled();
      vi.advanceTimersByTime(60_000);
      expect(released.sort()).toEqual(['audio', 'video']);
    } finally {
      vi.useRealTimers();
      exportProject.mockReset();
      vi.restoreAllMocks();
    }
  });

  it('keeps the finished video when the next file fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    exportProject.mockImplementation(async (project, library, settings, { kind }) => {
      if (kind === 'video') return video;
      throw new Error('boom');
    });
    try {
      const d = await twoJobs();
      button(d, 'Export').click();
      await flush();
      await flush();
      expect(d.el.querySelector('.dialog-title').textContent).toBe('Export failed');
      expect([...d.el.querySelectorAll('.export-file-name')].map((x) => x.textContent)).toEqual(['Trip.mp4']);
      expect(d.el.querySelector('[role=alert]').textContent).toMatch(/audio file could not be exported.*boom/);
      d.close();
    } finally {
      exportProject.mockReset();
      vi.restoreAllMocks();
    }
  });
});

describe('GIF progress previews', () => {
  it.each(['unavailable', 'rejected', 'available'])('completes the GIF when preview creation is %s', async (failure) => {
    const { setPref } = await import('../src/ui/prefs.js');
    setPref('exportSettings', { video: false, audio: false, gif: true });
    const preview = { width: 4, height: 4, close: vi.fn() };
    vi.stubGlobal('createImageBitmap', failure === 'unavailable' ? undefined : failure === 'rejected' ? vi.fn().mockRejectedValue(new Error('Preview bitmap allocation failed')) : vi.fn().mockResolvedValue(preview));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage() {}, getImageData: () => ({ data: new Uint8ClampedArray(4 * 4 * 4) }),
    });
    renderFrames.mockImplementationOnce(async function* () {
      yield { canvas: document.createElement('canvas'), index: 0, total: 1 };
    });
    const p = createProject({ name: 'Preview' });
    p.settings.width = p.settings.height = 4;
    p.tracks[0].clips.push(makeClip('image', { assetId: 'a', duration: US }));
    p.assets.a = { id: 'a', kind: 'image', width: 4, height: 4 };
    const d = openExportDialog(ctxWith(p));
    try {
      await flush();
      [...d.el.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Export').click();
      await flush();
      await flush();
      expect(d.el.querySelector('.dialog-title').textContent, d.el.textContent).toBe('Export complete');
      expect([...d.el.querySelectorAll('.export-file-name')].map((x) => x.textContent)).toEqual(['Preview.gif']);
      if (failure === 'available') expect(preview.close).toHaveBeenCalledTimes(1);
    } finally {
      d.close();
      setPref('exportSettings', null);
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });
});

describe('preset-first export UX and Advanced controls', () => {
  it('opens with Best & Fastest selected by default at native timeline resolution and FPS', async () => {
    const p = createProject({ name: 'Native' });
    p.settings.width = 1280;
    p.settings.height = 720;
    p.settings.fps = 60;
    p.tracks[0].clips.push(makeClip('image', { assetId: 'a', duration: 2 * US }));
    p.assets.a = { id: 'a', kind: 'image', width: 1280, height: 720 };
    const d = openExportDialog(ctxWith(p));
    try {
      await flush();
      const presetBtns = [...d.el.querySelectorAll('.export-preset')];
      expect(presetBtns.map((b) => b.dataset.preset)).toEqual([
        'best_fastest',
        'high_quality_4k',
        'small_web',
        'pro_master',
      ]);
      const active = presetBtns.find((b) => b.getAttribute('aria-pressed') === 'true');
      expect(active?.dataset.preset).toBe('best_fastest');

      const resSelect = [...d.el.querySelectorAll('select')].find((s) => [...s.options].some((o) => o.textContent === '720p'));
      const fpsSelect = [...d.el.querySelectorAll('select')].find((s) => [...s.options].some((o) => o.textContent === '60 fps'));
      expect(resSelect.value).toBe('720');
      expect(fpsSelect.value).toBe('60');

      const details = d.el.querySelector('details.export-advanced');
      expect(details).toBeTruthy();
      expect(details.open).toBe(false);

      const exportBtn = [...d.el.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Export');
      expect(exportBtn.disabled).toBe(false);
    } finally {
      d.close();
    }
  });

  it('applies coherent settings for all 4 presets and supports Advanced overrides', async () => {
    detectCapabilities.mockResolvedValue({
      video: ['avc', 'hevc', 'vp9', 'av1', 'prores', 'prores_hq'],
      audio: ['aac', 'opus', 'flac'],
      audioFormats: ['wav', 'm4a', 'ogg', 'flac'],
      tenBitCodecs: ['hevc', 'av1', 'prores', 'prores_hq'],
    });
    const p = createProject({ name: 'Presets' });
    p.settings.width = 1920;
    p.settings.height = 1080;
    p.settings.fps = 30;
    p.tracks[0].clips.push(makeClip('image', { assetId: 'a', duration: 2 * US }));
    p.assets.a = { id: 'a', kind: 'image', width: 1920, height: 1080 };
    const d = openExportDialog(ctxWith(p));
    try {
      await flush();
      const selectByVal = (val) => [...d.el.querySelectorAll('select')].find((s) => [...s.options].some((o) => o.value === val));
      const preset = (id) => d.el.querySelector(`.export-preset[data-preset="${id}"]`);

      preset('high_quality_4k').click();
      await flush();
      expect(preset('high_quality_4k').getAttribute('aria-pressed')).toBe('true');
      expect(selectByVal('2160').value).toBe('2160');
      expect(selectByVal('hevc').value).toBe('hevc');
      expect(selectByVal('crf').value).toBe('crf');

      preset('small_web').click();
      await flush();
      expect(preset('small_web').getAttribute('aria-pressed')).toBe('true');
      expect(selectByVal('mp4').value).toBe('mp4');
      expect(selectByVal('avc').value).toBe('avc');
      expect(selectByVal('small').value).toBe('small');

      preset('pro_master').click();
      await flush();
      expect(preset('pro_master').getAttribute('aria-pressed')).toBe('true');
      expect(selectByVal('mov').value).toBe('mov');
      expect(selectByVal('prores').value).toBe('prores');
      expect(selectByVal('10').value).toBe('10');

      // Manual Advanced override clears the active preset highlight
      const backendSel = selectByVal('ffmpeg_sw');
      backendSel.value = 'ffmpeg_sw';
      backendSel.dispatchEvent(new Event('change'));
      expect([...d.el.querySelectorAll('.export-preset')].some((b) => b.getAttribute('aria-pressed') === 'true')).toBe(false);
    } finally {
      detectCapabilities.mockImplementation(async () => ({ video: ['avc', 'vp9'], audio: ['aac', 'opus'], audioFormats: ['wav', 'm4a', 'ogg'] }));
      d.close();
    }
  });

  it('wires exportHybrid with ctx.player and displays live speed (Nx + fps), ETA, and fallback encoder badge', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage() {} });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const player = { playing: true, pause: vi.fn(() => { player.playing = false; }) };
    const p = createProject({ name: 'SpeedTest' });
    p.settings.fps = 30;
    p.tracks[0].clips.push(makeClip('image', { assetId: 'a', duration: 4 * US }));
    p.assets.a = { id: 'a', kind: 'image', width: 1920, height: 1080 };

    let resolveExport;
    exportHybrid.mockImplementationOnce(async (_proj, _lib, _settings, opts) => {
      opts.player?.pause?.();
      opts.onFallback?.({ from: 'webcodecs', to: 'ffmpeg_hw', reason: 'Encoder init failed' });
      opts.onProgress?.({ phase: 'video', done: 60, total: 120, fraction: 0.5, elapsed: 1.0, remaining: 1.0, fps: 60 });
      return await new Promise((resolve) => { resolveExport = resolve; });
    });

    const ctx = { ...ctxWith(p), player };
    const d = openExportDialog(ctx);
    try {
      await flush();
      [...d.el.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Export').click();
      await flush();

      expect(player.pause).toHaveBeenCalled();
      expect(exportHybrid).toHaveBeenCalledWith(
        expect.anything(),
        ctx.library,
        expect.objectContaining({ codec: 'avc', format: 'mp4' }),
        expect.objectContaining({ kind: 'video', player }),
      );

      // Live progress view: Nx + fps, ETA, and updated fallback badge
      expect(d.el.textContent).toMatch(/2\.0x\s*\(60 fps\)/);
      expect(d.el.textContent).toContain('00:01');
      const badge = d.el.querySelector('.export-badge');
      expect(badge?.textContent).toMatch(/FFmpeg Hardware/);

      resolveExport({
        kind: 'video',
        blob: new Blob(['mp4']),
        fileName: 'SpeedTest.mp4',
        width: 1920,
        height: 1080,
        duration: 4 * US,
        elapsed: 2.0,
        fps: 60,
        backend: 'ffmpeg_hw',
        encoder: 'h264_nvenc',
      });
      await flush();

      expect(d.el.querySelector('.dialog-title').textContent).toBe('Export complete');
      const doneBadge = d.el.querySelector('.export-badge');
      expect(doneBadge?.textContent).toMatch(/FFmpeg Hardware/);
      expect(doneBadge?.textContent).toMatch(/h264_nvenc/);
      expect(d.el.textContent).toMatch(/2\.0x\s*\(60 fps\)/);
    } finally {
      exportHybrid.mockReset();
      vi.restoreAllMocks();
    }
  });

  it('routes Desktop GIF export to exportWithFfmpeg with native save path', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage() {} });
    setPref('exportSettings', { video: false, audio: false, gif: true });
    isNativeFfmpegAvailable.mockReturnValue(true);
    detectFfmpegCapabilities.mockResolvedValue({ video: ['avc', 'hevc', 'prores'], audio: ['aac'], audioFormats: ['wav', 'm4a'], hardware: [] });
    const showSaveDialog = vi.fn(async () => ({ canceled: false, filePath: 'C:/exports/demo.gif' }));
    window.sibcutDesktop = { isDesktop: true, ffmpegExport: { showSaveDialog } };
    exportWithFfmpeg.mockResolvedValue({
      kind: 'gif',
      filePath: 'C:/exports/demo.gif',
      fileName: 'demo.gif',
      width: 480,
      height: 270,
      duration: 2 * US,
      elapsed: 1.0,
      fps: 24,
      encoder: 'gif',
    });

    const p = createProject({ name: 'Demo' });
    p.tracks[0].clips.push(makeClip('image', { assetId: 'a', duration: 2 * US }));
    p.assets.a = { id: 'a', kind: 'image', width: 1920, height: 1080 };
    const d = openExportDialog(ctxWith(p));
    try {
      await flush();
      [...d.el.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Export').click();
      await flush();
      await flush();

      expect(showSaveDialog).toHaveBeenCalledWith(expect.objectContaining({ kind: 'gif' }));
      expect(exportWithFfmpeg).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ kind: 'gif', outputPath: 'C:/exports/demo.gif' }),
      );
      expect(d.el.querySelector('.dialog-title').textContent).toBe('Export complete');
    } finally {
      delete window.sibcutDesktop;
      isNativeFfmpegAvailable.mockReturnValue(false);
      detectFfmpegCapabilities.mockResolvedValue(null);
      exportWithFfmpeg.mockReset();
      setPref('exportSettings', null);
      d.close();
      vi.restoreAllMocks();
    }
  });

  it('returns to settings when canceling an active video export', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage() {} });
    const p = createProject({ name: 'CancelMe' });
    p.tracks[0].clips.push(makeClip('image', { assetId: 'a', duration: 2 * US }));
    p.assets.a = { id: 'a', kind: 'image', width: 1920, height: 1080 };

    exportHybrid.mockImplementationOnce(async (_proj, _lib, _settings, { signal }) => {
      await new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('Export canceled', 'AbortError')));
      });
    });

    const d = openExportDialog(ctxWith(p));
    try {
      await flush();
      [...d.el.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Export').click();
      await flush();
      expect(d.el.querySelector('.dialog-title').textContent).toBe('Exporting');
      [...d.el.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Cancel').click();
      await flush();
      expect(d.el.querySelector('.dialog-title').textContent).toBe('Export');
      expect(d.el.querySelector('.export-presets')).toBeTruthy();
    } finally {
      exportHybrid.mockReset();
      d.close();
      vi.restoreAllMocks();
    }
  });

  it('probes WebCodecs capabilities alongside native FFmpeg in refreshCaps and pauses ctx.player for GIF exports', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage() {} });
    setPref('exportSettings', { video: false, audio: false, gif: true });
    isNativeFfmpegAvailable.mockReturnValue(true);
    detectFfmpegCapabilities.mockResolvedValue({
      video: ['avc', 'hevc'],
      audio: ['aac'],
      audioFormats: ['wav', 'm4a'],
      hardware: ['h264_nvenc'],
    });
    detectCapabilities.mockResolvedValue({ video: [], audio: ['aac'], audioFormats: ['wav', 'm4a'] });
    const showSaveDialog = vi.fn(async () => ({ canceled: false, filePath: 'C:/exports/demo.gif' }));
    window.sibcutDesktop = { isDesktop: true, ffmpegExport: { showSaveDialog } };
    exportWithFfmpeg.mockResolvedValue({
      kind: 'gif',
      filePath: 'C:/exports/demo.gif',
      size: 1024,
      fileName: 'demo.gif',
      width: 480,
      height: 270,
      duration: 2 * US,
      elapsed: 1.0,
      fps: 24,
      encoder: 'gif',
    });

    const player = { playing: true, pause: vi.fn(() => { player.playing = false; }) };
    const p = createProject({ name: 'GifPause' });
    p.tracks[0].clips.push(makeClip('image', { assetId: 'a', duration: 2 * US }));
    p.assets.a = { id: 'a', kind: 'image', width: 1920, height: 1080 };
    const d = openExportDialog({ ...ctxWith(p), player });
    try {
      await flush();
      expect(detectCapabilities).toHaveBeenCalled();
      expect(detectFfmpegCapabilities).toHaveBeenCalled();

      [...d.el.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Export').click();
      await flush();
      await flush();

      expect(player.pause).toHaveBeenCalledTimes(1);
      expect(player.playing).toBe(false);
    } finally {
      delete window.sibcutDesktop;
      isNativeFfmpegAvailable.mockReturnValue(false);
      detectFfmpegCapabilities.mockResolvedValue(null);
      detectCapabilities.mockImplementation(async () => ({ video: ['avc', 'vp9'], audio: ['aac', 'opus'], audioFormats: ['wav', 'm4a', 'ogg'] }));
      exportWithFfmpeg.mockReset();
      setPref('exportSettings', null);
      d.close();
      vi.restoreAllMocks();
    }
  });
});

describe('Wave 2 export dialog regressions', () => {
  it('shows CRF, lossless, 10-bit, and ProRes in codecNote and clears stale preset on WebCodecs fallback', async () => {
    detectCapabilities.mockResolvedValue({
      video: ['avc', 'hevc', 'prores', 'prores_hq'],
      audio: ['aac', 'opus'],
      audioFormats: ['wav', 'm4a', 'ogg'],
      tenBitCodecs: ['hevc', 'prores', 'prores_hq'],
    });
    const p = createProject({ name: 'Notes' });
    p.settings.width = 1920;
    p.settings.height = 1080;
    p.settings.fps = 30;
    p.tracks[0].clips.push(makeClip('image', { assetId: 'a', duration: 60 * US }));
    p.assets.a = { id: 'a', kind: 'image', width: 1920, height: 1080 };
    const d = openExportDialog(ctxWith(p));
    try {
      await flush();
      const note = () => d.el.querySelector('.export-codec-note').textContent;
      const preset = (id) => d.el.querySelector(`.export-preset[data-preset="${id}"]`);
      const selectByVal = (val) => [...d.el.querySelectorAll('select')].find((s) => [...s.options].some((o) => o.value === val));

      preset('high_quality_4k').click();
      await flush();
      expect(note()).toMatch(/CRF 18/);

      const qm = selectByVal('lossless');
      qm.value = 'lossless';
      qm.dispatchEvent(new Event('change'));
      expect(note()).toMatch(/lossless/i);

      preset('pro_master').click();
      await flush();
      expect(note()).toMatch(/ProRes 422/);
      expect(note()).toMatch(/10-bit/);
      expect(d.el.querySelector('.export-footer-info').textContent).toMatch(/GB/);

      // Now simulate fallback to WebCodecs-only caps -> CRF and preset clear.
      detectCapabilities.mockResolvedValue({
        video: ['avc'],
        audio: ['aac'],
        audioFormats: ['wav', 'm4a'],
        qualityModes: ['bitrate'],
      });
      const fps = selectByVal('60');
      fps.value = '60';
      fps.dispatchEvent(new Event('change'));
      await flush();
      expect([...d.el.querySelectorAll('.export-preset')].some((b) => b.getAttribute('aria-pressed') === 'true')).toBe(false);
      expect(note()).not.toMatch(/ProRes|CRF|lossless/i);
    } finally {
      detectCapabilities.mockImplementation(async () => ({ video: ['avc', 'vp9'], audio: ['aac', 'opus'], audioFormats: ['wav', 'm4a', 'ogg'] }));
      d.close();
    }
  });

  it('shows visible fallback reason and monotonic progress with Mixing audio phase', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage() {} });
    const p = createProject({ name: 'FallbackUI' });
    p.settings.fps = 30;
    p.tracks[0].clips.push(makeClip('image', { assetId: 'a', duration: 2 * US }));
    p.assets.a = { id: 'a', kind: 'image', width: 1920, height: 1080 };

    let finish;
    exportHybrid.mockImplementationOnce(async (_proj, _lib, _s, opts) => {
      opts.onFallback?.({ from: 'webcodecs', to: 'ffmpeg_sw', reason: 'NVENC unavailable' });
      opts.onProgress?.({ phase: 'audio', done: 48000, total: 96000, fraction: 0.12, elapsed: 0.5, remaining: 3.5 });
      expect(d.el.querySelector('.export-fallback-note').textContent).toContain('NVENC unavailable');
      expect(d.el.querySelector('.export-fallback-note').hidden).toBe(false);
      expect(d.el.textContent).toContain('Mixing audio');
      expect(d.el.querySelector('.export-bar-fill').style.width).toBe('12%');
      // Out-of-order lower fraction must not rewind the bar.
      opts.onProgress?.({ phase: 'video', done: 1, total: 60, fraction: 0.05, elapsed: 0.6, remaining: 3.0, fps: 10 });
      expect(d.el.querySelector('.export-bar-fill').style.width).toBe('12%');
      return await new Promise((r) => { finish = r; });
    });

    const d = openExportDialog(ctxWith(p));
    try {
      await flush();
      [...d.el.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Export').click();
      await flush();
      finish({ kind: 'video', filePath: 'C:/exports/FallbackUI.mp4', fileName: 'FallbackUI.mp4', width: 1920, height: 1080, duration: 2 * US, elapsed: 1, fps: 60, backend: 'ffmpeg_sw', encoder: 'libx264' });
      await flush();
      expect(d.el.querySelector('.export-done .export-fallback-note').textContent).toContain('NVENC unavailable');
    } finally {
      exportHybrid.mockReset();
      d.close();
      vi.restoreAllMocks();
    }
  });

  it('renders Show in Explorer and Open file buttons for saved desktop files and displays errors', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage() {} });
    const showItemInFolder = vi.fn(async () => ({ ok: true }));
    const openPath = vi.fn(async () => ({ ok: false, error: 'No associated app.' }));
    window.sibcutDesktop = {
      isDesktop: true,
      ffmpegExport: { showSaveDialog: vi.fn(async () => ({ canceled: false, filePath: 'C:/exports/Clip.mp4' })) },
      shell: { showItemInFolder, openPath },
    };
    isNativeFfmpegAvailable.mockReturnValue(true);
    detectFfmpegCapabilities.mockResolvedValue({ video: ['avc'], audio: ['aac'], audioFormats: ['wav'], hardware: [] });
    exportHybrid.mockResolvedValueOnce({
      kind: 'video',
      filePath: 'C:/exports/Clip.mp4',
      size: 1024,
      fileName: 'Clip.mp4',
      width: 1920,
      height: 1080,
      duration: 2 * US,
      elapsed: 1,
      fps: 30,
      backend: 'ffmpeg_sw',
      encoder: 'libx264',
    });

    const p = createProject({ name: 'Clip' });
    p.tracks[0].clips.push(makeClip('image', { assetId: 'a', duration: 2 * US }));
    p.assets.a = { id: 'a', kind: 'image', width: 1920, height: 1080 };
    const d = openExportDialog(ctxWith(p));
    try {
      await flush();
      [...d.el.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Export').click();
      await flush();
      await flush();
      const showBtn = [...d.el.querySelectorAll('button')].find((b) => b.textContent.includes('Show in Explorer'));
      const openBtn = [...d.el.querySelectorAll('button')].find((b) => b.textContent.includes('Open file'));
      expect(showBtn).toBeTruthy();
      expect(openBtn).toBeTruthy();
      showBtn.click();
      await flush();
      expect(showItemInFolder).toHaveBeenCalledWith('C:/exports/Clip.mp4');
      openBtn.click();
      await flush();
      expect(openPath).toHaveBeenCalledWith('C:/exports/Clip.mp4');
      expect(d.el.querySelector('.export-file-status').textContent).toContain('No associated app.');
    } finally {
      delete window.sibcutDesktop;
      isNativeFfmpegAvailable.mockReturnValue(false);
      detectFfmpegCapabilities.mockResolvedValue(null);
      exportHybrid.mockReset();
      d.close();
      vi.restoreAllMocks();
    }
  });

  it('revokes object URLs and releases results immediately on close without waiting 60s', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage() {} });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const createSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-export-url');
    const release = vi.fn();
    exportHybrid.mockResolvedValueOnce({
      kind: 'video',
      blob: new Blob(['mp4']),
      fileName: 'Now.mp4',
      width: 1920,
      height: 1080,
      duration: 2 * US,
      elapsed: 1,
      release,
    });
    const p = createProject({ name: 'Now' });
    p.tracks[0].clips.push(makeClip('image', { assetId: 'a', duration: 2 * US }));
    p.assets.a = { id: 'a', kind: 'image', width: 1920, height: 1080 };
    const d = openExportDialog(ctxWith(p));
    try {
      await flush();
      [...d.el.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Export').click();
      await flush();
      await flush();
      expect(createSpy).toHaveBeenCalled();
      d.close();
      expect(revokeSpy).toHaveBeenCalledWith('blob:mock-export-url');
      expect(release).toHaveBeenCalledTimes(1);
    } finally {
      exportHybrid.mockReset();
      vi.restoreAllMocks();
    }
  });

  it('does not persist export settings when save dialog is canceled and reports multi-file cancel', async () => {
    const showSaveDialog = vi.fn()
      .mockResolvedValueOnce({ canceled: false, filePath: 'C:/exports/Multi.mp4' })
      .mockResolvedValueOnce({ canceled: true });
    window.sibcutDesktop = { isDesktop: true, ffmpegExport: { showSaveDialog } };
    isNativeFfmpegAvailable.mockReturnValue(true);
    detectFfmpegCapabilities.mockResolvedValue({ video: ['avc'], audio: ['aac'], audioFormats: ['wav'], hardware: [] });
    setPref('exportSettings', null);

    const p = createProject({ name: 'Multi' });
    p.tracks[0].clips.push(makeClip('image', { assetId: 'a', duration: 2 * US }));
    p.assets.a = { id: 'a', kind: 'image', width: 1920, height: 1080 };
    const d = openExportDialog(ctxWith(p));
    try {
      await flush();
      const audioCheck = [...d.el.querySelectorAll('.export-section')]
        .find((x) => x.querySelector('.export-section-title').textContent === 'Audio file')
        .querySelector('.export-check');
      audioCheck.click();
      [...d.el.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Export').click();
      await flush();
      await flush();
      expect(showSaveDialog).toHaveBeenCalledTimes(2);
      expect(prefs().exportSettings).toBeNull();
      expect(d.el.querySelector('.export-cancel-note').textContent).toMatch(/1 of 2 save locations chosen/i);
    } finally {
      delete window.sibcutDesktop;
      isNativeFfmpegAvailable.mockReturnValue(false);
      detectFfmpegCapabilities.mockResolvedValue(null);
      setPref('exportSettings', null);
      d.close();
    }
  });
});
