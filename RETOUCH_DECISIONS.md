# Retouch & Face Pipeline Architecture Decision Record

**Status:** Committed for Phase 2 implementation  
**Scope:** Skin retouch, blemish reconstruction, WebGL2 compositor precision/scaling, face-tracking continuity, inspector UX, and offline preview/export parity up to 4K (Electron + Web SPA, no COOP/COEP `SharedArrayBuffer` requirement).

---

## 1. Texture-Preserving Blemish & Skin Reconstruction

### Problems in Current Implementation
- **Flat blemish replacement (`src/engine/shaders.js`, `clearSpots`)**: Uses a 2-ring (`sc = 1..2`, 10 samples/ring) min-luma test and replaces the pixel with `avg / 10.0`. This erases pores and fine grain inside spots, fails on spots larger than `2 * u_spotR`, and can smear near eyelashes, facial hair, or sharp edges.
- **Plastic smoothing (`src/engine/shaders.js`, `retouch`)**: Runs a single-pass 5×5 bilateral filter and blends directly toward the smoothed result (`mix(outc, sm, ...)`). At high `smooth`, skin loses micro-texture. `even` averages over the same 5×5 neighborhood, which is too small to correct blotchy tone without blurring pores. `sharpen` applies an unsharp mask to `(1.0 - w0) * person`, missing fine skin texture.
- **Rigid YCbCr box (`src/engine/shaders.js`, `skinW`)**: Hardcodes `cb ∈ [0.26, 0.54]`, `cr ∈ [0.515, 0.71]`, and `smoothstep(0.08, 0.2, y)`. Deep skin tones (`y < 0.2`) and warm/cool studio lighting fall outside the box or drop out in shadows.

### Alternatives Considered
1. **Single-pass wider bilateral + larger ring average**: Rejected — 9×9+ taps in `LAYER_FS` spike GPU register pressure and still flatten pores.
2. **Full multi-level Laplacian pyramid on every frame**: Rejected — unnecessary FBO bandwidth for routine 4K playback when only smoothing/evenness is active.

### Decision
Implement **Dual-Scale Frequency Separation + Texture-Injected Blemish Inpainting + Adaptive Elliptical Skin Mask**:
1. **Frequency Separation (`smooth` & `even`)**:
   - Compute an edge-preserving Low-Frequency (`LF`) skin base in a dedicated separable pass (`sigma_s` scaled to face width / normalized resolution, `sigma_r` tuned to preserve macro facial contours).
   - Extract High-Frequency (`HF = src - LF_base`) containing pores, fine grain, and vellus hair.
   - Apply `smooth` to `LF` and `even` via a wider-radius `LF` chroma equalization (matching local `LF` chroma toward a broader face-skin average without touching `HF` luminance).
   - Recombine `LF_retouched + HF * poreRetention`, preserving natural pores and facial hair even at `smooth = 100`.
2. **Texture-Preserving Blemish Reconstruction (`clearSpots`)**:
   - Replace `avg / 10.0` with a **3-scale masked annular estimator**: weight ring samples by `skinW(s)` and inverse distance from the ring median (rejecting hair/lash/shadow outliers).
   - Re-inject high-pass skin detail from the cleanest adjacent ring sector (matched local variance) rather than a flat average, and gate by `faceMask.r` (which excludes eyes, brows, lips, nostrils) plus a local gradient/hair guard.
3. **Inclusive Skin Mask (`skinW`)**:
   - Replace the axis-aligned YCbCr box with a **rotated elliptical CbCr skin locus** and lower the luminance floor (`smoothstep(0.025, 0.10, y)`) so deep skin tones and shadowed areas are retained.
   - Keep `person` matte gating (`u_matteTex`) so skin-colored backgrounds (wood, sand) remain untouched.

---

## 2. GPU Pipeline & Bit-Depth Architecture

