const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { app, BrowserWindow, ipcMain } = require('electron');

const repoRoot = path.resolve(__dirname, '..');
const { registerRvmIpc } = require(path.join(repoRoot, 'electron', 'rvm-ipc.cjs'));
const { registerMediaIpc } = require(path.join(repoRoot, 'electron', 'media-ipc.cjs'));
const VITE_BIN = path.join(repoRoot, 'node_modules', 'vite', 'bin', 'vite.js');

const VERSION_TAG = process.argv[2] || 'v0';
const SHORT_VIDEO = path.join(repoRoot, 'videofortestingcutout.mp4');
const DEFAULT_LONG_VIDEO = 'C:\\Users\\AMAJ PC\\.gemini\\antigravity\\brain\\33448211-fe6a-4e41-bfdb-65423e0e0167\\scratch\\test_91s_creator.mp4';
const LONG_VIDEO = process.env.BENCH_LONG_VIDEO && fs.existsSync(process.env.BENCH_LONG_VIDEO)
  ? process.env.BENCH_LONG_VIDEO
  : DEFAULT_LONG_VIDEO;
const HISTORY_PATH = path.join(repoRoot, 'bench-history.json');
const ARTIFACT_DIR = 'C:\\Users\\AMAJ PC\\.gemini\\antigravity\\brain\\33448211-fe6a-4e41-bfdb-65423e0e0167';
const SHEET_OUT = fs.existsSync(ARTIFACT_DIR)
  ? path.join(ARTIFACT_DIR, `bench-${VERSION_TAG}-grid.png`)
  : path.join(repoRoot, `bench-${VERSION_TAG}-grid.png`);
const CROPS_OUT = fs.existsSync(ARTIFACT_DIR)
  ? path.join(ARTIFACT_DIR, `bench-${VERSION_TAG}-cutout-crops.png`)
  : path.join(repoRoot, `bench-${VERSION_TAG}-cutout-crops.png`);

function waitForServer(url, timeoutMs = 20000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try {
        const res = await fetch(url);
        if (res.ok) return resolve();
      } catch {}
      if (Date.now() - start > timeoutMs) return reject(new Error('Vite server timeout'));
      setTimeout(tick, 120);
    };
    tick();
  });
}

function pct(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return +sorted[idx].toFixed(2);
}

