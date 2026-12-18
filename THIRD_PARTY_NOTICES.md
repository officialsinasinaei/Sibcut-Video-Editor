# Third-Party Notices

This project (Sibcut, licensed under **AGPL-3.0-only**) incorporates or bundles the following third-party components:

## tinyasr & Persian (`fa.tzf`) Speech Recognition Model
- **Source:** https://github.com/dkaraush/tinyasr
- **Models:** https://huggingface.co/TelegramMessenger/TinyASR (`models/fa.tzf.gz`)
- **License:** GPL-3.0-or-later
- **Files:** `public/wasm/tinyasr/tinyasr.wasm`, `public/wasm/tinyasr/tinyasr-relaxed.wasm`, and bundled resource `models/tinyasr/fa.tzf` (fetched at build time by `tools/fetch-tinyasr.mjs`).
- **Note:** Used for 100% offline speech recognition with word-level timestamps, ZWNJ-preserving Persian, and native English code-switching.

## Silero VAD
- **Source:** https://github.com/snakers4/silero-vad
- **Model distribution:** https://huggingface.co/TelegramMessenger/TinyASR (`models/silero_vad.onnx.gz`)
- **License:** MIT License
- **File:** Bundled resource `models/tinyasr/silero_vad.onnx` (fetched at build time by `tools/fetch-tinyasr.mjs`).
- **Note:** Used by `tinyasr` for offline voice activity detection.

## FFmpeg
- **Source:** https://github.com/FFmpeg-Builds/FFmpeg-Builds
- **License:** GPL-3.0 (bundled sidecar binary `ffmpeg.exe`, fetched at build time by `tools/fetch-ffmpeg.mjs`).
