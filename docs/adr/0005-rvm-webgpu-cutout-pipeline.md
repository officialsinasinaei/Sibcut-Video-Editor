# PP-MattingV2 Cutout Pipeline (Desktop Native ONNX Runtime)

**Sibcut** replaces the legacy CPU `256×256` MediaPipe `person-segmenter.tflite` model and all downstream compensating hacks (`fillMatteHoles`, `isWallLike` shader heuristics) with fixed-input **`512×512` `PP-MattingV2` (`ppmattingv2-human.onnx`, Apache-2.0)** paired with CPU temporal **Steadiness** stabilization (`src/model/cutout.js` via `stabilizeBytes` and single-pass `horizontalBox5` motion estimation).

In the Windows Electron **Desktop Shell**, cutout inference runs exclusively via native `onnxruntime-node` over `electron/cutout-ipc.cjs` (`sibcut:cutout-ready`, `sibcut:cutout-warm`, `sibcut:cutout-reset`, `sibcut:cutout-run`), preferring DirectML GPU (`deviceId: 1`, then `deviceId: 0`) and falling back to multi-threaded CPU SIMD with structured provider/fallback diagnostics logging. The single canonical model file is packaged via `package.json` `extraResources` to `resources/models/ppmattingv2-human.onnx` (and can be overridden with `SIBCUT_CUTOUT_MODEL_PATH`). Browser-only `onnxruntime-web` WASM binaries and duplicate `.onnx` assets are excluded from Vite `dist/assets/`.

Interactive playback uses a two-lane priority-preemptive scheduler where `urgent` playhead/scrub requests cancel queued `background` work and supersede stale scrub sequences, while the **Export Engine** awaits frame-exact inference per frame.

## Considered Options

- **MediaPipe Selfie Segmenter + shader/flood-fill heuristics (rejected)**: Coarse `256×256` single-frame CPU confidence map required `fillMatteHoles` (which filled enclosed background pockets inside bent arms as foreground) and fragile `isWallLike` RGB/luma heuristics.
- **Dynamic-shape RVM under DirectML / WebGPU (rejected)**: Earlier testing with Robust Video Matting (`RVM`) on Windows Electron 45 showed both `onnxruntime-web` WebGPU (`176 ms/frame`, 5.5 FPS) and DirectML (`125 ms/frame` + 84 s cold shader compile) produced corrupted `pha` mattes due to dynamic-shape `Resize`/DeepGuidedFilter operator mismatches. Switching to static `[1, 3, 512, 512]` → `[1, 1, 512, 512]` `PP-MattingV2` eliminates dynamic-shape DirectML failures (`~10.5 ms/frame`, 95+ FPS on Windows GPU hardware).
- **Bundling `onnxruntime-web` WASM & duplicate `.onnx` in `dist/assets/` (rejected)**: Added ~77 MB (`ppmattingv2-human.onnx`, `ort-wasm-simd-threaded.jsep*.wasm`, `ort-wasm-simd-threaded*.wasm`, and `ort.bundle.min*.js`) to the Windows Desktop bundle despite `onnxruntime-node` and `extraResources` already serving the single canonical copy.
- **BiRefNet / RMBG-2.0 (rejected)**: Heavy weight footprint (200–900 MB), lower FPS on consumer GPUs, and non-commercial licensing on RMBG-2.0 incompatible with AGPL-3.0.
- **MatAnyone (rejected)**: Heavy transformer-based mask propagation requiring an initial mask prompt, unsuitable for zero-shot real-time timeline playback.
