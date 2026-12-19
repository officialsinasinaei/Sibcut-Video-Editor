/**
 * Shared export session runner used by both the WebCodecs exporter
 * (`exporter.js`) and the native FFmpeg exporter (`ffmpeg-exporter.js`).
 * Owns renderer preparation, audio mix pumping, throttled frame rendering with
 * preview thumbnails and event-loop yielding, abort handling, and cleanup.
 */
import { abortable } from '../lib/abort.js';
import { ensureLuts } from './luts.js';
import { ensureCutout } from './cutout.js';
import { mixChunks } from './audio-mix.js';
import { PEOPLE_TOOLS_FAILED, frameTime } from './export-spec.js';
import {
  FrameRenderer,
  abortError,
  checkAbort,
  preloadFonts,
  thumbnail,
  yieldToEventLoop,
} from './frame-renderer.js';

export { abortError, checkAbort };

export const rejectSkippedAudio = (_clip, error) => {
  throw error;
};

/** Preload fonts, LUTs, and cutout/people models before rendering frames. */
export async function prepareExportAssets(project, library, { signal } = {}) {
  await abortable(() => preloadFonts(project), signal);
  await abortable(() => ensureLuts(project, library).catch(() => {}), signal);
  if (!(await abortable(() => ensureCutout(project, { retry: true }), signal))) {
    throw new Error(PEOPLE_TOOLS_FAILED);
  }
}

/**
 * Construct a `FrameRenderer`, optionally require a WebGL2 context, run any
 * sink setup hook (`beforeAssets`), and preload fonts/LUTs/cutout assets.
 * Disposes the renderer if any preparation step fails or aborts.
 */
export async function prepareExportRenderer(
  project,
  library,
  width,
  height,
  { signal, requireGl = false, beforeAssets, transparent = false } = {},
) {
  const renderer = new FrameRenderer(project, library, width, height, { signal, transparent });
  const gl = renderer.compositor?.gl ?? null;
  if (requireGl && !gl) {
    await renderer.dispose().catch(() => {});
    throw new Error('WebGL2 is unavailable, so frames could not be rendered.');
  }
  try {
    if (beforeAssets) await beforeAssets(renderer);
    await prepareExportAssets(project, library, { signal });
    return { renderer, gl };
  } catch (err) {
    await renderer.dispose().catch(() => {});
    throw err;
  }
}

/**
 * Stream `mixChunks` through `onChunk` with standardized `{ phase: 'audio' }`
 * progress reporting, abort checks, and optional yield throttling.
 */
export async function pumpAudioMix(
  project,
  library,
  {
    duration,
    sampleRate = 48000,
    channels = 2,
    signal,
    started = performance.now(),
    onProgress,
    onChunk,
    onSkip = rejectSkippedAudio,
    yieldThrottleMs = 0,
  },
) {
  const report = ({ done, total }) => {
    const elapsed = (performance.now() - started) / 1000;
    onProgress?.({
      phase: 'audio',
      done,
      total,
      fraction: total ? done / total : 1,
      elapsed,
      remaining: done ? (elapsed / done) * (total - done) : 0,
    });
  };
  let lastYield = performance.now();
  for await (const chunk of mixChunks(project, library, {
    end: duration,
    sampleRate,
    channels,
    signal,
    onProgress: report,
    onSkip,
  })) {
    checkAbort(signal);
    await onChunk(chunk);
    if (yieldThrottleMs > 0) {
      const now = performance.now();
      if (now - lastYield > yieldThrottleMs) {
        await yieldToEventLoop();
        lastYield = performance.now();
      }
    } else {
      await yieldToEventLoop();
    }
  }
}

/** Emit the standardized finalizing progress event. */
export function emitFinalizing(onProgress, started, total = 1) {
  onProgress?.({
    phase: 'finalizing',
    done: total,
    total,
    fraction: 1,
    elapsed: (performance.now() - started) / 1000,
    remaining: 0,
  });
}

/**
 * Render `total` frames at `fps`, delegating frame encoding/output solely to
 * `writeFrame(frameIndex, timestampUs, fraction)`. Progress is throttled to
 * 100 ms, preview thumbnails to 500 ms (always on frame 0), and event-loop
 * yields to 12 ms.
 */
export async function runExportFrames({
  renderer,
  gl = null,
  fps,
  total,
  phase = 'video',
  started = performance.now(),
  signal,
  onProgress,
  beforeRender,
  writeFrame,
}) {
  let lastPreview = 0;
  let lastYield = performance.now();
  let lastReport = 0;

  for (let i = 0; i < total; i++) {
    checkAbort(signal);
    const t = frameTime(i, fps);
    if (beforeRender) {
      await beforeRender(i, t);
      checkAbort(signal);
    }
    await renderer.render(t);
    checkAbort(signal);

    const done = i + 1;
    await writeFrame(i, t, done / total, { renderer, gl });

    const now = performance.now();
    if (onProgress && (now - lastReport > 100 || i === total - 1)) {
      lastReport = now;
      const elapsed = (now - started) / 1000;
      const progress = {
        phase,
        done,
        total,
        fraction: done / total,
        elapsed,
        remaining: (elapsed / done) * (total - done),
        fps: done / Math.max(0.001, elapsed),
      };
      if (now - lastPreview > 500 || i === 0) {
        lastPreview = now;
        progress.preview = await thumbnail(renderer.canvas);
      }
      onProgress(progress);
    }

    if (now - lastYield > 12) {
      await yieldToEventLoop();
      lastYield = performance.now();
    }
  }
}

/**
 * Full frame-export lifecycle: abort listener registration, renderer and asset
 * preparation, optional `beforeFrames` hook, frame loop, optional
 * `beforeFinalize` hook, `finalizing` event, `finalize`, error cleanup, and
 * guaranteed `renderer.dispose()`.
 */
export async function runExportSession({
  project,
  library,
  width,
  height,
  fps,
  total,
  phase = 'video',
  requireGl = false,
  transparent = false,
  started = performance.now(),
  signal,
  onProgress,
  onAbort,
  beforeAssets,
  beforeFrames,
  beforeRender,
  writeFrame,
  beforeFinalize,
  finalize,
  onError,
  onFinally,
}) {
  if (onAbort) signal?.addEventListener('abort', onAbort, { once: true });
  let renderer = null;

  try {
    checkAbort(signal);
    const prepared = await prepareExportRenderer(project, library, width, height, {
      signal,
      requireGl,
      transparent,
      beforeAssets,
    });
    renderer = prepared.renderer;
    const gl = prepared.gl;

    if (beforeFrames) {
      await beforeFrames({ renderer, gl, started });
    }

    await runExportFrames({
      renderer,
      gl,
      fps,
      total,
      phase,
      started,
      signal,
      onProgress,
      beforeRender,
      writeFrame,
    });

    if (beforeFinalize) {
      await beforeFinalize({ renderer, gl, started });
    }

    checkAbort(signal);
    emitFinalizing(onProgress, started, total);
    checkAbort(signal);
    const result = finalize ? await finalize({ renderer, gl, started }) : undefined;
    checkAbort(signal);

    return {
      result,
      elapsed: (performance.now() - started) / 1000,
    };
  } catch (err) {
    await onError?.(err);
    throw err;
  } finally {
    if (onAbort) signal?.removeEventListener('abort', onAbort);
    await onFinally?.();
    await renderer?.dispose().catch(() => {});
  }
}
