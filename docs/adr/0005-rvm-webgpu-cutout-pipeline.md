# RVM ResNet50 FP32 Cutout Pipeline (Desktop Native ONNX Runtime)

**Sibcut** uses **RobustVideoMatting ResNet50 FP32 (`rvm_resnet50_fp32.onnx`, GPL-3.0, PeterL1n)** with recurrent temporal states (`r1..r4`) for automatic foreground person matting. This replaces the earlier single-frame `512×512` `PP-MattingV2` (`ppmattingv2-human.onnx`) model and eliminates background object bleed (vases, microphones, desks) as well as aspect-ratio squashing/letterboxing.

In the Windows Electron **Desktop Shell**, cutout inference runs exclusively via native `onnxruntime-node` over `electron/cutout-ipc.cjs` (`sibcut:cutout-ready`, `sibcut:cutout-warm`, `sibcut:cutout-reset`, `sibcut:cutout-run`), preferring DirectML GPU (`deviceId: 1`, then `deviceId: 0`) with anti-hoarding flags (`executionMode: 'sequential'`, `enableMemPattern: false`, `enableCpuMemArena: false`, `graphOptimizationLevel: 'basic'`) and a CPU correctness guard (`maxAbs < 0.01`). Measured on RTX 3050 Laptop (4 GB VRAM), DirectML achieves `63.0 ms/frame`, `435.5 MB RSS`, and bit-exact parity vs CPU (`maxAbs = 0.000014`).

The model accepts native-aspect-ratio upright RGB frames normalized to `[0, 1]` (capped at `720px` long side, even dimensions, `downsample_ratio = 0.4`) and maintains per-clip recurrent states `{ r1, r2, r3, r4, lastFrameIdx }` inside `clipStates`. Recurrent tensors reset to `[1, 1, 1, 1]` zero Float32 tensors on `cutout-reset`, shot cuts, dimension changes, or non-sequential jumps, and previous tensors are `.dispose()`d on every frame and cleanup path to keep RSS flat.

The single canonical model file is fetched at build time via `tools/fetch-cutout-model.mjs` into gitignored `build/rvm/rvm_resnet50_fp32.onnx` (pinned SHA256) and packaged via `package.json` `extraResources` to `resources/models/rvm_resnet50_fp32.onnx` (overridable via `SIBCUT_CUTOUT_MODEL_PATH`). The disk matte cache version is bumped to `rvm-rn50-1` (`MATTE_PREPROCESS_VERSION = 'native-cc-1'`) so old PP-MattingV2 caches are never mixed with RVM mattes.

## Considered Options

- **PP-MattingV2 (`ppmattingv2-human.onnx`, 34.3 MB, Apache-2.0) (superseded)**: Fast single-frame `512×512` model, but lacked temporal recurrence and bled background props (vases, microphones, desks) into foreground mattes.
- **RVM MobileNetV3 FP32 / FP16 (rejected)**: Lighter footprint, but ResNet50 FP32 delivered significantly cleaner human edges, intact arms, and zero prop bleed with bit-exact DirectML accuracy (`maxAbs = 0.000014`).
- **BiRefNet Lite FP16 / BEN2 FP16 (rejected)**: Heavier footprints (114–219 MB) with slower frame rates and no recurrent temporal state.
- **MediaPipe Selfie Segmenter + heuristics (rejected)**: Coarse `256×256` single-frame CPU confidence map requiring fragile hole-fill and shader heuristics.