### Problems in Current Implementation
- **Monolithic `LAYER_FS` (`src/engine/shaders.js:176-646`)**: ~470 lines combining warp, blur, sharpen, chroma key, 25-tap retouch, 20-tap faceFix, makeup, 9-tap hair recolor, 24-tap matte refinement, foreground decontamination, clarity, and full color grading in one fragment program, creating high register pressure.
- **8-bit banding (`src/engine/compositor.js:240`, `src/engine/fx-render.js:73`)**: `_target()` hardcodes `gl.RGBA8`. `poolTarget(..., float = true)` allocates `gl.RGBA16F` without probing `EXT_color_buffer_float` / `EXT_color_buffer_half_float`, risking incomplete framebuffers on constrained GPUs.
- **Preview vs 4K scaling mismatch**: `retouch()` (`shaders.js:397`) clamps step size with `max(1.0, 0.75 / (u_texel.y * 1080.0))`, which floors at `1.0` below 810p (making proxy previews behave differently from 4K), and `spotRadius()` (`face-geometry.js:574`) caps at `10px`, under-sizing the ring on 4K close-ups.

### Alternatives Considered
1. **Keep everything inside `LAYER_FS` with `#define` flags**: Rejected — cannot perform separable LF/HF passes and still suffers 8-bit quantization between stages.

### Decision
1. **Modular Source-Space Retouch Pass (`src/engine/retouch-shaders.js`, `src/engine/retouch-pass.js`)**:
   - Extract retouch, blemish, dark-circle, teeth, lip, makeup, and hair passes out of `LAYER_FS` into dedicated shader modules executed in source space via `poolTarget` *before* `LAYER_FS` (mirroring `processSource()` in `src/engine/source-fx.js`), only when retouch/face tools are active on the layer.
   - `LAYER_FS` stays lean: warp, matte/cutout, mask, and grading.
2. **Capability-Probed FBO Precision**:
   - Probe `EXT_color_buffer_float` and `EXT_color_buffer_half_float` once in `Compositor._init()`.
   - Use `gl.RGBA16F` for intermediate retouch frequency-separation and compositor targets when supported; fall back safely to `gl.RGBA8` with triangular-PDF ordered dithering (`±0.5/255`) when float color attachments are unavailable.
3. **Resolution-Independent Kernel Scaling (Exact Proxy-to-4K Parity)**:
   - Parameterize all spatial radii in **face-width units** (when face landmarks are available) or **1080p-normalized source units (`srcH / 1080.0`) without `max(1.0, ...)` floor clamping**, and scale `spotRadius(fw)` proportionally (`clamp(fw * 0.012, 1.5, fw * 0.03)`).

---

## 3. Temporal Stability & Face-Tracking Continuity

### Problems in Current Implementation
- **Main-thread synchronous CPU inference (`src/media/face-landmarks.js:24`, `src/engine/face-render.js:110`)**: `FaceLandmarker` runs in `IMAGE` mode on `CPU` synchronously inside `FaceCache.get()` during `compositor.render()`, stalling the UI/render thread ~10–25 ms per new frame.
- **Mask swimming & popping (`src/engine/face-geometry.js:121-156`)**: `smoothPoints()` uses a single global adaptive EMA (`minHz = 1.2, gain = 9`), resets on `dt > 0.25`, and `FACE_HOLD = 0.3` freezes stale coordinates in place during missed detections while the face moves underneath.

### Alternatives Considered
1. **MediaPipe `VIDEO` mode on main thread**: Rejected — requires strictly monotonic timestamps and breaks/throws on backward timeline scrubbing, loops, and multi-clip reuse.
2. **Web Worker with `SharedArrayBuffer`**: Rejected — violates the no-COOP/COEP guardrail.

### Decision
1. **Async Worker `IMAGE`-Mode Tracker + Frame Cache (`src/media/face-worker.js`, `src/media/face-landmarks.js`, `src/engine/face-render.js`)**:
   - Keep `IMAGE` mode (scrub-safe, multi-clip safe) but run inference in a standard Web Worker using `postMessage` + transferable `ImageBitmap` / `Uint8ClampedArray` (zero `SharedArrayBuffer` dependency), with automatic main-thread fallback if workers are unavailable.
   - Try `delegate: 'GPU'` with automatic `'CPU'` fallback.
   - Mirror `MatteCache` (`src/engine/cutout.js`): live preview checks `frameHistory` / `entries`, dispatches async worker jobs with `pending` coalescing, never blocks `compositor.render()`, and calls `comp._redraw()` on completion.
   - Export (`src/engine/exporter.js`, `FrameRenderer.render`) awaits `ensureFaceData(this.compositor, l, info)` alongside `ensurePersonMatte` for deterministic frame-accurate output.