app.whenReady().then(async () => {
  const rvmCtrl = registerRvmIpc({ ipcMain, app });
  registerMediaIpc(ipcMain);

  const vite = spawn(process.execPath, [VITE_BIN, '--host', '127.0.0.1', '--port', '5539', '--strictPort'], {
    cwd: repoRoot,
    stdio: 'ignore',
  });
  const cleanup = () => { try { vite.kill(); } catch {} };

  try {
    await waitForServer('http://127.0.0.1:5539/');
    const win = new BrowserWindow({
      width: 1400,
      height: 860,
      show: true,
      webPreferences: {
        preload: path.join(repoRoot, 'electron', 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    win.once('ready-to-show', () => {
      if (rvmCtrl?.warmUp) setTimeout(() => { void rvmCtrl.warmUp(); }, 150);
    });
    await win.loadURL('http://127.0.0.1:5539/');

    // Allow initial DirectML background warm-up to settle cleanly as in real app usage
    await new Promise((r) => setTimeout(r, 1200));

    const results = await win.webContents.executeJavaScript(`(async () => {
      const { Editor } = await import('/src/ui/editor.js');
      const { createProject, makeClip } = await import('/src/model/project.js');
      const { Library } = await import('/src/storage/library.js');
      const { CUTOUT_DEFAULT } = await import('/src/model/cutout.js');
      const { US } = await import('/src/lib/time.js');
      const T = await import('/src/model/timeline.js');
      await import('/src/styles/tokens.css');
      await import('/src/styles/base.css');
      await import('/src/styles/editor.css');

      const makeLibrary = () => {
        const memJson = new Map();
        const memBlobs = new Map();
        const backend = {
          kind: 'memory',
          async readJSON(p) { return memJson.get(p) ?? null; },
          async writeJSON(p, v) { memJson.set(p, structuredClone(v)); },
          async readBlob(p) { return memBlobs.get(p) ?? null; },
          async writeBlob(p, b) { memBlobs.set(p, b); },
          async remove(p) { memJson.delete(p); memBlobs.delete(p); },
          async list() { return []; },
        };
        return new Library(backend, { cache: null });
      };

      const pctLocal = (arr, p) => {
        if (!arr.length) return 0;
        const s = [...arr].sort((a, b) => a - b);
        return +s[Math.min(s.length - 1, Math.floor((s.length - 1) * p))].toFixed(2);
      };

      const snapCanvas = document.createElement('canvas');
      snapCanvas.width = 240;
      snapCanvas.height = 135;
      const snapCtx = snapCanvas.getContext('2d', { willReadFrequently: true });
      const sampleFrameStats = (srcCanvas) => {
        if (!srcCanvas || !srcCanvas.width || !srcCanvas.height) return { nonBlackPct: 0, edgeBgPixels: 0, lumaSig: 0 };
        snapCtx.drawImage(srcCanvas, 0, 0, 240, 135);
        const px = snapCtx.getImageData(0, 0, 240, 135).data;
        let nonBlack = 0, edgeBg = 0, lumaSig = 0;
        for (let y = 0; y < 135; y++) {
          for (let x = 0; x < 240; x++) {
            const i = (y * 240 + x) * 4;
            const l = (px[i] + px[i + 1] + px[i + 2]) / 3;
            lumaSig += l;
            if (px[i] > 14 || px[i + 1] > 14 || px[i + 2] > 14) {
              nonBlack++;
              if (x < 30 && y < 30) edgeBg++;
            }
          }
        }
        return { nonBlackPct: +(nonBlack / (240 * 135) * 100).toFixed(2), edgeBgPixels: edgeBg, lumaSig: Math.round(lumaSig / (240 * 135)) };
      };

      const captureThumb = (srcCanvas, label) => {
        const c = document.createElement('canvas');
        c.width = 320; c.height = 196;
        const ctx = c.getContext('2d');
        ctx.fillStyle = '#0c0c0c';
        ctx.fillRect(0, 0, 320, 196);
        if (srcCanvas?.width) ctx.drawImage(srcCanvas, 0, 24, 320, 172);
        ctx.fillStyle = '#181818';
        ctx.fillRect(0, 0, 320, 24);
        ctx.fillStyle = '#4ade80';
        ctx.font = 'bold 12px monospace';
        ctx.fillText(label, 8, 16);
        return c.toDataURL('image/png');
      };

      // =====================================================================
      // SCENARIO A: Short Multi-Cut Clip (4 cuts across videofortestingcutout.mp4)
      // =====================================================================
      const shortBlob = await fetch('/videofortestingcutout.mp4').then((r) => r.blob());
      const shortUrl = URL.createObjectURL(shortBlob);
      const probe = document.createElement('video');
      probe.src = shortUrl; probe.muted = true;
      await new Promise((r, rej) => { probe.onloadedmetadata = r; probe.onerror = rej; });
      const sw = probe.videoWidth, sh = probe.videoHeight, sDurUs = Math.round(probe.duration * US);

      const libA = makeLibrary();
      libA.mediaBlob = async () => shortBlob;
      libA.mediaURL = async () => shortUrl;

      const projA = createProject();
      projA.name = 'Bench Short Multi-Cut';
      projA.settings.width = sw; projA.settings.height = sh; projA.settings.fps = 30;
      projA.settings.background = { type: 'color', color: '#000000' };
      projA.assets.a1 = { id: 'a1', hash: 'hshort', kind: 'video', name: 'videofortestingcutout.mp4', duration: sDurUs, width: sw, height: sh, fps: 30, hasVideo: true, hasAudio: true };
      const q = Math.floor(sDurUs / 4);
      const c1 = makeClip('video', { assetId: 'a1', start: 0, in: 0, duration: q });
      const c2 = makeClip('video', { assetId: 'a1', start: q, in: q, duration: q });
      const c3 = makeClip('video', { assetId: 'a1', start: q * 2, in: q * 2, duration: Math.round(q * 0.8), speed: 1.25 });
      const c4 = makeClip('video', { assetId: 'a1', start: q * 2 + Math.round(q * 0.8), in: q * 3, duration: sDurUs - q * 3 });
      T.mainTrack(projA).clips.push(c1, c2, c3, c4);

      const root = document.getElementById('app') || document.body;
      root.innerHTML = '';
      const edA = new Editor(root, { library: libA, project: projA, claim: null, account: null, onExit() {} });
      const { player: pA, store: stA } = edA.ctx;
      pA.layout(800, 450, 1);

      const playBtnA = () => root.querySelector('.play-btn');
      const thumbs = [];
      let playFrameTimes = [];
      let blankPlayFrames = 0;
      let totalPlayFrames = 0;
      let avDriftsMs = [];
      let playFirstPaintMs = -1;
      let tPlayClick0 = performance.now();

      // Track most recent synchronously-sampled stats inside frame callback so preserveDrawingBuffer:false never false-reads blank
      let lastSyncStatsA = { nonBlackPct: 0, edgeBgPixels: 0, lumaSig: 0 };
      let lastSyncThumbA = null;
      const offA = pA.on('frame', ({ time }) => {
        const st = sampleFrameStats(pA.canvas);
        lastSyncStatsA = st;
        if (!pA.playing && pA.state !== 'playing') return;
        const now = performance.now();
        if (playFirstPaintMs < 0 && time > 0 && st.nonBlackPct > 1) {
          playFirstPaintMs = Math.round(now - tPlayClick0);
          thumbs.push(captureThumb(pA.canvas, 'Short Cold Play Start'));
        }
        totalPlayFrames++;
        playFrameTimes.push(now);
        if (st.nonBlackPct < 1) blankPlayFrames++;
        if (pA._frameElements) {
          for (const [, entry] of pA._frameElements) {
            const el = entry?.el;
            if (el && !el.paused && Number.isFinite(el.currentTime)) {
              const activeClips = pA.lastLayers || [];
              for (const l of activeClips) {
                if (l.kind === 'media' && l.clip?.id === entry.clipId) {
                  avDriftsMs.push(Math.abs((l.sourceTime / US) - el.currentTime) * 1000);
                }
              }
            }
          }
        }
      });

      // 1. Cold-Start Play latency + Full playback to EOF
      tPlayClick0 = performance.now();
      playBtnA().click();
      while (pA.playing && performance.now() - tPlayClick0 < 8000) {
        await new Promise((r) => setTimeout(r, 15));
      }
      await new Promise((r) => setTimeout(r, 60));
      pA.renderFrame(stA.time);
      const eofButtonLabel = playBtnA()?.getAttribute('aria-label') || '';
      const eofStoppedCleanly = !pA.playing && eofButtonLabel === 'Play';
      thumbs.push(captureThumb(pA.canvas, 'Short EOF State'));

      // Replay from EOF
      const tReplay0 = performance.now();
      let replayFirstMs = -1;
      playBtnA().click();
      for (let i = 0; i < 80; i++) {
        if (pA.playing && stA.time >= 0 && stA.time < 500_000 && lastSyncStatsA.nonBlackPct > 1) {
          replayFirstMs = Math.round(performance.now() - tReplay0);
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }

      // Rapid Play/Pause toggles (4x)
      let toggleStuck = false;
      for (let k = 0; k < 4; k++) {
        playBtnA().click();
        await new Promise((r) => setTimeout(r, 75));
      }
      if (pA.playing) pA.pause();
      await new Promise((r) => setTimeout(r, 40));
      const frozenTime = stA.time;
      await new Promise((r) => setTimeout(r, 120));
      if (stA.time !== frozenTime || playBtnA()?.getAttribute('aria-label') !== 'Play') toggleStuck = true;
      offA();

      // Compute frame intervals
      const intervalsA = [];
      for (let i = 1; i < playFrameTimes.length; i++) intervalsA.push(playFrameTimes[i] - playFrameTimes[i - 1]);

      // 2. Scrubbing across multi-cuts (10 active moves + settle)
      const scrubTargetsUs = [0.4, 0.9, 1.4, 1.9, 2.5, 3.0, 2.2, 1.3, 0.75, 2.85].map((s) => Math.round(s * US));
      const scrubDragsMs = [];
      let scrubBlankFrames = 0;
      let scrubStaleCount = 0;
      let prevSig = -1;
      pA.beginScrub();
      for (const targetUs of scrubTargetsUs) {
        const t0 = performance.now();
        let updated = false;
        let stSync = null;
        const onF = () => {
          updated = true;
          stSync = sampleFrameStats(pA.canvas);
        };
        const offS = pA.on('frame', onF);
        stA.seek(targetUs);
        pA.invalidate();
        for (let i = 0; i < 30; i++) {
          if (updated) break;
          await new Promise((r) => setTimeout(r, 8));
        }
        offS();
        scrubDragsMs.push(Math.round(performance.now() - t0));
        const st = stSync || sampleFrameStats(pA.canvas);
        if (st.nonBlackPct < 1) scrubBlankFrames++;
        if (prevSig >= 0 && st.lumaSig === prevSig && st.nonBlackPct >= 1) scrubStaleCount++;
        prevSig = st.lumaSig;
      }
      const tSettle0 = performance.now();
      pA.endScrub();
      const targetSrcSecA = T.sourceTimeAt(c4, Math.round(2.85 * US)) / US;
      const targetIdxA = Math.floor((targetSrcSecA + 0.0006) * 30);
      if (pA.frameCache) {
        for (let i = 0; i < 60 && !pA.frameCache.has('a1', targetIdxA); i++) {
          await new Promise((r) => setTimeout(r, 10));
        }
      } else {
        await new Promise((r) => setTimeout(r, 90));
      }
      pA.renderFrame(stA.time);
      const scrubSettleMsA = Math.round(performance.now() - tSettle0);
      thumbs.push(captureThumb(pA.canvas, 'Short Scrub (2.85s)'));

      // 3. Feature Toggle (Cutout ON on active clip c4)
      stA.select(c4.id);
      const tFeat0 = performance.now();
      let featFirstMsA = -1;
      const offF = pA.on('frame', () => {
        const st = sampleFrameStats(pA.canvas);
        if (featFirstMsA < 0 && st.edgeBgPixels === 0 && st.nonBlackPct > 2) {
          featFirstMsA = Math.round(performance.now() - tFeat0);
          thumbs.push(captureThumb(pA.canvas, 'Short Cutout Toggle'));
        }
      });
      stA.update('Toggle Cutout', (p) => { T.findClip(p, c4.id).clip.cutout = { ...CUTOUT_DEFAULT }; });
      for (let i = 0; i < 150 && featFirstMsA < 0; i++) await new Promise((r) => setTimeout(r, 15));
      offF();

      const shortReport = {
        coldPlayToFirstFrameMs: playFirstPaintMs,
        featureToggleFirstFrameMs: featFirstMsA,
        p50FrameMs: pctLocal(intervalsA, 0.5),
        p95FrameMs: pctLocal(intervalsA, 0.95),
        p99FrameMs: pctLocal(intervalsA, 0.99),
        totalPlayFrames,
        blankPlayFrames,
        eofStoppedCleanly,
        eofButtonLabel,
        replayFirstMs,
        rapidToggleClean: !toggleStuck,
        scrubDragMedianMs: pctLocal(scrubDragsMs, 0.5),
        scrubDragMaxMs: Math.max(...scrubDragsMs),
        scrubSettleMs: scrubSettleMsA,
        scrubBlankFrames,
        scrubStaleFrames: scrubStaleCount,
        avSyncAvgMs: avDriftsMs.length ? +(avDriftsMs.reduce((a, b) => a + b, 0) / avDriftsMs.length).toFixed(2) : 0,
        avSyncMaxMs: avDriftsMs.length ? +Math.max(...avDriftsMs).toFixed(2) : 0,
      };
      edA.dispose();
      URL.revokeObjectURL(shortUrl);
      root.innerHTML = '';

      // =====================================================================
      // SCENARIO B: Long 90s+ 1080p Clip (test_91s_creator.mp4)
      // =====================================================================
      const longDurUs = Math.round(91.5 * US);
      const libB = makeLibrary();
      const projB = createProject();
      projB.name = 'Bench Long 90s+';
      projB.settings.width = 1920; projB.settings.height = 1068; projB.settings.fps = 30;
      projB.settings.background = { type: 'color', color: '#000000' };
      projB.assets.a1 = {
        id: 'a1', hash: 'h91bench', kind: 'video', name: 'creator_91s.mp4', ext: 'mp4', mime: 'video/mp4',
        sourcePath: ${JSON.stringify(LONG_VIDEO)},
        duration: longDurUs, width: 1920, height: 1068, fps: 30, hasVideo: true, hasAudio: true,
      };
      const lc1 = makeClip('video', { assetId: 'a1', duration: longDurUs });
      T.mainTrack(projB).clips.push(lc1);

      const edB = new Editor(root, { library: libB, project: projB, claim: null, account: null, onExit() {} });
      const { player: pB, store: stB } = edB.ctx;
      pB.layout(960, 540, 1);

      // Wait for media URL/metadata load at 00:00:00:00 briefly so Play measures real playback start (or test true cold)
      const playBtnB = () => root.querySelector('.play-btn');
      let longColdPlayMs = -1;
      const longFrameTimes = [];
      let longBlankFrames = 0;
      const longDrifts = [];
      const tLongPlay0 = performance.now();
      const offB = pB.on('frame', ({ time }) => {
        if (!pB.playing && pB.state !== 'playing') return;
        const now = performance.now();
        if (longColdPlayMs < 0 && time > 0 && sampleFrameStats(pB.canvas).nonBlackPct > 1) {
          longColdPlayMs = Math.round(now - tLongPlay0);
          thumbs.push(captureThumb(pB.canvas, '90s+ Cold Play Start'));
        }
        longFrameTimes.push(now);
        if (sampleFrameStats(pB.canvas).nonBlackPct < 1) longBlankFrames++;
        if (pB._frameElements) {
          for (const [, entry] of pB._frameElements) {
            const el = entry?.el;
            if (el && !el.paused && Number.isFinite(el.currentTime)) {
              for (const l of (pB.lastLayers || [])) {
                if (l.kind === 'media' && l.clip?.id === entry.clipId) {
                  longDrifts.push(Math.abs((l.sourceTime / US) - el.currentTime) * 1000);
                }
              }
            }
          }
        }
      });

      playBtnB().click();
      await new Promise((r) => setTimeout(r, 3000));
      pB.pause();
      offB();
      pB.renderFrame(stB.time);
      thumbs.push(captureThumb(pB.canvas, '90s+ Paused After Play'));

      const longIntervals = [];
      for (let i = 1; i < longFrameTimes.length; i++) longIntervals.push(longFrameTimes[i] - longFrameTimes[i - 1]);

      // Long clip scrubbing across keyframes (15s -> 45s -> 75s -> 30s -> 15.1s -> 60s)
      const longScrubTimes = [15, 45, 75, 30, 15.1, 60].map((s) => Math.round(s * US));
      const longScrubMs = [];
      let longScrubBlank = 0;
      let longScrubStale = 0;
      let prevLongSig = -1;
      pB.beginScrub();
      for (const ts of longScrubTimes) {
        const t0 = performance.now();
        let got = false;
        let stSync = null;
        const offS = pB.on('frame', () => { got = true; stSync = sampleFrameStats(pB.canvas); });
        stB.seek(ts);
        pB.invalidate();
        for (let i = 0; i < 60 && !got; i++) await new Promise((r) => setTimeout(r, 10));
        offS();
        longScrubMs.push(Math.round(performance.now() - t0));
        const st = stSync || sampleFrameStats(pB.canvas);
        if (st.nonBlackPct < 1) longScrubBlank++;
        if (prevLongSig >= 0 && st.lumaSig === prevLongSig && st.nonBlackPct >= 1) longScrubStale++;
        prevLongSig = st.lumaSig;
      }
      const tSettleB0 = performance.now();
      pB.endScrub();
      const targetIdxB = Math.floor((60 + 0.0006) * 30);
      if (pB.frameCache) {
        for (let i = 0; i < 80 && !pB.frameCache.has('a1', targetIdxB); i++) {
          await new Promise((r) => setTimeout(r, 10));
        }
      } else {
        await new Promise((r) => setTimeout(r, 150));
      }
      pB.renderFrame(stB.time);
      const longScrubSettleMs = Math.round(performance.now() - tSettleB0);
      thumbs.push(captureThumb(pB.canvas, '90s+ Scrub (60s)'));

      // Feature toggle on 90s+ video at 15s
      stB.seek(15 * US);
      for (let i = 0; i < 20; i++) {
        pB.renderFrame(stB.time);
        const el = pB._frameElements?.get(lc1.id)?.el;
        if (el && el.readyState >= 2 && !el.seeking) break;
        await new Promise((r) => setTimeout(r, 60));
      }
      let longToggleMs = -1;
      const tLongFeat0 = performance.now();
      const offLF = pB.on('frame', () => {
        const st = sampleFrameStats(pB.canvas);
        if (longToggleMs < 0 && st.edgeBgPixels === 0 && st.nonBlackPct > 2) {
          longToggleMs = Math.round(performance.now() - tLongFeat0);
          thumbs.push(captureThumb(pB.canvas, '90s+ Cutout Toggle'));
        }
      });
      stB.select(lc1.id);
      stB.update('Toggle Long Cutout', (p) => { T.findClip(p, lc1.id).clip.cutout = { ...CUTOUT_DEFAULT }; });
      for (let i = 0; i < 250 && longToggleMs < 0; i++) await new Promise((r) => setTimeout(r, 20));
      offLF();

      const jsHeapMB = performance?.memory?.usedJSHeapSize ? +(performance.memory.usedJSHeapSize / 1048576).toFixed(1) : null;
      const frameCacheMB = +((pB.frameCache?.frameBytes || 0) / 1048576).toFixed(2);
      const cacheMB = +((pB.compositor?._matteCache?.totalBytes || 0) / 1048576).toFixed(2);
      const texCount = pB.compositor?.textures?.size || 0;

      const { FrameRenderer } = await import('/src/engine/exporter.js');
      const longReport = {
        coldPlayToFirstFrameMs: longColdPlayMs,
        featureToggleFirstFrameMs: longToggleMs,
        p50FrameMs: pctLocal(longIntervals, 0.5),
        p95FrameMs: pctLocal(longIntervals, 0.95),
        p99FrameMs: pctLocal(longIntervals, 0.99),
        totalPlayFrames: longFrameTimes.length,
        blankPlayFrames: longBlankFrames,
        scrubDragMedianMs: pctLocal(longScrubMs, 0.5),
        scrubDragMaxMs: Math.max(...longScrubMs),
        scrubSettleMs: longScrubSettleMs,
        scrubBlankFrames: longScrubBlank,
        scrubStaleFrames: longScrubStale,
        avSyncAvgMs: longDrifts.length ? +(longDrifts.reduce((a, b) => a + b, 0) / longDrifts.length).toFixed(2) : 0,
        avSyncMaxMs: longDrifts.length ? +Math.max(...longDrifts).toFixed(2) : 0,
        jsHeapMB,
        frameCacheMB,
        cacheMB,
        texCount,
      };
      edB.dispose();
      root.innerHTML = '';

      // =====================================================================
      // SCENARIO C: Multi-Track + Blend + Transition + FX + Export Parity
      // =====================================================================
      const mtUrl = URL.createObjectURL(shortBlob);
      const libC = makeLibrary();
      libC.mediaBlob = async () => shortBlob;
      libC.mediaURL = async () => mtUrl;

      const projC = createProject();
      projC.name = 'Bench Multi-Track FX';
      projC.settings.width = sw; projC.settings.height = sh; projC.settings.fps = 30;
      projC.settings.background = { type: 'color', color: '#000000' };
      projC.assets.a1 = { id: 'a1', hash: 'hshort_mt', kind: 'video', name: 'videofortestingcutout.mp4', duration: sDurUs, width: sw, height: sh, fps: 30, hasVideo: true, hasAudio: true };

      const halfUs = Math.floor(sDurUs / 2);
      const mtMain1 = makeClip('video', { assetId: 'a1', start: 0, in: 0, duration: halfUs, transition: { id: 'mix', duration: Math.round(0.6 * US) } });
      const mtMain2 = makeClip('video', { assetId: 'a1', start: halfUs, in: halfUs, duration: sDurUs - halfUs, effects: [{ id: 'glow', params: { strength: 45, speed: 50 } }] });
      T.mainTrack(projC).clips.push(mtMain1, mtMain2);

      // Simultaneous same-asset PIP overlay active across the entire timeline (including transition at halfUs)
      const pipTrack = T.addTrack(projC, 'video');
      pipTrack.clips.push(makeClip('video', {
        assetId: 'a1',
        start: 0,
        in: Math.round(0.4 * US),
        duration: Math.max(US, sDurUs - Math.round(0.4 * US)),
        blend: 'screen',
        opacity: 0.9,
        transform: { x: 0.26, y: 0.18, scale: 0.42, rotation: 8, flipH: false, flipV: false },
        effects: [{ id: 'sharpen', params: { strength: 35 } }],
      }));

      // Text overlay + Effect track + Filter track
      const textTr = T.addTrack(projC, 'text');
      textTr.clips.push(makeClip('text', { start: Math.round(0.2 * US), duration: Math.round(2.8 * US), text: 'MULTI-TRACK FX v2', transform: { x: 0, y: -0.34, scale: 1, rotation: 0, flipH: false, flipV: false } }));
      const fxTr = T.addTrack(projC, 'effect');
      fxTr.clips.push({ ...makeClip('effect', { start: Math.round(0.2 * US), duration: Math.round(2.8 * US) }), effect: 'vignette', params: { strength: 40 } });
      const fltTr = T.addTrack(projC, 'filter');
      fltTr.clips.push({ ...makeClip('filter', { start: Math.round(0.2 * US), duration: Math.round(2.8 * US) }), filter: 'teal-orange', intensity: 60 });

      const edC = new Editor(root, { library: libC, project: projC, claim: null, account: null, onExit() {} });
      const { player: pC, store: stC } = edC.ctx;
      pC.layout(800, 450, 1);
      const pwC = pC.canvas.width;
      const phC = pC.canvas.height;
      const playBtnC = () => root.querySelector('.play-btn');

      const mtFrameTimes = [];
      let mtBlankFrames = 0;
      let mtTotalFrames = 0;
      let mtColdPlayMs = -1;
      let mtMidShot = false;
      const tMtPlay0 = performance.now();
      const offC = pC.on('frame', ({ time }) => {
        if (!pC.playing && pC.state !== 'playing') return;
        const now = performance.now();
        const st = sampleFrameStats(pC.canvas);
        if (mtColdPlayMs < 0 && time > 0 && st.nonBlackPct > 1) mtColdPlayMs = Math.round(now - tMtPlay0);
        if (!mtMidShot && time >= halfUs - 100_000 && st.nonBlackPct > 1) {
          mtMidShot = true;
          thumbs.push(captureThumb(pC.canvas, 'MT Transition+PIP+FX'));
        }
        mtTotalFrames++;
        mtFrameTimes.push(now);
        if (st.nonBlackPct < 1) mtBlankFrames++;
      });

      playBtnC().click();
      while (pC.playing && performance.now() - tMtPlay0 < 8000) {
        await new Promise((r) => setTimeout(r, 15));
      }
      await new Promise((r) => setTimeout(r, 40));
      offC();

      const mtIntervals = [];
      for (let i = 1; i < mtFrameTimes.length; i++) mtIntervals.push(mtFrameTimes[i] - mtFrameTimes[i - 1]);

      // Scrub across multi-track transition & PIP
      const mtScrubTargets = [0.5, 1.73, 2.4, 0.9, 1.73].map((s) => Math.round(s * US));
      const mtScrubMs = [];
      let mtScrubBlank = 0;
      pC.beginScrub();
      for (const ts of mtScrubTargets) {
        const t0 = performance.now();
        let got = false;
        let stSync = null;
        const offS = pC.on('frame', () => { got = true; stSync = sampleFrameStats(pC.canvas); });
        stC.seek(ts);
        pC.invalidate();
        for (let i = 0; i < 40 && !got; i++) await new Promise((r) => setTimeout(r, 8));
        offS();
        mtScrubMs.push(Math.round(performance.now() - t0));
        const st = stSync || sampleFrameStats(pC.canvas);
        if (st.nonBlackPct < 1) mtScrubBlank++;
      }
      const tMtSettle0 = performance.now();
      pC.endScrub();
      for (let i = 0; i < 60 && !pC.hasSource({ kind: 'media', clip: mtMain2, asset: projC.assets.a1, sourceTime: Math.round(1.73 * US) }); i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      pC.renderFrame(Math.round(1.73 * US));
      const mtScrubSettleMs = Math.round(performance.now() - tMtSettle0);

      // Preview vs Export Pixel Parity at transition mid-point (1.73s)
      const parityT = halfUs;
      stC.seek(parityT);
      pC.pause();
      if (pC.frameCache) {
        const idxMain = Math.floor((halfUs / US + 0.0006) * 30);
        const idxPip = Math.floor(((0.4 + halfUs / US) + 0.0006) * 30);
        for (let i = 0; i < 80 && (!pC.frameCache.has('a1', idxMain) || !pC.frameCache.has('a1', idxPip)); i++) {
          pC._warmFrameAt?.(parityT);
          await new Promise((r) => setTimeout(r, 10));
        }
      }
      let livePixels = null;
      const offP = pC.on('frame', () => {
        if (!livePixels && pC.compositor) livePixels = pC.compositor.readPixels();
      });
      pC.renderFrame(parityT);
      offP();
      thumbs.push(captureThumb(pC.canvas, 'MT Live Parity Frame'));

      const frC = new FrameRenderer(projC, libC, livePixels?.width || pwC, livePixels?.height || phC);
      await frC.render(parityT);
      const expPixels = frC.compositor.readPixels();
      thumbs.push(captureThumb(frC.canvas, 'MT Export Parity Frame'));

      let meanDiff = -1;
      if (livePixels?.data && expPixels?.data && livePixels.data.length === expPixels.data.length) {
        let sum = 0;
        const len = livePixels.data.length;
        for (let i = 0; i < len; i += 4) {
          sum += Math.abs(livePixels.data[i] - expPixels.data[i])
            + Math.abs(livePixels.data[i + 1] - expPixels.data[i + 1])
            + Math.abs(livePixels.data[i + 2] - expPixels.data[i + 2]);
        }
        meanDiff = +(sum / ((len / 4) * 3)).toFixed(2);
      } else {
        meanDiff = {
          liveLen: livePixels?.data?.length || 0,
          liveSize: livePixels ? (livePixels.width + 'x' + livePixels.height) : null,
          expLen: expPixels?.data?.length || 0,
          expSize: expPixels ? (expPixels.width + 'x' + expPixels.height) : null,
        };
      }
      await frC.dispose();

      const multiTrackFxReport = {
        coldPlayToFirstFrameMs: mtColdPlayMs,
        p50FrameMs: pctLocal(mtIntervals, 0.5),
        p95FrameMs: pctLocal(mtIntervals, 0.95),
        p99FrameMs: pctLocal(mtIntervals, 0.99),
        totalPlayFrames: mtTotalFrames,
        blankPlayFrames: mtBlankFrames,
        scrubDragMedianMs: pctLocal(mtScrubMs, 0.5),
        scrubDragMaxMs: Math.max(...mtScrubMs),
        scrubSettleMs: mtScrubSettleMs,
        scrubBlankFrames: mtScrubBlank,
        previewExportMeanDiffRgb: meanDiff,
        texCount: pC.compositor?.textures?.size || 0,
      };
      edC.dispose();
      URL.revokeObjectURL(mtUrl);
      root.innerHTML = '';

      // =====================================================================
      // SCENARIO D: Heavy AI Cutout (Cold-Start Play + Sliders + 90s+ Scrub + 400% Crops + Export Parity)
      // =====================================================================
      const captureZoomCrop = (srcCanvas, label, fx = 0.25, fy = 0.25, fw = 0.28, fh = 0.36) => {
        const c = document.createElement('canvas');
        c.width = 320; c.height = 320;
        const ctx = c.getContext('2d');
        ctx.fillStyle = '#000000';
        ctx.fillRect(0, 0, 320, 320);
        if (srcCanvas?.width && srcCanvas?.height) {
          const sx = Math.max(0, Math.round(fx * srcCanvas.width));
          const sy = Math.max(0, Math.round(fy * srcCanvas.height));
          const cw = Math.max(8, Math.min(srcCanvas.width - sx, Math.round(fw * srcCanvas.width)));
          const ch = Math.max(8, Math.min(srcCanvas.height - sy, Math.round(fh * srcCanvas.height)));
          ctx.imageSmoothingEnabled = false;
          ctx.drawImage(srcCanvas, sx, sy, cw, ch, 0, 28, 320, 292);
        }
        ctx.fillStyle = '#141414';
        ctx.fillRect(0, 0, 320, 28);
        ctx.fillStyle = '#4ade80';
        ctx.font = 'bold 12px monospace';
        ctx.fillText(label, 8, 18);
        return c.toDataURL('image/png');
      };

      const cutUrl = URL.createObjectURL(shortBlob);
      const libD = makeLibrary();
      libD.mediaBlob = async () => shortBlob;
      libD.mediaURL = async () => cutUrl;

      const projD = createProject();
      projD.name = 'Bench Cutout Short';
      projD.settings.width = sw; projD.settings.height = sh; projD.settings.fps = 30;
      projD.settings.background = { type: 'color', color: '#000000' };
      projD.assets.a1 = { id: 'a1', hash: 'hcut_short', kind: 'video', name: 'videofortestingcutout.mp4', duration: sDurUs, width: sw, height: sh, fps: 30, hasVideo: true, hasAudio: true };
      const splitUs = Math.floor(sDurUs / 2);
      const dc1 = makeClip('video', { assetId: 'a1', start: 0, in: 0, duration: splitUs, cutout: { ...CUTOUT_DEFAULT } });
      const dc2 = makeClip('video', { assetId: 'a1', start: splitUs, in: splitUs, duration: sDurUs - splitUs, cutout: { ...CUTOUT_DEFAULT } });
      T.mainTrack(projD).clips.push(dc1, dc2);

      const edD = new Editor(root, { library: libD, project: projD, claim: null, account: null, onExit() {} });
      const { player: pD, store: stD } = edD.ctx;
      pD.layout(800, 450, 1);

      // 1. Wait for true cold open 00:00:00:00 cutout ready without touching Play first
      const tColdCut0 = performance.now();
      for (let i = 0; i < 200; i++) {
        pD.renderFrame(0);
        const st = sampleFrameStats(pD.canvas);
        if (st.nonBlackPct > 2 && st.edgeBgPixels === 0) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      const coldCutOpenMs = Math.round(performance.now() - tColdCut0);

      // 2. Cold-start Play across multi-cut (including ~2.7s close-up -> wide arms-on-hips cut)
      const cutFrameTimes = [];
      let cutBlankFrames = 0;
      let cutTotalFrames = 0;
      let cutEdgeLeakFrames = 0;
      const tCutPlay0 = performance.now();
      const offD = pD.on('frame', () => {
        if (!pD.playing && pD.state !== 'playing') return;
        const st = sampleFrameStats(pD.canvas);
        cutFrameTimes.push(performance.now());
        cutTotalFrames++;
        if (st.nonBlackPct < 1) cutBlankFrames++;
        if (st.edgeBgPixels > 2) cutEdgeLeakFrames++;
      });
      root.querySelector('.play-btn').click();
      while (pD.playing && performance.now() - tCutPlay0 < 9000) {
        await new Promise((r) => setTimeout(r, 15));
      }
      await new Promise((r) => setTimeout(r, 40));
      offD();

      const cutIntervals = [];
      for (let i = 1; i < cutFrameTimes.length; i++) cutIntervals.push(cutFrameTimes[i] - cutFrameTimes[i - 1]);

      // 3. Test non-canceling / 0-reinference shader sliders while paused on 2.85s (arms-on-hips)
      const cropThumbs = [];
      pD.pause();
      stD.seek(Math.round(0.75 * US));
      for (let i = 0; i < 80; i++) {
        pD._warmCutoutAt?.(Math.round(0.75 * US));
        const idx75 = Math.floor((0.75 + 0.0006) * 30);
        if (pD.frameCache?.has('a1', idx75) && pD.compositor?._matteCache?.hasAlpha('a1', idx75)) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      pD.renderFrame(Math.round(0.75 * US));
      cropThumbs.push(captureZoomCrop(pD.canvas, 'Hand Motion 0.75s 400%', 0.25, 0.42, 0.30, 0.36));

      const pocketT = Math.round(2.85 * US);
      stD.seek(pocketT);
      for (let i = 0; i < 80; i++) {
        pD._warmCutoutAt?.(pocketT);
        const idxP = Math.floor((2.85 + 0.0006) * 30);
        if (pD.frameCache?.has('a1', idxP) && pD.compositor?._matteCache?.hasAlpha('a1', idxP)) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      pD.renderFrame(pocketT);
      cropThumbs.push(captureZoomCrop(pD.canvas, 'Arm Pockets 2.85s 400%', 0.28, 0.36, 0.44, 0.40));

      const alphaCountBefore = pD.compositor?._matteCache?.alphas?.size || 0;
      const bgGenBefore = pD._bgGen;
      const sliderTimes = [];
      for (const [f, shK] of [[35, 5], [50, 10], [65, 15], [25, 0]]) {
        const st0 = performance.now();
        let painted = false;
        const offSl = pD.on('frame', () => { painted = true; });
        stD.update('Cutout Shader Slider', (p) => {
          const c = T.findClip(p, dc2.id).clip;
          c.cutout = { ...c.cutout, feather: f, shrink: shK };
        });
        pD.renderFrame(pocketT);
        offSl();
        if (painted) sliderTimes.push(Math.round(performance.now() - st0));
      }
      const alphaCountAfter = pD.compositor?._matteCache?.alphas?.size || 0;
      const sliderBgUntouched = pD._bgGen === bgGenBefore;
      const zeroReinferenceOnSliders = alphaCountAfter === alphaCountBefore && sliderBgUntouched;

      // 4. Cutout Live Preview vs Export parity (at default cutout settings on pocketT)
      let liveCutPx = null;
      const offCP = pD.on('frame', () => {
        if (!liveCutPx && pD.compositor) liveCutPx = pD.compositor.readPixels();
      });
      pD.renderFrame(pocketT);
      offCP();

      const frD = new FrameRenderer(projD, libD, liveCutPx?.width || 496, liveCutPx?.height || 279);
      await frD.render(pocketT);
      const expCutPx = frD.compositor.readPixels();
      cropThumbs.push(captureZoomCrop(frD.canvas, 'Export Cutout 2.85s 400%', 0.28, 0.36, 0.44, 0.40));
      let cutoutParityDiff = -1;
      if (liveCutPx?.data && expCutPx?.data && liveCutPx.data.length === expCutPx.data.length) {
        let sum = 0;
        const len = liveCutPx.data.length;
        for (let i = 0; i < len; i += 4) {
          sum += Math.abs(liveCutPx.data[i] - expCutPx.data[i])
            + Math.abs(liveCutPx.data[i + 1] - expCutPx.data[i + 1])
            + Math.abs(liveCutPx.data[i + 2] - expCutPx.data[i + 2]);
        }
        cutoutParityDiff = +(sum / ((len / 4) * 3)).toFixed(2);
      }
      await frD.dispose();

      const matteFramesDupMB = +((pD.compositor?._matteCache?.frameBytes || 0) / 1048576).toFixed(2);
      const matteAlphasMB = +((pD.compositor?._matteCache?.alphaBytes || 0) / 1048576).toFixed(2);
      edD.dispose();
      URL.revokeObjectURL(cutUrl);
      root.innerHTML = '';

      // 5. 90s+ Creator clip with Cutout ON: boom-arm crop + scrub latency + zero duplicate frames check
      const libD2 = makeLibrary();
      const projD2 = createProject();
      projD2.name = 'Bench Cutout 90s+';
      projD2.settings.width = 1920; projD2.settings.height = 1068; projD2.settings.fps = 30;
      projD2.settings.background = { type: 'color', color: '#000000' };
      projD2.assets.a1 = {
        id: 'a1', hash: 'h91cutbench', kind: 'video', name: 'creator_91s_cut.mp4', ext: 'mp4', mime: 'video/mp4',
        sourcePath: ${JSON.stringify(LONG_VIDEO)},
        duration: longDurUs, width: 1920, height: 1068, fps: 30, hasVideo: true, hasAudio: true,
      };
      const dc91 = makeClip('video', { assetId: 'a1', duration: longDurUs, cutout: { ...CUTOUT_DEFAULT } });
      T.mainTrack(projD2).clips.push(dc91);

      const edD2 = new Editor(root, { library: libD2, project: projD2, claim: null, account: null, onExit() {} });
      const { player: pD2, store: stD2 } = edD2.ctx;
      pD2.layout(960, 540, 1);

      const boomT = 15 * US;
      stD2.seek(boomT);
      const tLongCut0 = performance.now();
      for (let i = 0; i < 150; i++) {
        pD2._warmCutoutAt?.(boomT);
        const idxB = Math.floor((15 + 0.0006) * 30);
        if (pD2.frameCache?.has('a1', idxB) && pD2.compositor?._matteCache?.hasAlpha('a1', idxB)) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      const longCutSeekMs = Math.round(performance.now() - tLongCut0);
      pD2.renderFrame(boomT);
      cropThumbs.push(captureZoomCrop(pD2.canvas, '90s+ Boom Arm 400%', 0.50, 0.30, 0.34, 0.42));
      const longMatteDupMB = +((pD2.compositor?._matteCache?.frameBytes || 0) / 1048576).toFixed(2);
      edD2.dispose();
      root.innerHTML = '';

      // Build responsive contact sheet (up to 12 tiles: 4 cols x rows)
      const cols = 4;
      const rows = Math.max(2, Math.ceil(Math.min(12, thumbs.length) / cols));
      const sheet = document.createElement('canvas');
      sheet.width = 1280; sheet.height = rows * 196;
      const sctx = sheet.getContext('2d');
      sctx.fillStyle = '#080808';
      sctx.fillRect(0, 0, sheet.width, sheet.height);
      const imgs = await Promise.all(thumbs.slice(0, 12).map((u) => new Promise((res) => { const im = new Image(); im.onload = () => res(im); im.src = u; })));
      imgs.forEach((im, idx) => {
        sctx.drawImage(im, (idx % cols) * 320, Math.floor(idx / cols) * 196);
      });
      const sheetDataUrl = sheet.toDataURL('image/png');

      // Build 400% zoomed cutout edge & pocket contact sheet (4 tiles across)
      const cSheet = document.createElement('canvas');
      cSheet.width = 1280; cSheet.height = 320;
      const cctx = cSheet.getContext('2d');
      cctx.fillStyle = '#050505';
      cctx.fillRect(0, 0, 1280, 320);
      const cImgs = await Promise.all(cropThumbs.slice(0, 4).map((u) => new Promise((res) => { const im = new Image(); im.onload = () => res(im); im.src = u; })));
      cImgs.forEach((im, idx) => cctx.drawImage(im, idx * 320, 0));
      const cropsDataUrl = cSheet.toDataURL('image/png');

      const heavyAiCutoutReport = {
        coldOpenToCutoutMs: coldCutOpenMs,
        p50FrameMs: pctLocal(cutIntervals, 0.5),
        p95FrameMs: pctLocal(cutIntervals, 0.95),
        p99FrameMs: pctLocal(cutIntervals, 0.99),
        totalPlayFrames: cutTotalFrames,
        blankPlayFrames: cutBlankFrames,
        edgeLeakFrames: cutEdgeLeakFrames,
        sliderMaxRenderMs: sliderTimes.length ? Math.max(...sliderTimes) : -1,
        zeroReinferenceOnSliders,
        cutoutParityMeanDiffRgb: cutoutParityDiff,
        matteFramesDupMB: Math.max(matteFramesDupMB, longMatteDupMB),
        matteAlphasMB,
        long90sSeekToCutoutMs: longCutSeekMs,
      };

      return { shortReport, longReport, multiTrackFxReport, heavyAiCutoutReport, sheetDataUrl, cropsDataUrl };
    })()`);

    const electronRssMB = +(process.memoryUsage().rss / 1048576).toFixed(1);
    results.longReport.electronRssMB = electronRssMB;

    fs.writeFileSync(SHEET_OUT, Buffer.from(results.sheetDataUrl.split(',')[1], 'base64'));
    delete results.sheetDataUrl;
    if (results.cropsDataUrl) {
      fs.writeFileSync(CROPS_OUT, Buffer.from(results.cropsDataUrl.split(',')[1], 'base64'));
      delete results.cropsDataUrl;
    }

    let history = [];
    if (fs.existsSync(HISTORY_PATH)) {
      try { history = JSON.parse(fs.readFileSync(HISTORY_PATH, 'utf8')); } catch {}
    }
    const entry = {
      version: VERSION_TAG,
      timestamp: new Date().toISOString(),
      shortMultiCut: results.shortReport,
      long90s: results.longReport,
      multiTrackFx: results.multiTrackFxReport,
      heavyAiCutout: results.heavyAiCutoutReport,
      sheetPath: SHEET_OUT,
      cropsPath: CROPS_OUT,
    };
    history = history.filter((h) => h.version !== VERSION_TAG);
    history.push(entry);
    fs.writeFileSync(HISTORY_PATH, JSON.stringify(history, null, 2));

    console.log(`\n=== SIBCUT PLAYBACK BENCHMARK (${VERSION_TAG}) ===`);
    console.log('Short Multi-Cut:', JSON.stringify(results.shortReport, null, 2));
    console.log('Long 90s+ 1080p:', JSON.stringify(results.longReport, null, 2));
    console.log('Multi-Track + FX:', JSON.stringify(results.multiTrackFxReport, null, 2));
    console.log('Heavy AI Cutout:', JSON.stringify(results.heavyAiCutoutReport, null, 2));
    console.log('Contact Sheet:', SHEET_OUT);
    console.log('400% Cutout Crops:', CROPS_OUT);
    console.log('History Saved:', HISTORY_PATH);

    cleanup();
    app.exit(0);
  } catch (err) {
    console.error(err);
    cleanup();
    app.exit(1);
  }
});
