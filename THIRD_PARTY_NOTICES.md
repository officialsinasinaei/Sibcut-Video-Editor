# Third-Party Notices

This project (Sibcut, licensed under **AGPL-3.0-only**) incorporates or bundles the following third-party components:

## tinyasr, Speech Models (`fa.tzf`, `en-ru-uk.tzf`), & Language ID (`tinylid.bin`)
- **Source:** https://github.com/dkaraush/tinyasr
- **Models:** https://huggingface.co/TelegramMessenger/TinyASR (`models/fa.tzf.gz`, `models/en-ru-uk.tzf.gz`, `models/tinylid.bin.gz`)
- **License:** GPL-3.0-or-later
- **Files:** `public/wasm/tinyasr/tinyasr.wasm`, `public/wasm/tinyasr/tinyasr-relaxed.wasm`, and bundled resources `models/tinyasr/fa.tzf`, `models/tinyasr/en-ru-uk.tzf`, and `models/tinyasr/tinylid.bin` (fetched at build time by `tools/fetch-tinyasr.mjs`).
- **Note:** Used for 100% offline speech recognition with word-level timestamps, ZWNJ-preserving Persian (`fa.tzf`), English (`en-ru-uk.tzf`), and automatic EN/FA spoken language identification (`tinylid.bin`).

## Silero VAD
- **Source:** https://github.com/snakers4/silero-vad
- **Model distribution:** https://huggingface.co/TelegramMessenger/TinyASR (`models/silero_vad.onnx.gz`)
- **License:** MIT License
- **File:** Bundled resource `models/tinyasr/silero_vad.onnx` (fetched at build time by `tools/fetch-tinyasr.mjs`).
- **Note:** Used by `tinyasr` for offline voice activity detection.

## FFmpeg
- **Source:** https://github.com/FFmpeg-Builds/FFmpeg-Builds
- **License:** GPL-3.0 (bundled sidecar binary `ffmpeg.exe`, fetched at build time by `tools/fetch-ffmpeg.mjs`).