2. **Per-Region One-Euro Filter & Velocity Coasting (`src/engine/face-geometry.js`)**:
   - Replace `smoothPoints()` with a **One-Euro Filter** tuned per landmark group (low `minCutoff` for oval/jaw/cheeks to eliminate static jitter; higher `beta` for eyes/lips/brows for zero-lag expressions).
   - Reset filter state on cuts/seeks (`|dt| > 0.25s`). On brief missed detections, coast using damped rigid face-center velocity for up to `0.15s` before fading out rather than freezing stale landmarks.

---

## 4. Control Model & User Ergonomics

### Problems in Current Implementation
- `src/ui/inspector/retouch.js` provides sliders for Skin (`smooth`, `even`, `brighten`, `sharpen`, `blemishes`, `darkCircles`, `teeth`), Face Shape, Body, Makeup, Hair, and Looks, but has **no way to compare Before vs After retouch** without resetting values.
- `player-view.js` has a `Proxy / Original` toggle (`player.showOriginal`) that must remain independent.

### Alternatives Considered
1. **Manual canvas click-to-heal spot pins**: Rejected for Phase 2 — introduces pointer-mode conflicts with transform/crop/mask overlays on the preview canvas and requires barycentric mesh-pin serialization.

### Decision
1. **Automatic Face-Anchored Blemish & Skin Controls**:
   - Keep automatic face-masked blemish & skin reconstruction as the primary UX in `src/ui/inspector/retouch.js` (zero manual keyframing across moving video), while keeping `normalizeRetouch()` (`src/model/retouch.js`) backward-compatible with all existing projects and `RETOUCH_LOOKS`.
   - Expose a **Texture** retention control (or coupled default in `normalizeRetouch`) only if needed without breaking existing `smooth` defaults.
2. **Instant Before/After Retouch Compare**:
   - Add a **Before / After** hold-and-toggle button in `src/ui/inspector/retouch.js` (and keyboard shortcut) wired to a transient `player.bypassRetouch` flag (`src/engine/player.js` -> `compositor.bypassRetouch`).
   - Completely independent of `player.showOriginal` (Proxy vs Original), never dirties project undo history, and never affects exports.

---

## 5. Performance & Verification Strategy

### Performance Targets
- **Live Preview**: ≤ **16.6 ms** total frame time at preview/1080p scale (≤ **4 ms** GPU for retouch + compositor passes; **0 ms** main-thread blocking from face tracking via worker + `frameHistory` cache).
- **4K Export**: ≤ **40 ms/frame** GPU + pipelined decode/inference, zero FBO reallocation churn (`poolTarget` + `_gcTextures()`).

### Verification Strategy (Offline, Local)
1. **Unit & Contract Tests (`npx vitest run`)**:
   - Cover `normalizeRetouch` / `retouch-looks` backward compatibility, One-Euro filter & `face-geometry` mask/spot math, FBO float-capability fallback, and shader compilation/uniform bindings.
2. **Build & Packaging Gates (`npm run build`)**:
   - Verify `check:licenses`, `check:packaging`, `build:worker`, and `vite build` remain green.
3. **Headless Chromium WebGL2 + Mediabunny E2E (`playwright` CLI + `Projectfortesting.mp4` + `ffmpeg`/`ffprobe`)**:
   - Load `C:\Users\AMAJ PC\Downloads\Projectfortesting.mp4` in headless Chromium (`playwright` `1.65.1` / `chromium-1234`), apply retouch presets, verify zero console/WebGL errors, capture Before/After and 4K-scaled parity frames, and verify a real Mediabunny export with `ffprobe`.

---

## Phase 2 File Modification Map
- **Models**: `src/model/retouch.js`, `src/model/retouch-looks.js` (backward-compatible normalization)
- **Face Tracking & Geometry**: `src/media/face-landmarks.js`, `src/media/face-worker.js` *(new)*, `src/engine/face-geometry.js`, `src/engine/face-render.js`
- **GPU Shaders & Compositor**: `src/engine/retouch-shaders.js` *(new)*, `src/engine/retouch-pass.js` *(new)*, `src/engine/shaders.js`, `src/engine/compositor.js`, `src/engine/cutout.js`
- **Player, Export & UI**: `src/engine/player.js`, `src/engine/exporter.js`, `src/ui/inspector/retouch.js`, `src/styles/organize.css`
- **Tests**: `tests/retouch.test.js`, `tests/face-geometry.test.js`, `tests/shaders.test.js`, `tests/compositor.test.js`
